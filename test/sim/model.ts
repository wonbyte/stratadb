/**
 * What the simulator's clients observed, and the checks run over it.
 *
 * Every write carries a value no other write uses, so a read names the
 * write it saw. Each key is a register checked for linearizability
 * (test/support/linearizability.ts); the other features keep a model of
 * their own, checked as answers arrive (a fenced write accepted with a
 * stale token is reported the moment it is accepted) or after the run.
 *
 * Time here is logical: `tick` orders invocations and answers. `now` is
 * the simulated clock, which expiry is decided by.
 */

import { isLinearizable, type Operation } from "../support/linearizability";

/** A write as a client saw it, until its outcome is known. */
export interface PendingWrite {
  readonly key: string;
  readonly value: string | null;
  readonly invokedAt: number;
  /** The operation it belongs to, for messages. */
  readonly what: string;
}

interface Versioned {
  readonly invokedAt: number;
  readonly returnedAt: number;
  readonly version: number;
  readonly what: string;
}

/** One grant of a lease, as its holder was told. */
interface LeaseGrant {
  readonly token: number;
  expiresAt: number;
  /** Tick of the grant's answer. */
  readonly grantedAt: number;
  /** Tick by which it was surely released or replaced, or null. */
  endedAt: number | null;
}

interface LeaseModel {
  grants: LeaseGrant[];
  /** An acquire whose answer never came: a grant we may not know of. */
  unknownSince: number | null;
  /** Promotions: tokens at or below `through` ended by tick `at`. */
  promotions: { through: number; at: number }[];
}

interface Claim {
  readonly token: string;
  expiresAt: number;
  /** Acked or released: the claimant let go. */
  done: boolean;
}

interface ItemModel {
  claims: Claim[];
  acked: boolean;
}

/** A client's suspension, from the operator's side. */
export interface SuspensionModel {
  /** Tick of the suspend call's answer. */
  readonly answeredAt: number;
  /** For a cached client: the time by which it surely holds. */
  readonly effectiveBy: number | null;
  /**
   * The answer's `drained: true`: no write of the client lands after it,
   * on either path, for the shards refuse them (THREAT-MODEL.md I63).
   */
  readonly drained: boolean;
  readonly scope: "all" | "writes";
  /** Tick at which a resume was sent, or null. */
  resumedAt: number | null;
  /**
   * Tick at which a suspend of scope `writes` was sent while this one
   * covered reads too: suspending again replaces the scope, so from then
   * on reads may be let through (writes are still covered), or null.
   */
  readsUntil: number | null;
}

export class Model {
  private clock = 0;
  readonly violations: string[] = [];
  private readonly registers = new Map<string, Operation[]>();
  private readonly versions = new Map<string, Versioned[]>();
  /** Values of writes that definitely failed: no read may return one. */
  readonly failedValues = new Map<string, string>();
  private readonly leases = new Map<string, LeaseModel>();
  private readonly queues = new Map<string, Map<string, ItemModel>>();
  /** Writes let through per budget holder and hour window. */
  private readonly budgetUse = new Map<string, number>();
  readonly suspensions = new Map<string, SuspensionModel[]>();

  /** The next logical time. */
  tick(): number {
    this.clock += 1;
    return this.clock;
  }

  violation(message: string): void {
    this.violations.push(message);
  }

  // ---------------------------------------------------------------- KV

  /** Opens a write: call before its request is sent. */
  beginWrite(key: string, value: string | null, what: string): PendingWrite {
    return { key, value, invokedAt: this.tick(), what };
  }

  /** Several writes of one operation, all invoked at one instant. */
  beginWrites(
    writes: readonly { key: string; value: string | null }[],
    what: string,
  ): PendingWrite[] {
    const invokedAt = this.tick();
    return writes.map(({ key, value }) => ({ key, value, invokedAt, what }));
  }

  /**
   * Settles writes. `applied`: they took effect (versions per key when
   * the answer gave them); `failed`: they did not, ever; `open`: the
   * outcome is unknown, so they may have taken effect at any time after
   * their invocation, or not at all; `discard`: they did not take
   * effect, and their values are not theirs alone (an undo writes back
   * values other writes wrote), so a read of them proves nothing.
   */
  endWrites(
    writes: readonly PendingWrite[],
    outcome: "applied" | "failed" | "open" | "discard",
    versions: Readonly<Record<string, number | null>> = {},
  ): void {
    if (writes.length === 0 || outcome === "discard") {
      return;
    }
    const returnedAt = outcome === "open" ? null : this.tick();
    for (const write of writes) {
      if (outcome === "failed") {
        if (write.value !== null) {
          this.failedValues.set(write.value, write.what);
        }
        continue;
      }
      this.register(write.key).push({
        kind: "write",
        value: write.value,
        invokedAt: write.invokedAt,
        returnedAt,
      });
      const version = versions[write.key];
      if (returnedAt !== null && typeof version === "number") {
        this.noteVersion(write.key, {
          invokedAt: write.invokedAt,
          returnedAt,
          version,
          what: write.what,
        });
      }
    }
  }

  /** Records a definite read of `key`. */
  read(
    key: string,
    value: string | null,
    invokedAt: number,
    version: number | null,
    what: string,
  ): void {
    const returnedAt = this.tick();
    if (value !== null && this.failedValues.has(value)) {
      this.violation(
        `${what}: read ${key} = ${value}, the value of a write that was answered as failed (${this.failedValues.get(value)})`,
      );
    }
    this.register(key).push({ kind: "read", value, invokedAt, returnedAt });
    if (version !== null) {
      this.noteVersion(key, { invokedAt, returnedAt, version, what });
    }
  }

  private register(key: string): Operation[] {
    let operations = this.registers.get(key);
    if (operations === undefined) {
      operations = [];
      this.registers.set(key, operations);
    }
    return operations;
  }

  private noteVersion(key: string, entry: Versioned): void {
    let list = this.versions.get(key);
    if (list === undefined) {
      list = [];
      this.versions.set(key, list);
    }
    list.push(entry);
  }

  /** True when a write of `key` was answered as applied between the ticks. */
  definitelyWrittenBetween(key: string, from: number, to: number): boolean {
    return (this.registers.get(key) ?? []).some(
      (operation) =>
        operation.kind === "write" &&
        operation.returnedAt !== null &&
        operation.invokedAt > from &&
        operation.returnedAt < to,
    );
  }

  /**
   * True when `key` was definitely present at some point between the
   * ticks and stayed so: a put answered as applied inside the window with
   * no delete that may have followed it before `to` (a delete open, or
   * answered after the put was sent, and sent before `to`).
   */
  definitelyPresentUntil(key: string, from: number, to: number): boolean {
    const operations = (this.registers.get(key) ?? []).filter(
      (operation) => operation.kind === "write",
    );
    return operations.some(
      (put) =>
        put.value !== null &&
        put.returnedAt !== null &&
        put.invokedAt > from &&
        put.returnedAt < to &&
        !operations.some(
          (deletion) =>
            deletion.value === null &&
            deletion.invokedAt < to &&
            (deletion.returnedAt === null ||
              deletion.returnedAt > put.invokedAt),
        ),
    );
  }

  /** Every key a history was kept for. */
  keys(): string[] {
    return [...this.registers.keys()];
  }

  /** Linearizability of every register, and versions that only grow. */
  checkRegisters(): void {
    for (const [key, operations] of this.registers) {
      if (!isLinearizable(operations)) {
        this.violation(
          `${key}: the history of this key is not linearizable (${operations.length} operations): ${describe(operations)}`,
        );
      }
    }
    for (const [key, list] of this.versions) {
      for (const later of list) {
        for (const earlier of list) {
          if (
            earlier.returnedAt < later.invokedAt &&
            earlier.version > later.version
          ) {
            this.violation(
              `${key}: ${later.what} saw version ${later.version} after ${earlier.what} had seen ${earlier.version}: a version went backwards`,
            );
          }
        }
      }
    }
  }

  // ------------------------------------------------------------ leases

  private lease(name: string): LeaseModel {
    let lease = this.leases.get(name);
    if (lease === undefined) {
      lease = { grants: [], unknownSince: null, promotions: [] };
      this.leases.set(name, lease);
    }
    return lease;
  }

  leaseGranted(
    name: string,
    token: number,
    expiresAt: number,
    tick: number,
  ): void {
    const lease = this.lease(name);
    const highest = Math.max(0, ...lease.grants.map((grant) => grant.token));
    if (lease.grants.some((grant) => grant.token === token)) {
      return; // An idempotent replay of a grant we know.
    }
    if (token <= highest) {
      this.violation(
        `lease ${name}: granted token ${token}, not above the earlier ${highest}`,
      );
    }
    for (const grant of lease.grants) {
      grant.endedAt ??= tick;
    }
    lease.grants.push({ token, expiresAt, grantedAt: tick, endedAt: null });
    lease.unknownSince = null;
  }

  leaseUnknown(name: string, tick: number): void {
    const lease = this.lease(name);
    lease.unknownSince ??= tick;
  }

  leaseRenewed(name: string, token: number, expiresAt: number): void {
    const grant = this.lease(name).grants.find((g) => g.token === token);
    if (grant !== undefined) {
      grant.expiresAt = expiresAt;
    }
  }

  leaseReleased(name: string, token: number, tick: number): void {
    const grant = this.lease(name).grants.find((g) => g.token === token);
    if (grant !== undefined) {
      grant.endedAt ??= tick;
    }
  }

  /** A promotion ended every lease of the slots it took over. */
  leasesEnded(names: readonly string[], tick: number): void {
    for (const name of names) {
      const lease = this.lease(name);
      const through = Math.max(0, ...lease.grants.map((grant) => grant.token));
      for (const grant of lease.grants) {
        grant.endedAt ??= tick;
      }
      lease.promotions.push({ through, at: tick });
    }
  }

  /**
   * A write fenced by `token` was accepted. Its first attempt was sent at
   * `sentAt` (simulated time) and tick `invokedAt`; it took effect at
   * some point after that (a retry may replay the first attempt's
   * answer), so it is wrong only if the token had surely stopped holding
   * the lease before the first attempt was sent.
   */
  fencedWriteAccepted(
    name: string,
    token: number,
    invokedAt: number,
    sentAt: number,
    what: string,
  ): void {
    const lease = this.lease(name);
    if (
      lease.promotions.some(
        (promotion) => promotion.through >= token && promotion.at < invokedAt,
      )
    ) {
      this.violation(
        `${what}: accepted with token ${token} of lease ${name}, which a promotion ended`,
      );
      return;
    }
    if (lease.unknownSince !== null) {
      return; // A grant we do not know of may be the current one.
    }
    const grant = lease.grants.find((g) => g.token === token);
    if (grant === undefined) {
      return;
    }
    const newer = lease.grants.some(
      (g) => g.token > token && g.grantedAt < invokedAt,
    );
    if (newer) {
      this.violation(
        `${what}: accepted with token ${token} of lease ${name}, after a newer grant`,
      );
    } else if (grant.endedAt !== null && grant.endedAt < invokedAt) {
      this.violation(
        `${what}: accepted with token ${token} of lease ${name}, after it was released`,
      );
    } else if (sentAt > grant.expiresAt) {
      this.violation(
        `${what}: accepted with token ${token} of lease ${name}, sent at ${sentAt} after its expiry at ${grant.expiresAt}`,
      );
    }
  }

  // ------------------------------------------------------------ queues

  private item(queue: string, id: string): ItemModel {
    let items = this.queues.get(queue);
    if (items === undefined) {
      items = new Map();
      this.queues.set(queue, items);
    }
    let item = items.get(id);
    if (item === undefined) {
      item = { claims: [], acked: false };
      items.set(id, item);
    }
    return item;
  }

  /**
   * A claim answered `id` under `token`; the request was sent at
   * `sentAt` and answered at `answeredAt` (simulated time).
   */
  claimed(
    queue: string,
    id: string,
    token: string,
    expiresAt: number,
    answeredAt: number,
    what: string,
  ): void {
    const item = this.item(queue, id);
    if (item.claims.some((claim) => claim.token === token)) {
      return; // A replay of this claim.
    }
    if (item.acked) {
      this.violation(`${what}: ${queue} item ${id} claimed after it was acked`);
    }
    const live = item.claims.find(
      (claim) => !claim.done && claim.expiresAt > answeredAt,
    );
    if (live !== undefined) {
      this.violation(
        `${what}: ${queue} item ${id} claimed by ${token} while claim ${live.token} was live until ${live.expiresAt} (answered at ${answeredAt})`,
      );
    }
    item.claims.push({ token, expiresAt, done: false });
  }

  /**
   * An ack, release or extend of `id` under `token` succeeded; it was
   * sent at `sentAt`. The claim must have been the item's latest and not
   * lapsed.
   */
  claimUsed(
    queue: string,
    id: string,
    token: string,
    sentAt: number,
    action: "ack" | "release" | "extend",
    what: string,
    newExpiry?: number,
  ): void {
    const item = this.item(queue, id);
    const index = item.claims.findIndex((claim) => claim.token === token);
    const claim = item.claims[index];
    if (claim === undefined) {
      return;
    }
    if (index < item.claims.length - 1) {
      this.violation(
        `${what}: ${action} of ${queue} item ${id} with claim ${token}, after a newer claim`,
      );
    } else if (sentAt > claim.expiresAt) {
      this.violation(
        `${what}: ${action} of ${queue} item ${id} with claim ${token}, sent at ${sentAt} after it lapsed at ${claim.expiresAt}`,
      );
    } else if (claim.done && !(action === "ack" && item.acked)) {
      this.violation(
        `${what}: ${action} of ${queue} item ${id} with claim ${token}, which had already let go`,
      );
    }
    if (action === "ack") {
      if (item.acked && !claim.done) {
        this.violation(`${what}: ${queue} item ${id} acked twice`);
      }
      item.acked = true;
      claim.done = true;
    } else if (action === "release") {
      claim.done = true;
    } else if (newExpiry !== undefined) {
      claim.expiresAt = newExpiry;
    }
  }

  // ----------------------------------------------------------- budgets

  /**
   * Counts a write let through for `holder` in the UTC hour of `sentAt`,
   * and checks it against `limit`. A request whose hour is not certain
   * (sent in one, answered in the next) is not counted.
   */
  budgetWrite(
    holder: string,
    limit: number,
    sentAt: number,
    answeredAt: number,
    what: string,
  ): void {
    const hour = Math.floor(sentAt / 3_600_000);
    if (hour !== Math.floor(answeredAt / 3_600_000)) {
      return;
    }
    const key = `${holder}|${hour}`;
    const used = (this.budgetUse.get(key) ?? 0) + 1;
    this.budgetUse.set(key, used);
    if (used > limit) {
      this.violation(
        `${what}: ${holder} had ${used} writes let through in one hour, over its budget of ${limit}`,
      );
    }
  }

  // -------------------------------------------------------- suspension

  suspended(client: string, model: SuspensionModel): void {
    const list = this.suspensions.get(client) ?? [];
    list.push(model);
    this.suspensions.set(client, list);
  }

  /**
   * A suspend of scope `writes` sent at `tick`: it may narrow the scope
   * of the suspension in force, whatever its answer.
   */
  narrowing(client: string, tick: number): void {
    for (const suspension of this.suspensions.get(client) ?? []) {
      if (suspension.scope === "all") {
        suspension.readsUntil ??= tick;
      }
    }
  }

  resumed(client: string, tick: number): void {
    for (const suspension of this.suspensions.get(client) ?? []) {
      suspension.resumedAt ??= tick;
    }
  }

  /**
   * The suspension a request of `client` sent at `invokedAt` (tick) and
   * `sentAt` (simulated time), and answered at `returnedAt` (tick), must
   * have been refused by, or null.
   */
  mustRefuse(
    client: string,
    exact: boolean,
    invokedAt: number,
    returnedAt: number,
    sentAt: number,
    isWrite: boolean,
  ): SuspensionModel | null {
    for (const suspension of this.suspensions.get(client) ?? []) {
      if (suspension.answeredAt >= invokedAt) {
        continue;
      }
      // A resume sent before the answer may have taken hold before the
      // request reached the gate.
      if (suspension.resumedAt !== null && suspension.resumedAt <= returnedAt) {
        continue;
      }
      if (
        !isWrite &&
        (suspension.scope === "writes" ||
          (suspension.readsUntil !== null &&
            suspension.readsUntil <= invokedAt))
      ) {
        continue;
      }
      if (exact && isWrite) {
        if (suspension.drained) {
          return suspension;
        }
      } else if (
        suspension.effectiveBy !== null &&
        sentAt > suspension.effectiveBy
      ) {
        return suspension;
      }
    }
    return null;
  }

  /**
   * The drained suspension a write that lands on a shard, of `client`,
   * whose first attempt was sent at `firstAt` (tick) and answered at
   * `returnedAt` (tick), must have been refused by, or null. Whatever the
   * Worker's gate did (failing open included): the shards hold every
   * suspension that answered `drained: true` (I63). From the first
   * attempt: a retry of a write that landed before is answered as a
   * replay.
   */
  mustRefuseOnShard(
    client: string,
    firstAt: number,
    returnedAt: number,
  ): SuspensionModel | null {
    for (const suspension of this.suspensions.get(client) ?? []) {
      if (
        suspension.drained &&
        suspension.answeredAt < firstAt &&
        (suspension.resumedAt === null || suspension.resumedAt > returnedAt)
      ) {
        return suspension;
      }
    }
    return null;
  }
}

function describe(operations: readonly Operation[]): string {
  return operations
    .map(
      (operation) =>
        `${operation.kind === "write" ? "W" : "R"}(${operation.value ?? "-"})[${operation.invokedAt},${operation.returnedAt ?? "open"}]`,
    )
    .join(" ")
    .slice(0, 2_000);
}
