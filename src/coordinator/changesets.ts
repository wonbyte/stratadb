/**
 * Change sets: key-value writes an agent stages for an operator to
 * review (src/routes/changesets.ts), kept in the pooled Coordinator
 * objects beside transfers and multi-slot commits.
 *
 * Why here: a change set needs one durable place that decides its one
 * outcome by compare-and-set, an alarm for its expiry, and, once
 * approved, a commit that may span slots and must be finished even if
 * the operator's request goes away. The coordinators already do all
 * three for approvals and multi-slot commits (coordinator.ts,
 * kv-commits.ts); a change set's commit runs in the same object, by the
 * same engine. The pool spreads change sets by their Idempotency-Key, and
 * a change set's id names its object, as an approval's does.
 *
 *   pending   staged: nothing written, nothing locked
 *     | approve (before expiresAt) -> approved   the commit runs
 *     | approve (at or after it)   -> expired
 *     | reject                     -> rejected   (terminal)
 *     | the alarm at expiresAt     -> expired    (terminal)
 *   approved  the commit, repeated until it has an outcome:
 *     | committed                  -> applied    (terminal)
 *     | a key changed since staged -> conflicted (terminal)
 *
 * Each decision is a compare-and-set on the state still `pending`, in one
 * synchronous storage transaction, so exactly one of approve, reject and
 * expiry takes effect. The commit is ONE commit of every staged write,
 * conditioned on every written key still being at the version the diff
 * showed (null: still absent), under the idempotency key
 * `@@changeset:<id>` (no client can send a key starting with `@`): run
 * again after a failure whose outcome is unknown, it replays the first
 * attempt if that was applied, and otherwise applies only if nothing
 * changed. So the writes are applied at most once, all or none, and never
 * over a later write. It records the proposing client as the writer.
 * specs/changeset.spock models it.
 *
 * Bounded: at most MAX_CHANGESET_WRITES writes of at most 64 KiB each
 * (the commit's limits; large values are refused when staged), at most
 * MAX_PENDING_PER_OBJECT pending in one object (so 4,096 in the pool),
 * values deleted once the outcome is known, and records deleted
 * CHANGESET_RETENTION_MS after it.
 */

import { capture, DomainError, type Result } from "../core/errors";
import { errorFields, log, logRef } from "../core/log";
import type { Migration } from "../core/migrations";
import { backoffDelayMs, DEFAULT_RETRY_POLICY } from "../core/retry";
import { callOwner } from "../cluster/router";
import type { FieldDiff } from "../core/json-diff";
import { MAX_TXN_WRITES, type KvRead, type KvWrite } from "../kv/kv";
import { slotOf } from "../slots/partition";
import type { KvTxnOutcome, KvTxnPart, KvTxnRequest } from "./kv-commits";

/** Most writes one change set stages: one commit's. */
export const MAX_CHANGESET_WRITES = MAX_TXN_WRITES;

/** How long a change set waits when the request names no time. */
export const DEFAULT_CHANGESET_TTL_SECONDS = 24 * 60 * 60;
/** The shortest and longest a change set may wait, in seconds. */
export const MIN_CHANGESET_TTL_SECONDS = 60;
export const MAX_CHANGESET_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Pending change sets one coordinator object keeps, at most. */
export const MAX_PENDING_PER_OBJECT = 64;

/** How long a decided change set's record is kept. */
export const CHANGESET_RETENTION_MS = 24 * 60 * 60 * 1_000;

/** How soon the alarm takes over an approved commit left unfinished. */
const APPLY_RECOVERY_DELAY_MS = 5_000;
const MAX_APPLY_RECOVERY_DELAY_MS = 60_000;

/** A change set id: the pool object's index, then 24 random hex digits. */
export const CHANGESET_ID_PATTERN = /^cs_(\d{1,3})_[0-9a-f]{24}$/;

/** Where a change set stands. */
export type ChangesetState =
  "pending" | "approved" | "applied" | "rejected" | "expired" | "conflicted";

/** A preview of a value: its size and its start. */
export interface ValuePreview {
  /** Its size in UTF-8 bytes. */
  readonly size: number;
  /** Its first characters; absent for a large value (R2). */
  readonly preview?: string;
  /** Whether the preview is shorter than the value. */
  readonly truncated?: boolean;
  /** A large value, kept in R2: described, never previewed. */
  readonly large?: true;
  /** A staged value's time-to-live, in seconds, from when it is applied. */
  readonly ttl?: number;
}

/** A schema warning of one staged value (worker/schemas.ts candidates). */
export interface DiffWarning {
  readonly path: string;
  readonly keyword: string;
  readonly message: string;
}

/** One key of a change set as reviewers see it. */
export interface DiffEntry {
  readonly key: string;
  readonly op: "put" | "delete";
  /**
   * What the write does to the key as it was when staged: `created` (a
   * put of an absent key), `updated` (a put over a value), `deleted`, or
   * `none` (a delete of an absent key).
   */
  readonly change: "created" | "updated" | "deleted" | "none";
  /**
   * An update of a JSON object or array by one of the same kind: the
   * parts it adds, removes or changes (core/json-diff.ts, bounded).
   */
  readonly fields?: FieldDiff;
  /** The value's violations of its prefix's candidate schema. */
  readonly schemaWarnings?: readonly DiffWarning[];
  /** Its version when staged (null: absent); the commit requires it. */
  readonly version: number | null;
  /** Its value when staged; null when absent. */
  readonly current: ValuePreview | null;
  /** What it becomes; null for a delete. */
  readonly proposed: ValuePreview | null;
}

/** One staged write, with its value. */
export interface StagedWrite {
  readonly key: string;
  /** null deletes the key. */
  readonly value: string | null;
  /** Time-to-live, in milliseconds from the commit; null for none. */
  readonly ttlMs: number | null;
  /** The version the diff showed; null for absent. */
  readonly version: number | null;
}

/** What the Worker hands a coordinator to stage. */
export interface ChangesetProposal {
  readonly client: string;
  /** The client-scoped Idempotency-Key (scope.ts storedIdempotencyKey). */
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly ttlMs: number;
  readonly writes: readonly StagedWrite[];
  readonly diff: readonly DiffEntry[];
}

/** A change set as the API shows it. Never its values but the previews. */
export interface ChangesetView {
  readonly id: string;
  readonly client: string;
  readonly state: ChangesetState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedAt: number | null;
  readonly diff: readonly DiffEntry[];
  /** Applied: each written key's new version. */
  readonly versions?: Readonly<Record<string, number | null>>;
  /** Conflicted: the keys that changed since they were staged. */
  readonly changed?: readonly {
    readonly key: string;
    readonly staged: number | null;
    readonly now: number | null;
  }[];
  /** Conflicted for another reason than a changed key. */
  readonly failure?: { readonly code: string; readonly reason: string };
  /** The operator's note with the decision, for the agent; null for none. */
  readonly note: string | null;
}

/** A change set with its staged writes, for the operator's review. */
export interface ChangesetReview extends ChangesetView {
  /** The staged writes with their whole values; empty once decided. */
  readonly writes: readonly StagedWrite[];
}

/**
 * The coordinator a change set lives in, from its id; null for an id
 * that names no pool object.
 */
export function changesetPoolIndex(id: string): number | null {
  const match = CHANGESET_ID_PATTERN.exec(id);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/**
 * A change set id, as a path names it.
 * @throws DomainError `not_found` for one that cannot name a change set.
 */
export function validateChangesetId(id: string): string {
  if (!CHANGESET_ID_PATTERN.test(id)) {
    throw new DomainError("not_found", "no such change set");
  }
  return id;
}

/** The coordinator migration that adds change sets (version 10). */
export const CHANGESETS_MIGRATION: Migration["statements"] = [
  `CREATE TABLE changesets (
     id TEXT PRIMARY KEY,
     client TEXT NOT NULL,
     idempotency_key TEXT NOT NULL UNIQUE,
     fingerprint TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'applied',
       'rejected', 'expired', 'conflicted')),
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     decided_at INTEGER,
     diff TEXT NOT NULL,
     result TEXT,
     attempts INTEGER NOT NULL DEFAULT 0,
     due_at INTEGER,
     note TEXT
   )`,
  `CREATE INDEX changesets_by_due ON changesets (due_at)
   WHERE due_at IS NOT NULL`,
  `CREATE INDEX changesets_by_state ON changesets (state, created_at)`,
  // One row per staged write; deleted once the outcome is known.
  `CREATE TABLE changeset_writes (
     changeset_id TEXT NOT NULL,
     idx INTEGER NOT NULL,
     key TEXT NOT NULL,
     value TEXT,
     ttl_ms INTEGER,
     version INTEGER,
     PRIMARY KEY (changeset_id, idx)
   ) WITHOUT ROWID`,
];

type ChangesetRow = {
  id: string;
  client: string;
  idempotency_key: string;
  fingerprint: string;
  state: ChangesetState;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  diff: string;
  result: string | null;
  attempts: number;
  note: string | null;
};

type WriteRow = {
  key: string;
  value: string | null;
  ttl_ms: number | null;
  version: number | null;
};

/** Commit failures that are a definite "no": the change set conflicted. */
const DEFINITE_FAILURES: ReadonlySet<string> = new Set([
  "transaction_conflict",
  "precondition_failed",
  "invalid_request",
  "idempotency_conflict",
  "keys_not_colocated",
  "payload_too_large",
  "lease_lost",
]);

function isTerminal(state: ChangesetState): boolean {
  return (
    state === "applied" ||
    state === "rejected" ||
    state === "expired" ||
    state === "conflicted"
  );
}

/** The idempotency key of a change set's commit. */
export function changesetCommitKey(id: string): string {
  return `@@changeset:${id}`;
}

/**
 * The change sets of one coordinator object. Storage is synchronous;
 * `apply` and `recover` call the shards (or, for a commit across slots,
 * `runKv`, this object's own multi-slot engine).
 */
export class ChangesetEngine {
  private readonly sql: SqlStorage;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly env: Cloudflare.Env,
    private readonly poolIndex: () => number,
    private readonly runKv: (
      request: KvTxnRequest,
      requestId: string,
    ) => Promise<Result<KvTxnOutcome>>,
  ) {
    this.sql = storage.sql;
  }

  /**
   * Stages a change set, or answers the one its Idempotency-Key staged.
   * `replayed` says which.
   */
  propose(
    proposal: ChangesetProposal,
  ): Result<{ changeset: ChangesetView; replayed: boolean }> {
    return capture(() =>
      this.storage.transactionSync(() => {
        const existing =
          this.sql
            .exec<ChangesetRow>(
              `SELECT * FROM changesets WHERE idempotency_key = ?`,
              proposal.idempotencyKey,
            )
            .toArray()[0] ?? null;
        if (existing !== null) {
          if (
            existing.fingerprint !== proposal.fingerprint ||
            existing.client !== proposal.client
          ) {
            throw new DomainError(
              "idempotency_conflict",
              "that Idempotency-Key staged a different change set",
            );
          }
          return { changeset: viewOf(existing), replayed: true };
        }
        const pending = this.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) AS count FROM changesets WHERE state = 'pending'",
          )
          .one().count;
        if (pending >= MAX_PENDING_PER_OBJECT) {
          throw new DomainError(
            "rate_limited",
            "too many change sets wait for review; retry once an operator has decided some",
          );
        }
        const id = this.newId();
        const now = Date.now();
        const expiresAt = now + proposal.ttlMs;
        this.sql.exec(
          `INSERT INTO changesets (id, client, idempotency_key, fingerprint,
             state, created_at, expires_at, diff, due_at)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
          id,
          proposal.client,
          proposal.idempotencyKey,
          proposal.fingerprint,
          now,
          expiresAt,
          JSON.stringify(proposal.diff),
          expiresAt,
        );
        proposal.writes.forEach((write, index) => {
          this.sql.exec(
            `INSERT INTO changeset_writes
               (changeset_id, idx, key, value, ttl_ms, version)
             VALUES (?, ?, ?, ?, ?, ?)`,
            id,
            index,
            write.key,
            write.value,
            write.ttlMs,
            write.version,
          );
        });
        return { changeset: this.require(id), replayed: false };
      }),
    );
  }

  /**
   * One change set; with `client`, only that client's (null otherwise,
   * so an id of another client's reveals nothing).
   */
  view(id: string, client: string | null): ChangesetView | null {
    const row = this.row(id);
    if (row === null || (client !== null && row.client !== client)) {
      return null;
    }
    return viewOf(row);
  }

  /** One change set with its staged values, for the operator. */
  review(id: string): ChangesetReview | null {
    const row = this.row(id);
    return row === null ? null : { ...viewOf(row), writes: this.writes(id) };
  }

  /** The pending and approved change sets, oldest first. */
  list(): ChangesetView[] {
    return this.sql
      .exec<ChangesetRow>(
        `SELECT * FROM changesets WHERE state IN ('pending', 'approved')
         ORDER BY created_at`,
      )
      .toArray()
      .map(viewOf);
  }

  /**
   * An operator's decision: a compare-and-set on the change set still
   * pending, in one synchronous transaction, so of approve, reject and
   * expiry exactly one takes effect; an approve at or after `expiresAt`
   * expires it instead. The note is kept only with the decision that
   * took effect. Returns whether this call decided it.
   * @throws DomainError `not_found`.
   */
  decide(
    id: string,
    decision: "approve" | "reject",
    note: string | null,
  ): boolean {
    return this.storage.transactionSync(() => {
      const row = this.row(id);
      if (row === null) {
        throw new DomainError("not_found", "no such change set");
      }
      if (row.state !== "pending") {
        return false;
      }
      const now = Date.now();
      if (row.expires_at <= now) {
        this.end(id, "pending", "expired", null);
        return false;
      }
      if (decision === "reject") {
        const decided = this.end(id, "pending", "rejected", null);
        if (decided) {
          this.sql.exec(
            "UPDATE changesets SET note = ? WHERE id = ?",
            note,
            id,
          );
        }
        return decided;
      }
      const { rowsWritten } = this.sql.exec(
        `UPDATE changesets SET state = 'approved', decided_at = ?, due_at = ?,
           note = ?
         WHERE id = ? AND state = 'pending' AND expires_at > ?`,
        now,
        now + APPLY_RECOVERY_DELAY_MS,
        note,
        id,
        now,
      );
      return rowsWritten > 0;
    });
  }

  /**
   * Runs an approved change set's commit, once more. Applied or a
   * definite refusal ends it; an unknown outcome leaves it approved, due
   * again after a backoff (the alarm repeats it). Never throws.
   */
  async apply(id: string, requestId: string): Promise<void> {
    const row = this.row(id);
    if (row === null || row.state !== "approved") {
      return;
    }
    const writes = this.writes(id);
    const reads: KvRead[] = writes.map((write) => ({
      key: write.key,
      version: write.version,
    }));
    // A time-to-live counts from the commit, not from the staging.
    const now = Date.now();
    const kvWrites: KvWrite[] = writes.map((write) =>
      write.value === null
        ? { key: write.key, value: null }
        : {
            key: write.key,
            value: write.value,
            expiresAt: write.ttlMs === null ? null : now + write.ttlMs,
          },
    );
    const txnId = changesetCommitKey(id);
    try {
      const versions = await this.commit(
        row,
        txnId,
        reads,
        kvWrites,
        requestId,
      );
      this.finish(id, "applied", { versions });
      log("info", "change set applied", {
        requestId,
        changesetRef: logRef(id),
      });
    } catch (error) {
      if (error instanceof DomainError && DEFINITE_FAILURES.has(error.code)) {
        const changed = await this.changedSince(writes);
        this.finish(id, "conflicted", {
          changed,
          ...(error.code === "transaction_conflict" ||
          error.code === "precondition_failed"
            ? {}
            : { failure: { code: error.code, reason: error.message } }),
        });
        log("info", "change set conflicted", {
          requestId,
          changesetRef: logRef(id),
          failure: error.code,
        });
        return;
      }
      const attempts = row.attempts + 1;
      this.sql.exec(
        `UPDATE changesets SET attempts = ?, due_at = ?
         WHERE id = ? AND state = 'approved'`,
        attempts,
        Date.now() +
          backoffDelayMs(attempts, {
            ...DEFAULT_RETRY_POLICY,
            baseDelayMs: APPLY_RECOVERY_DELAY_MS,
            maxDelayMs: MAX_APPLY_RECOVERY_DELAY_MS,
          }),
        id,
      );
      const attemptCount: number = attempts;
      log("warn", "change set commit left to the recovery alarm", {
        requestId,
        changesetRef: logRef(id),
        attempts: attemptCount,
        ...errorFields(error),
      });
    }
  }

  /** The commit: one slot on its shard, several by this object's engine. */
  private async commit(
    row: ChangesetRow,
    txnId: string,
    reads: readonly KvRead[],
    writes: readonly KvWrite[],
    requestId: string,
  ): Promise<Record<string, number | null>> {
    const slots = new Set(writes.map((write) => slotOf(write.key)));
    const [first] = writes;
    if (first === undefined) {
      throw new DomainError("invalid_request", "a change set writes nothing");
    }
    if (slots.size === 1) {
      const outcome = await callOwner(this.env, [first.key], (shard) =>
        shard.commitKeys(
          {
            reads,
            writes,
            idempotencyKey: txnId,
            fingerprint: row.fingerprint,
            by: row.client,
          },
          requestId,
        ),
      );
      return Object.fromEntries(
        writes.map((write) => [write.key, outcome.snapshot]),
      );
    }
    const parts = new Map<number, { reads: KvRead[]; writes: KvWrite[] }>();
    const partOf = (key: string) => {
      const slot = slotOf(key);
      let part = parts.get(slot);
      if (part === undefined) {
        part = { reads: [], writes: [] };
        parts.set(slot, part);
      }
      return part;
    };
    reads.forEach((read) => partOf(read.key).reads.push(read));
    writes.forEach((write) => partOf(write.key).writes.push(write));
    const split: KvTxnPart[] = [...parts]
      .sort(([a], [b]) => a - b)
      .map(([slot, part]) => ({ slot, ...part, by: row.client }));
    const result = await this.runKv(
      { txnId, fingerprint: row.fingerprint, parts: split },
      requestId,
    );
    if (!result.ok) {
      throw new DomainError(result.error.code, result.error.reason);
    }
    const sequences = result.value.sequences;
    return Object.fromEntries(
      writes.map((write) => [write.key, sequences[slotOf(write.key)] ?? null]),
    );
  }

  /** The staged keys whose version is no longer the staged one. */
  private async changedSince(
    writes: readonly StagedWrite[],
  ): Promise<NonNullable<ChangesetView["changed"]>> {
    const bySlot = new Map<number, StagedWrite[]>();
    for (const write of writes) {
      const slot = slotOf(write.key);
      bySlot.set(slot, [...(bySlot.get(slot) ?? []), write]);
    }
    try {
      const views = await Promise.all(
        [...bySlot.values()].map(async (group) => {
          const keys = group.map((write) => write.key);
          const [first = ""] = keys;
          const view = await callOwner(this.env, [first], (shard) =>
            shard.readKeys(keys, null),
          );
          return group.map((write, index) => ({
            key: write.key,
            staged: write.version,
            now: view.items[index]?.version ?? null,
          }));
        }),
      );
      return views.flat().filter((entry) => entry.staged !== entry.now);
    } catch {
      // Which keys is a courtesy; the outcome is the conflict either way.
      return [];
    }
  }

  /** The ids due for the alarm, at most `limit`. */
  due(now: number, limit: number): string[] {
    return this.sql
      .exec<{ id: string }>(
        `SELECT id FROM changesets WHERE due_at <= ?
         ORDER BY due_at LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map((row) => row.id);
  }

  /** When the alarm must next look at a change set; null for never. */
  nextDue(): number | null {
    return this.sql
      .exec<{ next: number | null }>(
        "SELECT MIN(due_at) AS next FROM changesets",
      )
      .one().next;
  }

  /**
   * The alarm's work on one due change set: expire it, repeat its
   * commit, or delete its record once kept long enough. Never throws.
   */
  async recover(id: string, now: number): Promise<void> {
    const row = this.row(id);
    if (row === null) {
      return;
    }
    if (isTerminal(row.state)) {
      this.sql.exec("DELETE FROM changeset_writes WHERE changeset_id = ?", id);
      this.sql.exec(
        "DELETE FROM changesets WHERE id = ? AND state = ?",
        id,
        row.state,
      );
      return;
    }
    if (row.state === "pending") {
      if (row.expires_at <= now) {
        this.storage.transactionSync(() =>
          this.end(id, "pending", "expired", null),
        );
      } else {
        this.sql.exec(
          "UPDATE changesets SET due_at = expires_at WHERE id = ?",
          id,
        );
      }
      return;
    }
    await this.apply(id, "changeset-recovery");
  }

  /** A pending change set to a terminal state, its values deleted. */
  private end(
    id: string,
    from: ChangesetState,
    to: ChangesetState,
    result: Record<string, unknown> | null,
  ): boolean {
    const now = Date.now();
    const { rowsWritten } = this.sql.exec(
      `UPDATE changesets SET state = ?, decided_at = COALESCE(decided_at, ?),
         result = ?, due_at = ?
       WHERE id = ? AND state = ?`,
      to,
      now,
      result === null ? null : JSON.stringify(result),
      now + CHANGESET_RETENTION_MS,
      id,
      from,
    );
    if (rowsWritten > 0) {
      this.sql.exec("DELETE FROM changeset_writes WHERE changeset_id = ?", id);
    }
    return rowsWritten > 0;
  }

  /** An approved change set to its outcome. */
  private finish(
    id: string,
    to: "applied" | "conflicted",
    result: Record<string, unknown>,
  ): void {
    this.storage.transactionSync(() => this.end(id, "approved", to, result));
  }

  private row(id: string): ChangesetRow | null {
    return (
      this.sql
        .exec<ChangesetRow>("SELECT * FROM changesets WHERE id = ?", id)
        .toArray()[0] ?? null
    );
  }

  private require(id: string): ChangesetView {
    const row = this.row(id);
    if (row === null) {
      throw new Error("a change set just written is not there");
    }
    return viewOf(row);
  }

  private writes(id: string): StagedWrite[] {
    return this.sql
      .exec<WriteRow>(
        `SELECT key, value, ttl_ms, version FROM changeset_writes
         WHERE changeset_id = ? ORDER BY idx`,
        id,
      )
      .toArray()
      .map((row) => ({
        key: row.key,
        value: row.value,
        ttlMs: row.ttl_ms,
        version: row.version,
      }));
  }

  /** A new id naming this pool object. */
  private newId(): string {
    const random = [...crypto.getRandomValues(new Uint8Array(12))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    return `cs_${this.poolIndex()}_${random}`;
  }
}

function viewOf(row: ChangesetRow): ChangesetView {
  const result =
    row.result === null
      ? {}
      : (JSON.parse(row.result) as Pick<
          ChangesetView,
          "versions" | "changed" | "failure"
        >);
  return {
    id: row.id,
    client: row.client,
    state: row.state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    diff: JSON.parse(row.diff) as DiffEntry[],
    ...(result.versions === undefined ? {} : { versions: result.versions }),
    ...(result.changed === undefined ? {} : { changed: result.changed }),
    ...(result.failure === undefined ? {} : { failure: result.failure }),
    note: row.note ?? null,
  };
}
