/**
 * The Shard's data RPCs: one class of its chain (see shard.ts).
 */

import {
  coordinatorFor,
  TXN_RETENTION_MS,
  type Decision,
} from "../coordinator/coordinator";
import {
  capture,
  DomainError,
  type ErrorCode,
  type Result,
} from "../core/errors";
import {
  abortLeg,
  commitLeg,
  commitLegOrRecordLost,
  deferHold,
  notPrepared,
  prepareLeg,
  type Hold,
  type PrepareOutcome,
  type TransferLeg,
} from "../ledger/holds";
import {
  applyTransfer,
  auditLedger,
  createAccount,
  findEntry,
  getAccount,
  listEntries,
  listEntryLegs,
  ownedAccountSlot,
  type Account,
  type AccountKind,
  type CreateAccountOutcome,
  type EntryLegPage,
  type EntryPage,
  type LedgerAudit,
  type TransferOutcome,
  type TransferRequest,
} from "../ledger/ledger";
import {
  AUTO_KEY_PREFIX,
  AUTO_KEY_RETENTION_MS,
  CLIENT_KEY_RETENTION_MS,
  commitKeys,
  commonSlot,
  liveBefore,
  readChanges,
  findCommitNote,
  holdAbsent,
  MAX_ABSENT_HOLD_MS,
  readKeys,
  settleCommitKey,
  scanKeys,
  type KvChangePage,
  type KvScanPage,
  type KvCommit,
  type KvCommitOutcome,
  type KvItem,
  type KvRead,
  type KvSnapshot,
  type KvWrite,
  keysOf,
} from "../kv/kv";
import {
  abortKvPart,
  commitKvPart,
  deferPart,
  prepareKvPart,
  type KvPart,
  type KvPartRef,
  type KvPrepareOutcome,
  type PreparedPart,
} from "../kv/txn";
import { requireFence, type Fence } from "../kv/leases";
import { errorFields, log, logRef } from "../core/log";
import type { LatestRead } from "../kv/read-cache";
import { sha256Hex } from "../core/digest";
import { slotOf } from "../slots/partition";
import { withRetry } from "../core/retry";
import { callOwner } from "../cluster/router";
import { coordinatorStub } from "../cluster/residency";
import { MAX_BATCH_KEYS } from "../core/validation";
import { requireOwned, requireOwnedSlot } from "../slots/ownership";
import { IN_DOUBT_RETRY_DELAY_MS, ShardBase } from "./base";
import {
  applyRows,
  inDoubtOf,
  noteHeld,
  type AppliedSuspensions,
  type ClientSuspensionRow,
  type SuspensionSpan,
} from "./suspensions";

/**
 * The longest a change-feed read waits for a commit, in milliseconds
 * (`kvChanges`). Short, so that a waiting request holds the shard (and
 * the Worker's request) for no longer than a long poll should.
 */
export const MAX_CHANGES_WAIT_MS = 25_000;

/**
 * How long a prepared leg waits for the coordinator's decision before this
 * shard starts asking for it, in milliseconds. Comfortably longer than a
 * healthy transaction takes, so the inquiry only runs when something broke.
 */
export const IN_DOUBT_TIMEOUT_MS = 30_000;

/**
 * How long the tombstone of a lost transfer leg is kept, in milliseconds
 * (see holds.ts). A week: well past the day the coordinator keeps the
 * record that names the leg lost (TXN_RETENTION_MS), and past any message
 * of that attempt still in flight.
 */
export const LOST_LEG_RETENTION_MS = 7 * TXN_RETENTION_MS;

/** Whether a put created a new key or replaced an existing one. */
export type PutOutcome = "created" | "updated";

/** The result of a single-key put. */
export interface PutResult {
  readonly outcome: PutOutcome;
  /** The key's new version. */
  readonly version: number;
  /** True when this was a retry of a write that had already been applied. */
  readonly replayed: boolean;
  /**
   * The R2 object the stored version references, or null. On a replay it
   * is the first attempt's, which can be this call's own upload when an
   * earlier attempt of the same call was applied but its reply was lost.
   */
  readonly blob: string | null;
}

/** Optional parts of a single-key put. */
export interface PutExtras {
  /** Time-to-live in milliseconds; the value expires that long after the write. */
  readonly ttlMs?: number | null;
  /** A large value already uploaded to R2 (see large-values.ts). */
  readonly blob?: { readonly ref: string; readonly digest: string };
  /**
   * The client that sent the write (attribution, THREAT-MODEL.md I28),
   * recorded with the version. Absent from older Workers: null.
   */
  readonly by?: string | null;
  /**
   * A lease that must be held with this token for the write to apply,
   * checked in its transaction (kv/leases.ts requireFence), a dry run's
   * rehearsal included.
   */
  readonly fence?: Fence;
}

/** Optional parts of a single-key delete. */
export interface DeleteExtras {
  /** The client that sent the delete (attribution); absent: null. */
  readonly by?: string | null;
  /** A lease the delete needs held (see {@link PutExtras}). */
  readonly fence?: Fence;
}

/** The fingerprints a put is checked against (see `putFingerprints`). */
interface PutFingerprints {
  readonly fingerprint: string;
  readonly legacy: string | null;
}

/** The result of a single-key delete. */
export interface DeleteResult {
  /** Whether the key existed. */
  readonly existed: boolean;
  /** The slot sequence of the delete. */
  readonly snapshot: number;
  /** True when this was a retry of a delete that had already been applied. */
  readonly replayed: boolean;
}

/**
 * When a single-key write may proceed:
 *  - "any": always;
 *  - "absent": only if the key does not exist (create, never overwrite);
 *  - "version": only if the key is still at that version (no lost update).
 */
export type WriteCondition =
  | { readonly kind: "any" }
  | { readonly kind: "absent" }
  | { readonly kind: "version"; readonly version: number };

/**
 * Key-value reads and writes, the change feed, the ledger, the shard's
 * part in transfers' and multi-slot transactions' two-phase commits, the
 * in-doubt resolution the alarm runs for those, and audits of the data.
 * One class of the Shard's chain (see shard.ts); abstract, like all but
 * the last.
 */
export abstract class ShardData extends ShardBase {
  // Client suspensions (suspensions.ts)

  /**
   * Keeps the clients' suspensions the Directory hands over, each row only
   * if newer than the one held, and from then on refuses the suspended
   * ones' writes (writeAs). Idempotent. With `countFor`, also says how
   * many of that client's prepared parts and legs wait for a decision.
   */
  applyClientSuspensions(
    rows: readonly ClientSuspensionRow[],
    countFor: string | null = null,
    span: SuspensionSpan | null = null,
  ): Result<AppliedSuspensions> {
    return capture(() => {
      const { applied, held } = this.ctx.storage.transactionSync(() => ({
        applied: applyRows(this.sql, rows),
        held: noteHeld(this.sql, span),
      }));
      this.forgetWriters();
      return {
        applied,
        inDoubt: countFor === null ? 0 : inDoubtOf(this.sql, countFor),
        held,
      };
    });
  }

  // Key-value

  /**
   * Reads one key, now or at a snapshot of its slot. An absent key is
   * reported with a null value and version.
   */
  getValue(key: string, snapshot: number | null): Result<KvItem> {
    return capture(() => {
      const [item] = readKeys(this.sql, [key], snapshot, this.reading()).items;
      // readKeys returns exactly one item per requested key.
      return item as KvItem;
    });
  }

  /**
   * Reads the latest value of one key for the Worker's cached read path.
   *
   * `knownVersion` is the version the Worker already holds a cached value
   * for. If the key is still at that version the value is not sent again
   * (`unchanged: true`): the round trip confirms freshness without moving
   * the data. This is the same idea as an HTTP conditional GET.
   */
  async readLatest(
    key: string,
    knownVersion: number | null,
  ): Promise<Result<LatestRead>> {
    const read = capture(() => {
      const view = readKeys(this.sql, [key], null, this.reading());
      // readKeys returns exactly one item per requested key.
      return { item: view.items[0] as KvItem, snapshot: view.snapshot };
    });
    if (!read.ok) {
      return read;
    }
    const { item, snapshot } = read.value;
    if (item.version === null || item.version !== knownVersion) {
      return { ok: true, value: { item, snapshot, unchanged: false } };
    }
    // The Worker checks its cached copy against this digest (read-cache.ts).
    const digest = await sha256Hex(item.value ?? "");
    return {
      ok: true,
      value: {
        item: { ...item, value: null },
        snapshot,
        unchanged: true,
        digest,
      },
    };
  }

  /**
   * Writes one key if `condition` holds, at most once per idempotency key.
   *
   * Why even a plain put needs a key: a call whose reply is lost is sent
   * again, and so can arrive twice. A conditional put would then fail its
   * own condition; an unconditional one would be applied twice, and if
   * another client wrote in between, the second application would silently
   * undo that write. With the key, the second arrival finds the stored
   * result of the first and changes nothing.
   */
  async putValue(
    key: string,
    value: string,
    condition: WriteCondition,
    idempotencyKey: string,
    extras: PutExtras = {},
  ): Promise<Result<PutResult>> {
    const fingerprints = await putFingerprints(key, value, condition, extras);
    return capture(() =>
      // The read of the current version and the write are in one
      // synchronous transaction, so no other request can slip in between;
      // and so is the check of the writer's suspension (writeAs).
      this.writeAs(
        extras.by,
        () =>
          this.applyPut(
            key,
            value,
            condition,
            idempotencyKey,
            extras,
            fingerprints,
          ),
        (put) => put.replayed,
      ),
    );
  }

  /**
   * A dry run of {@link putValue}: the same write, every check included
   * (the condition, the idempotency record), rolled back (`rehearse`).
   * Answers what the put would answer; writes nothing. A replay answers
   * `replayed: true`, as the put would.
   */
  async dryRunPut(
    key: string,
    value: string,
    condition: WriteCondition,
    idempotencyKey: string,
    extras: PutExtras = {},
  ): Promise<Result<PutResult>> {
    const fingerprints = await putFingerprints(key, value, condition, extras);
    return capture(() =>
      this.rehearse(() =>
        this.applyPut(
          key,
          value,
          condition,
          idempotencyKey,
          extras,
          fingerprints,
        ),
      ),
    );
  }

  /**
   * The put itself, run by {@link putValue} in a write and by
   * {@link dryRunPut} in a rehearsal: one body, so the two cannot drift.
   * Synchronous: it runs inside `transactionSync`.
   */
  private applyPut(
    key: string,
    value: string,
    condition: WriteCondition,
    idempotencyKey: string,
    extras: PutExtras,
    fingerprints: PutFingerprints,
  ): PutResult {
    const now = Date.now();
    if (extras.fence !== undefined) {
      requireFence(this.sql, slotOf(key), extras.fence, idempotencyKey, now);
    }
    const stored =
      fingerprints.legacy === null
        ? undefined
        : this.sql
            .exec<{ fingerprint: string }>(
              "SELECT fingerprint FROM kv_commits WHERE slot = ? AND idempotency_key = ?",
              slotOf(key),
              idempotencyKey,
            )
            .toArray()[0]?.fingerprint;
    const expiresAt =
      extras.ttlMs === undefined || extras.ttlMs === null
        ? null
        : now + extras.ttlMs;
    const { snapshot, replayed, existedBefore } = this.commitOne(
      { key, value, expiresAt, blob: extras.blob?.ref ?? null },
      condition,
      idempotencyKey,
      stored === fingerprints.legacy && stored !== undefined
        ? stored
        : fingerprints.fingerprint,
      now,
      extras.by ?? null,
    );
    // A replay reports what the ORIGINAL write found, not what is
    // there now (which is, at the least, the original write itself).
    const created = !(
      existedBefore ?? liveBefore(this.sql, key, snapshot, now)
    );
    const blob = replayed
      ? (this.sql
          .exec<{ blob: string | null }>(
            "SELECT blob FROM kv_versions WHERE key = ? AND seq = ?",
            key,
            snapshot,
          )
          .toArray()[0]?.blob ?? null)
      : (extras.blob?.ref ?? null);
    return {
      outcome: created ? "created" : "updated",
      version: snapshot,
      replayed,
      blob,
    };
  }

  /**
   * Deletes one key if `condition` holds, at most once per idempotency key
   * (see {@link putValue}). Deleting a missing key succeeds.
   */
  async deleteValue(
    key: string,
    condition: WriteCondition,
    idempotencyKey: string,
    extras: DeleteExtras = {},
  ): Promise<Result<DeleteResult>> {
    const fingerprint = await writeFingerprint(key, null, condition, null);
    return capture(() =>
      this.writeAs(
        extras.by,
        () =>
          this.applyDelete(key, condition, idempotencyKey, extras, fingerprint),
        (deleted) => deleted.replayed,
      ),
    );
  }

  /**
   * A dry run of {@link deleteValue}: the same delete, rolled back
   * (`rehearse`). Answers what the delete would; writes nothing.
   */
  async dryRunDelete(
    key: string,
    condition: WriteCondition,
    idempotencyKey: string,
    extras: DeleteExtras = {},
  ): Promise<Result<DeleteResult>> {
    const fingerprint = await writeFingerprint(key, null, condition, null);
    return capture(() =>
      this.rehearse(() =>
        this.applyDelete(key, condition, idempotencyKey, extras, fingerprint),
      ),
    );
  }

  /** The delete itself, for a write or a rehearsal (see {@link applyPut}). */
  private applyDelete(
    key: string,
    condition: WriteCondition,
    idempotencyKey: string,
    extras: DeleteExtras,
    fingerprint: string,
  ): DeleteResult {
    const now = Date.now();
    if (extras.fence !== undefined) {
      requireFence(this.sql, slotOf(key), extras.fence, idempotencyKey, now);
    }
    const { snapshot, replayed, existedBefore } = this.commitOne(
      { key, value: null },
      condition,
      idempotencyKey,
      fingerprint,
      now,
      extras.by ?? null,
    );
    const existed = existedBefore ?? liveBefore(this.sql, key, snapshot, now);
    return { existed, snapshot, replayed };
  }

  /** Reads several keys of one slot at one snapshot. See {@link readKeys}. */
  readKeys(
    keys: readonly string[],
    snapshot: number | null,
  ): Result<KvSnapshot> {
    return capture(() => readKeys(this.sql, keys, snapshot, this.reading()));
  }

  /**
   * Reads several keys of one slot now, as {@link readKeys}, and holds
   * each one read absent until `until` (kv.ts holdAbsent), at the
   * snapshot it was read at: a change set staging them (routes/
   * changesets.ts) commits on "still absent, and never written since"
   * (KvRead.since). Idempotent: a repeat reads again and holds again.
   * `until` is cut to MAX_ABSENT_HOLD_MS from now. `since` names, for
   * keys that were deleted earlier, the sequence to hold them from (a
   * saga's delete); such a key is not held at all when the slot's history
   * no longer reaches back to it, as the hold would prove nothing.
   * @throws DomainError as readKeys; `invalid_request` for an `until` past.
   */
  readKeysHeld(
    keys: readonly string[],
    until: number,
    since: Readonly<Record<string, number>> = {},
  ): Result<KvSnapshot> {
    return capture(() => {
      const now = Date.now();
      if (!Number.isSafeInteger(until) || until <= now) {
        throw new DomainError(
          "invalid_request",
          "a hold must end in the future",
        );
      }
      const view = readKeys(this.sql, keys, null, this.reading());
      const absent = view.items
        .filter((item) => item.version === null)
        .map((item) => item.key);
      const slot = slotOf(keys[0] as string);
      // At most the longest change set's time: the Worker's clock is not this
      // object's.
      const end = Math.min(until, now + MAX_ABSENT_HOLD_MS);
      const hold = (held: readonly string[], from: number): void => {
        if (held.length > 0) {
          holdAbsent(this.sql, slot, held, from, end, now);
        }
      };
      hold(
        absent.filter((key) => !Object.hasOwn(since, key)),
        view.snapshot,
      );
      for (const key of absent) {
        const from = Object.hasOwn(since, key) ? since[key] : undefined;
        if (from !== undefined) {
          hold([key], Math.min(from, view.snapshot));
        }
      }
      return view;
    });
  }

  /**
   * The record of an applied commit under `idempotencyKey` in the slot of
   * `key`, with the note it kept (kv.ts findCommitNote): for a replay
   * that answers from what the first attempt did (routes/undo.ts). Null
   * when there is none of that fingerprint. Read-only.
   */
  commitNote(
    key: string,
    idempotencyKey: string,
    fingerprint: string,
  ): Result<{ readonly seq: number; readonly note: string | null } | null> {
    return capture(() =>
      findCommitNote(this.sql, key, idempotencyKey, fingerprint, Date.now()),
    );
  }

  /**
   * For a coordinator only (never a data route): settles whether a
   * one-slot commit under `idempotencyKey` is in, refusing it for good if
   * not (kv.ts settleCommitKey). Idempotent.
   */
  settleCommitKey(
    key: string,
    idempotencyKey: string,
    fingerprint: string,
  ): Result<boolean> {
    return capture(() =>
      this.write(() =>
        settleCommitKey(this.sql, key, idempotencyKey, fingerprint, Date.now()),
      ),
    );
  }

  /**
   * Reads the latest values of keys of several slots of this shard, one
   * snapshot per slot: the batch read. Large values come without their
   * bytes (`blob` set, `value` ""), for the Worker to fetch from R2.
   */
  readSlots(
    groups: readonly (readonly string[])[],
  ): Result<readonly KvSnapshot[]> {
    return capture(() => {
      const total = groups.reduce((sum, keys) => sum + keys.length, 0);
      if (total > MAX_BATCH_KEYS) {
        throw new DomainError(
          "invalid_request",
          `at most ${MAX_BATCH_KEYS} keys can be read at once`,
        );
      }
      return groups.map((keys) =>
        readKeys(this.sql, keys, null, this.reading(), MAX_BATCH_KEYS),
      );
    });
  }

  /** One page of a prefix scan. See {@link scanKeys}. */
  scanKeys(scan: {
    readonly prefix: string;
    readonly after: string | null;
    readonly limit: number;
    readonly snapshot: number | null;
    readonly withValues: boolean;
  }): Result<KvScanPage> {
    return capture(() => scanKeys(this.sql, scan, this.reading()));
  }

  /**
   * One page of the change feed of a prefix (see {@link readChanges}),
   * waiting up to `waitMs` (at most MAX_CHANGES_WAIT_MS) for a commit when
   * there is nothing after the cursor yet: a long poll.
   *
   * The one RPC here that awaits something other than storage: while it
   * waits, other requests run, and every write (`write`) wakes it to read
   * again, in a synchronous block of its own like any other read. The
   * waiters live in memory, against the rule of this class: losing them
   * (an eviction, a deploy) only ends their waits early, the caller's
   * call fails and is retried with the same cursor, and nothing is lost,
   * since the cursor, not the waiter, says what was delivered. A wait
   * that saw only other prefixes' commits answers, at its end, the cursor
   * they moved it to.
   */
  async kvChanges(request: {
    readonly prefix: string;
    readonly from: number | null;
    readonly limit: number;
    readonly waitMs: number;
    /** Only changes this client wrote (see readChanges); absent: all. */
    readonly by?: string | null;
  }): Promise<Result<KvChangePage>> {
    if (!Number.isSafeInteger(request.waitMs) || request.waitMs < 0) {
      return {
        ok: false,
        error: {
          code: "invalid_request",
          reason: "the wait must be a non-negative number of milliseconds",
        },
      };
    }
    // Date.now() is used for the wait's length only, never for ordering.
    const deadline = Date.now() + Math.min(request.waitMs, MAX_CHANGES_WAIT_MS);
    let from = request.from;
    for (;;) {
      const page = capture(() =>
        readChanges(this.sql, {
          prefix: request.prefix,
          from,
          limit: request.limit,
          by: request.by ?? null,
        }),
      );
      if (
        !page.ok ||
        from === null ||
        page.value.changes.length > 0 ||
        page.value.more ||
        Date.now() >= deadline
      ) {
        return page;
      }
      from = page.value.cursor;
      // semguard: -typescript/no-await-in-loop -- a long poll: waits for the next write before reading the changes again
      await this.nextWrite(deadline);
    }
  }

  /**
   * Commits a multi-key transaction against one slot, refusing it if any
   * key it read has changed. See {@link commitKeys}.
   */
  commitKeys(
    commit: KvCommit,
    requestId: string,
    fence?: Fence,
  ): Result<KvCommitOutcome> {
    const result = capture(() =>
      this.writeAs(
        commit.by,
        () => this.applyCommit(commit, fence),
        (outcome) => outcome.replayed,
      ),
    );
    log("info", "kv commit", {
      requestId,
      txnRef: logRef(commit.idempotencyKey),
      shard: this.shardName(),
      outcome: !result.ok
        ? result.error.code
        : result.value.replayed
          ? "replayed"
          : "committed",
    });
    return result;
  }

  /**
   * A dry run of {@link commitKeys}: the same commit, its fence and reads
   * checked and its idempotency record looked up, rolled back
   * (`rehearse`). Answers the sequence it would take (or the replayed
   * one); writes nothing.
   */
  dryRunCommit(commit: KvCommit, fence?: Fence): Result<KvCommitOutcome> {
    return capture(() => this.rehearse(() => this.applyCommit(commit, fence)));
  }

  /**
   * The commit itself, for a write or a rehearsal (see {@link applyPut}):
   * the fence, when there is one, checked in the same transaction.
   */
  private applyCommit(
    commit: KvCommit,
    fence: Fence | undefined,
  ): KvCommitOutcome {
    const now = Date.now();
    if (fence !== undefined) {
      requireFence(
        this.sql,
        commonSlot(keysOf(commit)),
        fence,
        commit.idempotencyKey,
        now,
      );
    }
    return commitKeys(this.sql, commit, "transaction_conflict", now);
  }

  // Ledger

  /**
   * Creates a ledger account. Idempotent; see {@link createAccount}.
   * `by` is the client opening it (attribution); absent from older
   * Workers: null.
   */
  createAccount(
    accountId: string,
    kind: AccountKind,
    by: string | null = null,
  ): Result<CreateAccountOutcome> {
    return capture(() =>
      this.writeAs(
        by,
        () => createAccount(this.sql, accountId, kind, by),
        (outcome) => !outcome.created,
      ),
    );
  }

  /** A dry run of {@link createAccount}, rolled back (`rehearse`). */
  dryRunCreateAccount(
    accountId: string,
    kind: AccountKind,
    by: string | null = null,
  ): Result<CreateAccountOutcome> {
    return capture(() =>
      this.rehearse(() => createAccount(this.sql, accountId, kind, by)),
    );
  }

  /** Reads a ledger account. */
  getAccount(accountId: string): Result<Account> {
    return capture(() => getAccount(this.sql, accountId));
  }

  /**
   * The leg a transfer left in an account's ledger, or null when it left
   * none. Asked by the holder of the transfer's other leg once no
   * coordinator remembers the transfer (see resolveHold).
   * @returns `stale_map` or `slot_migrating` if this shard does not serve
   *   the account.
   */
  committedLeg(
    accountId: string,
    transferId: string,
  ): Result<{ counterparty: string; amount: number } | null> {
    return capture(() => {
      ownedAccountSlot(this.sql, accountId);
      const entry = findEntry(this.sql, accountId, transferId);
      return entry === null
        ? null
        : { counterparty: entry.counterparty, amount: entry.amount };
    });
  }

  /**
   * Moves money between two accounts of this shard, exactly once per
   * transfer id. See {@link applyTransfer}.
   *
   * @param requestId the Worker request that caused this call, so one
   *   transfer can be followed through Worker and shard logs.
   */
  transfer(
    request: TransferRequest,
    requestId: string,
    by: string | null = null,
  ): Result<TransferOutcome> {
    const result = capture(() =>
      this.writeAs(
        by,
        () => applyTransfer(this.sql, request, by),
        (outcome) => outcome.replayed,
      ),
    );
    const outcome: "replayed" | "committed" | ErrorCode =
      describeTransferResult(result);
    log("info", "transfer", {
      requestId,
      transferRef: logRef(request.transferId),
      shard: this.shardName(),
      outcome,
    });
    return result;
  }

  /**
   * A dry run of {@link transfer}: both legs checked (funds, limits, the
   * transfer id's earlier use, a transfer of it in flight), rolled back
   * (`rehearse`). Answers what the transfer would; moves nothing.
   */
  dryRunTransfer(
    request: TransferRequest,
    by: string | null = null,
  ): Result<TransferOutcome> {
    return capture(() =>
      this.rehearse(() => applyTransfer(this.sql, request, by)),
    );
  }

  /** Lists one page of an account's entries. See {@link listEntries}. */
  listEntries(
    accountId: string,
    after: number,
    limit: number,
  ): Result<EntryPage> {
    return capture(() => listEntries(this.sql, accountId, after, limit));
  }

  // Two-phase commit participant. Called by the Coordinator of a
  // cross-shard transfer; see holds.ts for the protocol.

  /**
   * Phase one: reserve one leg of a transfer. The hold is durable before
   * the reply leaves this object, so "prepared" is a promise that survives
   * eviction. Also arms the alarm that will ask the coordinator for the
   * decision if none arrives.
   */
  async prepareTransfer(
    leg: TransferLeg,
    requestId: string,
  ): Promise<Result<PrepareOutcome>> {
    // A suspended client's leg is refused unless it is in the ledger
    // already ("applied"): the coordinator then aborts the transfer, or
    // learns that it was applied (writeAs). Its commit is never refused:
    // that is a decision taken (I45).
    const result = capture(() =>
      this.writeAs(
        leg.by,
        () => prepareLeg(this.sql, leg, Date.now() + IN_DOUBT_TIMEOUT_MS),
        (outcome) => outcome === "applied",
      ),
    );
    this.logLeg("prepare", leg, requestId, result);
    // A storage operation: awaiting it does not let other requests in, and
    // it commits together with the hold written above.
    await this.scheduleAlarm();
    return result;
  }

  /**
   * A dry run of one leg of a transfer across shards: the checks of
   * {@link prepareTransfer} (the account, funds, limits, the transfer id's
   * earlier use), its hold rolled back (`rehearse`). Answers "prepared"
   * (the leg could be reserved now) or "applied" (it is in the ledger
   * already: a replay). Reserves nothing, arms no alarm: a point-in-time
   * check, not a reservation.
   */
  dryRunPrepareTransfer(leg: TransferLeg): Result<PrepareOutcome> {
    return capture(() =>
      this.rehearse(() =>
        prepareLeg(this.sql, leg, Date.now() + IN_DOUBT_TIMEOUT_MS),
      ),
    );
  }

  /**
   * Phase two: turn the hold for exactly this leg (and attempt) into a
   * ledger entry. Idempotent. A leg neither held nor applied is answered
   * `transfer_not_prepared` and leaves a tombstone that refuses a late
   * prepare of the attempt (holds.ts), committed before the answer.
   */
  commitTransfer(leg: TransferLeg, requestId: string): Result<void> {
    const result = capture(() => {
      const committed = this.write(() =>
        commitLegOrRecordLost(
          this.sql,
          leg,
          Date.now() + LOST_LEG_RETENTION_MS,
        ),
      );
      if (!committed) {
        throw notPrepared(leg);
      }
    });
    this.logLeg("commit", leg, requestId, result);
    return result;
  }

  /**
   * Phase two: drop the hold for exactly this leg (and attempt). Idempotent;
   * a hold of another attempt is left alone, and a hold a promotion
   * restored is left to the in-doubt check (holds.ts abortLeg).
   */
  abortTransfer(leg: TransferLeg, requestId: string): Result<void> {
    const result = capture(() =>
      this.write(() =>
        abortLeg(this.sql, leg, { by: "message", now: Date.now() }),
      ),
    );
    this.logLeg("abort", leg, requestId, result);
    return result;
  }

  /**
   * Multi-slot key-value transaction, phase one: validate this slot's part
   * and lock its keys (kv/txn.ts). Arms the in-doubt check, like a hold.
   */
  async prepareKvPart(
    part: KvPart,
    requestId: string,
  ): Promise<Result<KvPrepareOutcome>> {
    // As for a transfer's leg: refused while its client is suspended,
    // unless it committed already; its commit never is (I45).
    const result = capture(() =>
      this.writeAs(
        part.by,
        () =>
          prepareKvPart(
            this.sql,
            part,
            Date.now() + IN_DOUBT_TIMEOUT_MS,
            Date.now(),
          ),
        (outcome) => outcome === "applied",
      ),
    );
    this.logPart("prepare", part, requestId, result);
    await this.scheduleAlarm();
    return result;
  }

  /**
   * A dry run of one part of a multi-slot commit: the checks of
   * {@link prepareKvPart} (reads, locks, the transaction id's earlier
   * use), its locks rolled back (`rehearse`). Answers "prepared" (the part
   * could be prepared now) or "applied" (it committed already: a replay).
   * Locks nothing, arms no alarm, reaches no coordinator.
   */
  dryRunKvPart(part: KvPart): Result<KvPrepareOutcome> {
    return capture(() =>
      this.rehearse(() =>
        prepareKvPart(
          this.sql,
          part,
          Date.now() + IN_DOUBT_TIMEOUT_MS,
          Date.now(),
        ),
      ),
    );
  }

  /** Phase two: apply the part. Returns its commit sequence. Idempotent. */
  commitKvPart(ref: KvPartRef, requestId: string): Result<number> {
    const result = capture(() =>
      this.write(() => commitKvPart(this.sql, ref, Date.now())),
    );
    this.logPart("commit", ref, requestId, result);
    return result;
  }

  /**
   * Phase two: drop the part's locks. Idempotent; a part a promotion
   * restored is left to the in-doubt check (kv/txn.ts abortKvPart).
   */
  abortKvPart(ref: KvPartRef, requestId: string): Result<void> {
    const result = capture(() =>
      this.write(() =>
        abortKvPart(this.sql, ref, { by: "message", now: Date.now() }),
      ),
    );
    this.logPart("abort", ref, requestId, result);
    return result;
  }

  // In-doubt resolution, run by the alarm (shard.ts): holds and parts whose
  // decision is overdue are settled by asking their coordinator.

  /**
   * Asks the coordinator of one hold for its decision and applies it.
   *
   * The call to the coordinator is an await on another object, so other
   * requests may run meanwhile (including the very commit or abort this is
   * asking about). The decision is therefore applied in a fresh synchronous
   * transaction that re-reads the hold; commit and abort are idempotent.
   */
  protected async resolveHold(hold: Hold): Promise<void> {
    const defer = (): void => {
      try {
        this.write(() => {
          if (this.slotIs(slotOf(hold.accountId), "owned")) {
            deferHold(this.sql, hold, Date.now() + IN_DOUBT_RETRY_DELAY_MS);
          }
        });
      } catch {
        // Best-effort deferral; ignore if the slot moved or write failed.
      }
    };
    try {
      const leg = holdLeg(hold);
      let answer = await withRetry(() =>
        coordinatorFor(this.env, hold.transferId).resolve(leg),
      );
      if (answer === "unknown") {
        // A transfer begun before coordinators were pooled is known to the
        // object named after its id (see coordinator.ts).
        answer = await withRetry(() =>
          coordinatorStub(this.env, hold.transferId).resolve(leg),
        );
      }
      const decision: Decision =
        answer === "unknown" ? await this.decideForgotten(hold) : answer;
      const applied = capture(() =>
        this.write(() => this.applyDecision(hold, decision)),
      );
      if (!applied.ok) {
        defer();
      }
      log("info", "in-doubt hold resolved", {
        transferRef: logRef(hold.transferId),
        side: hold.amount < 0 ? "debit" : "credit",
        shard: this.shardName(),
        decision,
        // A failure here means the slot is frozen or has moved away; the
        // hold travels with it and its new owner will resolve it.
        outcome: applied.ok ? "ok" : applied.error.code,
      });
    } catch (error) {
      defer();
      log("warn", "in-doubt inquiry failed", {
        transferRef: logRef(hold.transferId),
        ...errorFields(error),
      });
    }
  }

  /**
   * The decision for a hold no coordinator remembers. On a shard that was
   * never rewound that is a transfer over and forgotten: a commit removes
   * both holds before the record is deleted, so it was aborted. But a
   * restored copy put into service (a promotion) can hold a leg its
   * coordinator committed after the restore point and has since
   * forgotten: aborting it would keep the other leg's money moved on one
   * side only. The other leg's ledger, on its live owner, still says what
   * happened: an entry for this transfer that pairs with this hold means
   * it committed. Its absence means it did not: the other side then
   * holds its leg or nothing, and decides abort by this same rule.
   */
  private async decideForgotten(hold: Hold): Promise<Decision> {
    const other = await callOwner(this.env, [hold.counterparty], (shard) =>
      shard.committedLeg(hold.counterparty, hold.transferId),
    );
    return other !== null &&
      other.counterparty === hold.accountId &&
      other.amount === -hold.amount
      ? "commit"
      : "abort";
  }

  /** Asks the coordinator of one prepared part for its decision. */
  protected async resolvePart(part: PreparedPart): Promise<void> {
    const defer = (): void => {
      try {
        this.write(() => {
          if (this.slotIs(part.slot, "owned")) {
            deferPart(this.sql, part, Date.now() + IN_DOUBT_RETRY_DELAY_MS);
          }
        });
      } catch {
        // Best-effort deferral; ignore if the slot moved or write failed.
      }
    };
    try {
      const answer = await withRetry(() =>
        coordinatorFor(this.env, part.txnId).resolveKv(part),
      );
      // Unknown to the coordinator: over and forgotten, never a missed
      // commit (a committed transaction is remembered for a month after
      // its record's purge, kv_committed). An abort gives an adopted part
      // back to the attempt it was prepared for, which asks in turn.
      const decision: Decision = answer === "unknown" ? "abort" : answer;
      const applied = capture(() =>
        this.write(() => {
          if (decision === "commit") {
            commitKvPart(this.sql, part, Date.now());
          } else if (decision === "abort") {
            abortKvPart(this.sql, part, { by: "inquiry", now: Date.now() });
          } else {
            requireOwnedSlot(this.sql, part.slot);
            deferPart(this.sql, part, Date.now() + IN_DOUBT_RETRY_DELAY_MS);
          }
        }),
      );
      if (!applied.ok) {
        defer();
      }
      log("info", "in-doubt transaction part resolved", {
        txnRef: logRef(part.txnId),
        slot: part.slot,
        shard: this.shardName(),
        decision,
        outcome: applied.ok ? "ok" : applied.error.code,
      });
    } catch (error) {
      defer();
      log("warn", "in-doubt inquiry failed", {
        txnRef: logRef(part.txnId),
        ...errorFields(error),
      });
    }
  }

  private applyDecision(hold: Hold, decision: Decision): void {
    if (decision === "commit") {
      commitLeg(this.sql, holdLeg(hold));
    } else if (decision === "abort") {
      abortLeg(this.sql, holdLeg(hold), { by: "inquiry", now: Date.now() });
    } else {
      // Still undecided: look again later, and let other holds go first.
      requireOwned(this.sql, slotOf(hold.accountId), null);
      deferHold(this.sql, hold, Date.now() + IN_DOUBT_RETRY_DELAY_MS);
    }
  }

  // Audits. Read-only.

  /** Checks the ledger rows of this shard. Read-only. */
  auditLedger(): LedgerAudit {
    return auditLedger(this.sql);
  }

  /**
   * Checks multi-slot key-value transaction state on this shard: counts
   * unsettled parts and locks, and lists multi-slot commit records (those
   * with `peers`) up to `limit` so a cluster audit can check peer pairing.
   * `latestWrite` is when the last write that left a commit record here
   * was made (null without one): no record expired and was collected
   * after it, since only a write collects them.
   */
  auditKv(limit = 50_000): {
    readonly pendingParts: number;
    readonly pendingLocks: number;
    readonly commits: readonly {
      readonly slot: number;
      readonly txnId: string;
      readonly fingerprint: string;
      readonly peers: readonly number[];
      readonly expiresAt: number;
    }[];
    readonly truncated: boolean;
    readonly latestWrite: number | null;
  } {
    const pendingParts = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM kv_parts")
      .one().n;
    const pendingLocks = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM kv_locks")
      .one().n;
    const rows = this.sql
      .exec<{
        slot: number;
        idempotency_key: string;
        fingerprint: string;
        peers: string;
        expires_at: number;
      }>(
        `SELECT slot, idempotency_key, fingerprint, peers, expires_at
         FROM kv_commits WHERE peers IS NOT NULL LIMIT ?`,
        limit + 1,
      )
      .toArray();
    const truncated = rows.length > limit;
    const commits = rows.slice(0, limit).map((row) => {
      let peers: number[] = [];
      try {
        const parsed: unknown = JSON.parse(row.peers);
        if (
          Array.isArray(parsed) &&
          parsed.every((slot) => typeof slot === "number")
        ) {
          peers = parsed;
        }
      } catch {
        // Malformed peers JSON will fail pairing when empty/mismatched.
      }
      return {
        slot: row.slot,
        txnId: row.idempotency_key,
        fingerprint: row.fingerprint,
        peers,
        expiresAt: row.expires_at,
      };
    });
    const latestWrite = this.sql
      .exec<{ at: number | null }>(
        `SELECT MAX(expires_at - CASE WHEN substr(idempotency_key, 1, ?) = ?
                                      THEN ? ELSE ? END) AS at
         FROM kv_commits`,
        AUTO_KEY_PREFIX.length,
        AUTO_KEY_PREFIX,
        AUTO_KEY_RETENTION_MS,
        CLIENT_KEY_RETENTION_MS,
      )
      .one().at;
    return { pendingParts, pendingLocks, commits, truncated, latestWrite };
  }

  /** One page of this shard's entries, for the cluster-wide pairing check. */
  listEntryLegs(
    after: { readonly accountId: string; readonly version: number } | null,
  ): EntryLegPage {
    return listEntryLegs(this.sql, after);
  }

  /** Logs one step of a transaction part. Keys are left out. */
  private logPart(
    phase: "prepare" | "commit" | "abort",
    part: KvPartRef,
    requestId: string,
    result: Result<unknown>,
  ): void {
    log("info", `transaction part ${phase}`, {
      requestId,
      txnRef: logRef(part.txnId),
      slot: part.slot,
      attempt: part.attempt,
      shard: this.shardName(),
      outcome: result.ok ? "ok" : result.error.code,
    });
  }

  /**
   * Logs one step of a transfer leg. The account id is left out, like
   * every key and account id in the logs (they may be personal data); the
   * transfer id and the side identify the leg.
   */
  private logLeg(
    phase: "prepare" | "commit" | "abort",
    leg: TransferLeg,
    requestId: string,
    result: Result<PrepareOutcome | void>,
  ): void {
    const outcome: PrepareOutcome | "ok" | ErrorCode = result.ok
      ? (result.value ?? "ok")
      : result.error.code;
    log("info", `transfer ${phase}`, {
      requestId,
      transferRef: logRef(leg.transferId),
      side: leg.amount < 0 ? "debit" : "credit",
      shard: this.shardName(),
      outcome,
    });
  }

  /** How client reads see the data: as of now, waiting for commits. */
  private reading(): { now: number; waitForCommits: true } {
    return { now: Date.now(), waitForCommits: true };
  }

  /** A single-key commit whose only "read" is the write condition. */
  private commitOne(
    write: KvWrite,
    condition: WriteCondition,
    idempotencyKey: string,
    fingerprint: string,
    now: number,
    by: string | null,
  ): KvCommitOutcome {
    const { key } = write;
    const reads: KvRead[] =
      condition.kind === "any"
        ? []
        : [
            {
              key,
              version: condition.kind === "absent" ? null : condition.version,
            },
          ];
    return commitKeys(
      this.sql,
      {
        reads,
        writes: [write],
        idempotencyKey,
        fingerprint,
        by,
      },
      "precondition_failed",
      now,
    );
  }
}

/**
 * The fingerprint a put is recorded under, and, for a large value, the
 * one code from before the blob wrapper (writeFingerprint) recorded it
 * under, which still replays. Computed before the transaction: hashing is
 * asynchronous, and nothing has been read yet, so letting other requests
 * in here is harmless.
 */
async function putFingerprints(
  key: string,
  value: string,
  condition: WriteCondition,
  extras: PutExtras,
): Promise<PutFingerprints> {
  const fingerprint = await writeFingerprint(
    key,
    extras.blob === undefined ? value : extras.blob.digest,
    condition,
    extras.ttlMs ?? null,
    extras.blob !== undefined,
  );
  const legacy =
    extras.blob === undefined
      ? null
      : await writeFingerprint(
          key,
          extras.blob.digest,
          condition,
          extras.ttlMs ?? null,
        );
  return { fingerprint, legacy };
}

/** A short label for the transfer log line. */
function describeTransferResult(
  result: Result<TransferOutcome>,
): "replayed" | "committed" | ErrorCode {
  if (!result.ok) {
    return result.error.code;
  }
  return result.value.replayed ? "replayed" : "committed";
}

/** The leg a hold reserves, without its scheduling field, for RPC. */
function holdLeg(hold: Hold): TransferLeg {
  const { transferId, accountId, counterparty, amount, attempt } = hold;
  return { transferId, accountId, counterparty, amount, attempt };
}

/**
 * Fingerprints a single-key write (key, value or deletion, and condition),
 * so a reused idempotency key with a different write is refused.
 */
function writeFingerprint(
  key: string,
  value: string | null,
  condition: WriteCondition,
  ttlMs: number | null,
  isBlob = false,
): Promise<string> {
  // Without a time-to-live (and for inline writes) the fingerprint is what
  // it always was, so that records stored before expiring keys existed still
  // match their retries. Blob writes carry a distinct object wrapper so
  // inline text like "blob:<sha256>" cannot collide with a blob write.
  const payload = isBlob
    ? [key, { blob: value }, condition, ttlMs]
    : ttlMs === null
      ? [key, value, condition]
      : [key, value, condition, ttlMs];
  return sha256Hex(JSON.stringify(payload));
}
