/**
 * The participant side of multi-slot key-value transactions: what one shard
 * does for the part of a transaction that falls in one of its slots.
 *
 * A transaction whose keys span slots cannot be one SQLite transaction. A
 * Coordinator (coordinator.ts) splits it by slot, asks each slot's shard to
 * PREPARE its part, decides, and tells each to COMMIT or ABORT, exactly as
 * it does for the two legs of a transfer (holds.ts).
 *
 *   prepare  check the part's reads are still at the versions the client
 *            saw, then LOCK every key it read or writes, storing the writes
 *            with the locks. Answering "prepared" is a promise: until the
 *            decision, no one else may write a key this part read, nor read
 *            for a commit or write a key it writes (kv.ts assertUnlocked),
 *            so the reads stay valid and the writes can always be applied.
 *   commit   apply the writes at the slot's next commit sequence, record
 *            the transaction id as an idempotency record, drop the locks.
 *   abort    drop the locks.
 *
 * Validating under locks that are held until the decision makes the whole
 * transaction serializable with every other commit. Two transactions that
 * overlap conflict at prepare and one of them is refused
 * (`transaction_conflict`); a single-key write to a locked key waits.
 *
 * Every message is idempotent, and every row carries the transaction's
 * attempt, as with holds. Parts and locks are data (logged and backed up),
 * so a restored shard knows what it had prepared. A slot does not freeze
 * for a move, and is not fenced for a promotion, while it has a prepared
 * part: parts never travel between shards.
 *
 * Every function is synchronous and runs inside `transactionSync`.
 */

import { DomainError } from "../core/errors";
import type { AbortBy } from "../ledger/holds";
import {
  assertUnlocked,
  CLIENT_KEY_RETENTION_MS,
  collectGarbage,
  dropExpiredRecord,
  readSlotMeta,
  validateReads,
  writeSlotMeta,
  writeVersion,
  type KvRead,
  type KvWrite,
} from "./kv";
import type { Migration } from "../core/migrations";
import { slotOf } from "../slots/partition";
import { requireOwned, requireOwnedSlot } from "../slots/ownership";

/** The part of a multi-slot transaction that falls in one slot. */
/** How the reason of a part refused for another transaction's lock starts. */
const CONTENDED = "contended: ";

/**
 * Whether a commit was refused only because another transaction held one
 * of its keys while committing (prepareKvPart), not because a version it
 * read has changed: nothing was applied, and the same commit may pass a
 * moment later. A client is answered `transaction_conflict` either way,
 * and reads again; a change set or a saga step, which cannot, tries again.
 */
export function isContention(failure: {
  readonly code: string;
  readonly reason: string;
}): boolean {
  return (
    failure.code === "transaction_conflict" &&
    failure.reason.startsWith(CONTENDED)
  );
}

export interface KvPart {
  /** The transaction's id: the client's Idempotency-Key. */
  readonly txnId: string;
  /** Which attempt of the transaction (see coordinator.ts). */
  readonly attempt: number;
  readonly slot: number;
  readonly reads: readonly KvRead[];
  readonly writes: readonly KvWrite[];
  /** A digest of the whole transaction, to detect a reused id. */
  readonly fingerprint: string;
  /**
   * Every slot of the transaction, this one included. Recorded with the
   * commit, so that a cluster restore can tell a part that is missing from
   * a copy (see cluster-restore.ts). Absent from older coordinators.
   */
  readonly peers?: readonly number[];
  /**
   * The client that sent the transaction (attribution, THREAT-MODEL.md
   * I28), recorded with the part and then with every version it writes.
   * Absent from older coordinators: null.
   */
  readonly by?: string | null;
}

/**
 * A multi-slot commit's reads and writes, split by the slot of each key:
 * one part per slot, in slot order (the order the parts are prepared in).
 * Pure: the Worker (routes/transactions.ts) and the coordinator's engines
 * (change sets, sagas) split a commit the same way.
 */
export function splitBySlot(
  reads: readonly KvRead[],
  writes: readonly KvWrite[],
): { slot: number; reads: KvRead[]; writes: KvWrite[] }[] {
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
  for (const read of reads) {
    partOf(read.key).reads.push(read);
  }
  for (const write of writes) {
    partOf(write.key).writes.push(write);
  }
  return [...parts]
    .sort(([a], [b]) => a - b)
    .map(([slot, part]) => ({ slot, ...part }));
}

/** Identifies one prepared part. */
export interface KvPartRef {
  readonly txnId: string;
  readonly attempt: number;
  readonly slot: number;
  /**
   * The transaction's fingerprint. When given, a commit also applies a
   * part an earlier attempt of the same transaction prepared (see
   * commitKvPart), and the coordinator can tell such a part from one of a
   * different transaction under the same id (KvTxnEngine.resolve). Absent
   * from older callers.
   */
  readonly fingerprint?: string;
}

/** A prepared part as stored: what an in-doubt check needs. */
export interface PreparedPart extends KvPartRef {
  readonly checkAt: number;
}

/** How a prepare ended. "applied": committed already (a retry). */
export type KvPrepareOutcome = "prepared" | "applied";

/** Schema of prepared parts and their locks. Both are logged tables. */
export const KV_TXN_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE kv_parts (
     txn_id TEXT NOT NULL,
     slot INTEGER NOT NULL,
     attempt INTEGER NOT NULL,
     fingerprint TEXT NOT NULL,
     check_at INTEGER NOT NULL,
     PRIMARY KEY (txn_id, slot)
   ) WITHOUT ROWID`,
  "CREATE INDEX kv_parts_by_check ON kv_parts (check_at)",
  "CREATE INDEX kv_parts_by_slot ON kv_parts (slot)",
  // mode 'write' also covers a key that was read: its version was checked
  // at prepare. `value` is the value to write (NULL deletes); always NULL
  // for 'read'.
  `CREATE TABLE kv_locks (
     key TEXT NOT NULL,
     txn_id TEXT NOT NULL,
     slot INTEGER NOT NULL,
     mode TEXT NOT NULL CHECK (mode IN ('read', 'write')),
     value TEXT,
     PRIMARY KEY (key, txn_id)
   ) WITHOUT ROWID`,
  "CREATE INDEX kv_locks_by_txn ON kv_locks (txn_id, slot)",
  "CREATE INDEX kv_locks_by_slot ON kv_locks (slot)",
];

/**
 * Adds the attempt a part was prepared for before a newer attempt of the
 * same transaction adopted it (see prepareKvPart). NULL: not adopted.
 * Equal to `attempt` for a part a promotion restored or an abort gave
 * back: an abort message leaves such a part to the in-doubt check (see
 * abortKvPart).
 */
export const KV_PART_ADOPTED_MIGRATION_STATEMENTS: Migration["statements"] = [
  "ALTER TABLE kv_parts ADD COLUMN adopted_from INTEGER",
];

type PartRow = {
  txn_id: string;
  slot: number;
  attempt: number;
  check_at: number;
  fingerprint?: string;
};

function toPart(row: PartRow): PreparedPart {
  return {
    txnId: row.txn_id,
    slot: row.slot,
    attempt: row.attempt,
    checkAt: row.check_at,
    ...(row.fingerprint === undefined ? {} : { fingerprint: row.fingerprint }),
  };
}

function findPart(
  sql: SqlStorage,
  txnId: string,
  slot: number,
):
  | (PreparedPart & {
      fingerprint: string;
      peers: string | null;
      adoptedFrom: number | null;
      writtenBy: string | null;
    })
  | null {
  const row = sql
    .exec<
      PartRow & {
        fingerprint: string;
        peers: string | null;
        adopted_from: number | null;
        written_by: string | null;
      }
    >(
      `SELECT txn_id, slot, attempt, check_at, fingerprint, peers, adopted_from,
              written_by
       FROM kv_parts WHERE txn_id = ? AND slot = ?`,
      txnId,
      slot,
    )
    .toArray()[0];
  return row === undefined
    ? null
    : {
        ...toPart(row),
        fingerprint: row.fingerprint,
        peers: row.peers,
        adoptedFrom: row.adopted_from,
        writtenBy: row.written_by,
      };
}

/**
 * The idempotency record of a committed part, if any. A record past its
 * expiry counts as absent whether or not garbage collection has reached
 * it yet, and is deleted here, so that every part of a transaction tells
 * a retry the same thing however busy its slot is (see kv.ts
 * dropExpiredRecord).
 */
function findCommitted(
  sql: SqlStorage,
  txnId: string,
  slot: number,
  now: number,
): { seq: number; fingerprint: string } | null {
  dropExpiredRecord(sql, slot, txnId, now);
  return (
    sql
      .exec<{ seq: number; fingerprint: string }>(
        `SELECT seq, fingerprint FROM kv_commits
         WHERE slot = ? AND idempotency_key = ?`,
        slot,
        txnId,
      )
      .toArray()[0] ?? null
  );
}

function dropPart(sql: SqlStorage, txnId: string, slot: number): void {
  sql.exec("DELETE FROM kv_locks WHERE txn_id = ? AND slot = ?", txnId, slot);
  sql.exec("DELETE FROM kv_parts WHERE txn_id = ? AND slot = ?", txnId, slot);
}

/**
 * How long after an attempt began its prepare is still taken, in
 * milliseconds: as long as a commit record lives (CLIENT_KEY_RETENTION_MS).
 * An attempt's number is the time it began, or a little later
 * (coordinator.ts nextAttempt), and an attempt prepares for minutes at
 * most before it is decided or given up. A prepare arriving later is a
 * stale message of an attempt decided long ago: if that attempt committed
 * here and its commit record has expired since, preparing it again would
 * make a fresh part that the in-doubt check, told the attempt committed
 * (the coordinator remembers that for a month, kv_committed), would apply
 * a second time over later writes.
 */
export const PREPARE_HORIZON_MS = CLIENT_KEY_RETENTION_MS;

/**
 * Phase one: validate and lock. Idempotent.
 * @throws DomainError `invalid_request` (keys outside the part's slot),
 *   `stale_map` / `slot_migrating` (not this shard's slot),
 *   `idempotency_conflict`, `transaction_conflict` (a read is outdated, a
 *   key is locked by another transaction, the attempt began more than
 *   PREPARE_HORIZON_MS ago, or the slot holds a restored or given-back part
 *   of an earlier attempt with another fingerprint).
 */
export function prepareKvPart(
  sql: SqlStorage,
  part: KvPart,
  checkAt: number,
  now: number,
): KvPrepareOutcome {
  const keys = [
    ...part.reads.map((read) => read.key),
    ...part.writes.map((write) => write.key),
  ];
  if (keys.some((key) => slotOf(key) !== part.slot)) {
    throw new DomainError(
      "invalid_request",
      `a key of this part is not in slot ${part.slot}`,
    );
  }
  requireOwned(sql, part.slot, keys);
  const committed = findCommitted(sql, part.txnId, part.slot, now);
  if (committed !== null) {
    if (committed.fingerprint !== part.fingerprint) {
      throw new DomainError(
        "idempotency_conflict",
        `idempotency key ${part.txnId} was already used for a different transaction`,
      );
    }
    return "applied";
  }
  // semguard: -clock-orders-nothing -- an expiry: the attempt number is when the attempt began, and a prepare is taken only for a day after that (PREPARE_HORIZON_MS)
  if (part.attempt + PREPARE_HORIZON_MS <= now) {
    throw new DomainError(
      "transaction_conflict",
      `attempt ${part.attempt} of transaction ${part.txnId} is too old to prepare`,
    );
  }
  const existing = findPart(sql, part.txnId, part.slot);
  if (existing !== null) {
    if (existing.attempt === part.attempt) {
      return "prepared";
    }
    if (existing.attempt > part.attempt) {
      throw new DomainError(
        "transaction_conflict",
        `attempt ${part.attempt} of transaction ${part.txnId} is superseded`,
      );
    }
    if (existing.fingerprint === part.fingerprint) {
      // An earlier attempt of the same transaction: the same writes, its
      // reads kept valid by its locks ever since. Re-validate reads against
      // `now` (a read key with a TTL may have expired since the earlier
      // attempt prepared), refresh `check_at`, and adopt remembering the
      // attempt it was prepared for: that attempt may have committed (its
      // record purged since, on a promoted copy restored to before the
      // commit), so an abort of this attempt gives it back (abortKvPart).
      validateReads(
        sql,
        part.reads,
        readSlotMeta(sql, part.slot).seq,
        "transaction_conflict",
        now,
      );
      sql.exec(
        `UPDATE kv_parts SET attempt = ?, check_at = ?,
                             adopted_from = COALESCE(adopted_from, ?)
         WHERE txn_id = ? AND slot = ?`,
        part.attempt,
        checkAt,
        existing.attempt,
        part.txnId,
        part.slot,
      );
      // The same writes (the fingerprint covers each key, value and
      // time-to-live), but an expiry is absolute: the earlier attempt's
      // was counted from its own request, this one's from now. Without
      // this, the adopted part would apply the earlier, sooner expiry
      // while the transaction's other parts apply this attempt's. (Given
      // back by an abort, the part keeps this one's: a little later than
      // its own attempt asked.)
      for (const write of part.writes) {
        sql.exec(
          `UPDATE kv_locks SET value = ?, expires_at = ?
           WHERE key = ? AND txn_id = ? AND slot = ? AND mode = 'write'`,
          write.value,
          write.expiresAt ?? null,
          write.key,
          part.txnId,
          part.slot,
        );
      }
      return "prepared";
    }
    if (existing.adoptedFrom !== null) {
      // Restored by a promotion, or given back by an abort (abortKvPart):
      // the slot may be behind, and the part's attempt, of another
      // transaction under the same id, may have committed in the other
      // slots (its record purged since, kv_committed). Dropping it here
      // would leave that transaction applied there only. Left to the
      // in-doubt check, which asks the coordinator about it; refused
      // until then, as a transfer's leg refuses an older hold with other
      // parameters (holds.ts prepareLeg).
      throw new DomainError(
        "transaction_conflict",
        `slot ${part.slot} holds an undecided part of an earlier transaction under id ${part.txnId}`,
      );
    }
    // Left by an earlier attempt of another transaction under the same
    // id, which was aborted: not this one's.
    dropPart(sql, part.txnId, part.slot);
  }
  try {
    assertUnlocked(
      sql,
      part.reads.map((read) => read.key),
      part.writes.map((write) => write.key),
      part.txnId,
    );
  } catch (error) {
    if (error instanceof DomainError && error.code === "key_locked") {
      // Two transactions overlap: refuse this one rather than wait, so
      // that two coordinators can never wait on each other. Marked, so
      // that the coordinator's own engines can tell it from a version
      // that changed (isContention).
      throw new DomainError(
        "transaction_conflict",
        `${CONTENDED}${error.message}`,
      );
    }
    throw error;
  }
  validateReads(
    sql,
    part.reads,
    readSlotMeta(sql, part.slot).seq,
    "transaction_conflict",
    now,
  );
  sql.exec(
    `INSERT INTO kv_parts
       (txn_id, slot, attempt, fingerprint, check_at, peers, written_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    part.txnId,
    part.slot,
    part.attempt,
    part.fingerprint,
    checkAt,
    part.peers === undefined ? null : JSON.stringify(part.peers),
    part.by ?? null,
  );
  const written = new Set(part.writes.map((write) => write.key));
  for (const write of part.writes) {
    sql.exec(
      `INSERT INTO kv_locks (key, txn_id, slot, mode, value, expires_at)
       VALUES (?, ?, ?, 'write', ?, ?)`,
      write.key,
      part.txnId,
      part.slot,
      write.value,
      write.expiresAt ?? null,
    );
  }
  for (const read of part.reads) {
    if (!written.has(read.key)) {
      sql.exec(
        `INSERT OR IGNORE INTO kv_locks (key, txn_id, slot, mode, value)
         VALUES (?, ?, ?, 'read', NULL)`,
        read.key,
        part.txnId,
        part.slot,
      );
    }
  }
  return "prepared";
}

/**
 * Phase two, commit: apply the part's writes as one commit of the slot.
 * Idempotent: a part already committed answers with its commit sequence.
 * @returns the slot sequence of the commit (the version of each key).
 * @throws DomainError `transaction_not_prepared` when this part (of this
 *   attempt, or of an earlier one with `ref.fingerprint`) is neither
 *   prepared nor committed: its commit record expired, or a restored copy
 *   put into service lost it (see coordinator/kv-commits.ts finish).
 * @throws DomainError `stale_map` / `slot_migrating` when this shard does
 *   not own the slot, checked before anything else.
 */
export function commitKvPart(
  sql: SqlStorage,
  ref: KvPartRef,
  now: number,
): number {
  // Ownership first: a shard that no longer owns the slot (a commit routed
  // with an outdated map) must answer `stale_map` so the coordinator
  // reroutes, never `transaction_not_prepared`, which it would record as a
  // part already committed and forgotten.
  requireOwnedSlot(sql, ref.slot);
  const committed = findCommitted(sql, ref.txnId, ref.slot, now);
  const part = findPart(sql, ref.txnId, ref.slot);
  if (committed !== null) {
    // Reject if the caller's fingerprint or a lingering prepared part
    // disagrees with the committed record. If a prepared part with the same
    // fingerprint is still present, drop it so its locks do not leak.
    if (
      (ref.fingerprint !== undefined &&
        committed.fingerprint !== ref.fingerprint) ||
      (part !== null && committed.fingerprint !== part.fingerprint)
    ) {
      throw new DomainError(
        "idempotency_conflict",
        `idempotency key ${ref.txnId} was already used for a different commit`,
      );
    }
    if (part !== null) {
      dropPart(sql, ref.txnId, ref.slot);
    }
    return committed.seq;
  }
  // The part of this attempt, or of an earlier attempt of the same
  // transaction (same fingerprint): a promoted copy restored to before this
  // attempt's prepare reached it holds that one, with the same writes, its
  // reads kept valid by its locks ever since. Committing it applies what
  // this attempt's part would have.
  const earlierOfSame =
    part !== null &&
    ref.fingerprint !== undefined &&
    part.attempt < ref.attempt &&
    part.fingerprint === ref.fingerprint;
  if (part === null || (part.attempt !== ref.attempt && !earlierOfSame)) {
    throw new DomainError(
      "transaction_not_prepared",
      `transaction ${ref.txnId} has no prepared part in slot ${ref.slot}`,
    );
  }
  const writes = sql
    .exec<{ key: string; value: string | null; expires_at: number | null }>(
      `SELECT key, value, expires_at FROM kv_locks
       WHERE txn_id = ? AND slot = ? AND mode = 'write'`,
      ref.txnId,
      ref.slot,
    )
    .toArray()
    .map((row) => ({
      key: row.key,
      value: row.value,
      expiresAt: row.expires_at,
    }));
  const meta = readSlotMeta(sql, ref.slot);
  // A part that only read writes nothing and takes no new sequence: its
  // record names the sequence its reads were valid at.
  const seq = writes.length === 0 ? meta.seq : meta.seq + 1;
  if (seq !== meta.seq) {
    writeSlotMeta(sql, ref.slot, { ...meta, seq });
  }
  for (const write of writes) {
    writeVersion(sql, ref.slot, write, seq, now, part.writtenBy);
  }
  sql.exec(
    `INSERT INTO kv_commits
       (slot, idempotency_key, fingerprint, seq, expires_at, existed, peers)
     VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    ref.slot,
    ref.txnId,
    part.fingerprint,
    seq,
    now + CLIENT_KEY_RETENTION_MS,
    part.peers,
  );
  dropPart(sql, ref.txnId, ref.slot);
  collectGarbage(sql, ref.slot, now);
  return seq;
}

/**
 * Phase two, abort: drop the part's locks, if it is this attempt's.
 * Idempotent; a no-op when there is no such part.
 *
 * A part this attempt adopted from an earlier one goes back to that
 * attempt instead, due for an in-doubt check now (as a transfer's adopted
 * hold does, holds.ts abortLeg), still marked as given back.
 *
 * A part whose `adopted_from` is its own attempt is one a promotion
 * restored (Shard.promoteCopy marks them) or one given back as above. The
 * slot holding it may be behind what happened since: on the shard as it
 * was, a later attempt of the transaction may have committed there
 * (adopting this part, or preparing afresh after it was dropped). A late
 * abort message of the part's own attempt (one that was given up) says
 * nothing about that, so it does not drop the part: it only makes it due
 * for an in-doubt check now, which asks the coordinator about the
 * transaction as it is (Shard.resolvePart); that check's own abort drops
 * it. Meanwhile a commit of the later attempt applies it (commitKvPart).
 *
 * `by` null drops the part all the same, for a decision made from the
 * whole restored cluster.
 * @throws DomainError `stale_map` / `slot_migrating` when this shard does
 *   not own the slot.
 */
export function abortKvPart(
  sql: SqlStorage,
  ref: KvPartRef,
  by: AbortBy | null,
): void {
  // As in commitKvPart: an abort that reached a former owner is rerouted.
  requireOwnedSlot(sql, ref.slot);
  const part = findPart(sql, ref.txnId, ref.slot);
  if (part === null || part.attempt !== ref.attempt) {
    return;
  }
  if (by !== null && part.adoptedFrom !== null) {
    if (part.adoptedFrom < part.attempt) {
      // Back to the attempt it was prepared for, still marked as given back.
      sql.exec(
        `UPDATE kv_parts SET attempt = adopted_from, check_at = ?
         WHERE txn_id = ? AND slot = ?`,
        by.now,
        ref.txnId,
        ref.slot,
      );
      return;
    }
    if (part.adoptedFrom === part.attempt && by.by === "message") {
      sql.exec(
        `UPDATE kv_parts SET check_at = MIN(check_at, ?)
         WHERE txn_id = ? AND slot = ?`,
        by.now,
        ref.txnId,
        ref.slot,
      );
      return;
    }
  }
  dropPart(sql, ref.txnId, ref.slot);
}

/**
 * Marks every part not adopted as restored (`adopted_from` its own
 * attempt), for a restored copy taking over (Shard.promoteCopy): see
 * abortKvPart. An adopted part keeps the attempt it was prepared for.
 */
export function markRestoredKvParts(sql: SqlStorage): void {
  sql.exec(
    "UPDATE kv_parts SET adopted_from = attempt WHERE adopted_from IS NULL",
  );
}

/** Every prepared part, oldest check first. For restored copies. */
export function listParts(sql: SqlStorage): PreparedPart[] {
  return sql
    .exec<PartRow>(
      "SELECT txn_id, slot, attempt, check_at, fingerprint FROM kv_parts ORDER BY check_at",
    )
    .toArray()
    .map(toPart);
}

/** Up to `limit` parts in owned slots whose check time has passed. */
export function dueParts(
  sql: SqlStorage,
  now: number,
  limit: number,
): PreparedPart[] {
  return sql
    .exec<PartRow>(
      `SELECT txn_id, slot, attempt, check_at, fingerprint FROM kv_parts
       WHERE check_at <= ?
         AND slot IN (SELECT slot FROM slots WHERE state = 'owned')
       ORDER BY check_at LIMIT ?`,
      now,
      limit,
    )
    .toArray()
    .map(toPart);
}

/** Pushes back a part's next in-doubt check. */
export function deferPart(
  sql: SqlStorage,
  ref: KvPartRef,
  checkAt: number,
): void {
  sql.exec(
    "UPDATE kv_parts SET check_at = ? WHERE txn_id = ? AND slot = ? AND attempt = ?",
    checkAt,
    ref.txnId,
    ref.slot,
    ref.attempt,
  );
}

/** The earliest check time of any part in an owned slot, or null. */
export function nextPartCheck(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ at: number | null }>(
        `SELECT MIN(check_at) AS at FROM kv_parts
         WHERE slot IN (SELECT slot FROM slots WHERE state = 'owned')`,
      )
      .toArray()[0]?.at ?? null
  );
}

/**
 * Refuses to freeze or fence a slot that has prepared parts: they would be
 * stranded on a shard that no longer owns the slot.
 * @throws DomainError `slot_state_conflict`.
 */
export function requireNoParts(sql: SqlStorage, slot: number): void {
  const row = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM kv_parts WHERE slot = ?",
      slot,
    )
    .toArray()[0];
  if ((row?.n ?? 0) > 0) {
    throw new DomainError(
      "slot_state_conflict",
      `slot ${slot} has a multi-slot transaction being decided; retrying shortly`,
    );
  }
}
