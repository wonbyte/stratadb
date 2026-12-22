/**
 * What leases and queues (leases.ts, queues.ts) share with the key-value
 * store: the slot's commit sequence, from which their fencing tokens,
 * claim tokens and item ids are taken, and the idempotency records
 * (`kv_commits`) that make their writes safe to retry.
 *
 * Why the commit sequence. A fencing token must never be issued twice
 * for one lease name, whatever happens to the shard: expiry, a slot move,
 * a restore, a promotion. The slot's commit sequence (`kv_slots.seq`)
 * already has exactly that property for versions (THREAT-MODEL.md, I17,
 * I20): it only grows, it moves with the slot (the frozen pass of a move
 * sends it last), a restore gives it back exactly, and a promotion makes
 * the copy's sequence jump past everything the fenced source ever issued.
 * A lease name, like a queue name, lives in one slot, so a number taken
 * from its slot's sequence is new for that name, and larger than every
 * number taken for it before. No second counter has to be made to move,
 * back up and jump in step.
 *
 * Why `kv_commits`. Its rows are kept per slot, travel with the slot,
 * are backed up and expire on the key-value store's retention, which is
 * what an idempotency record of a lease or queue write needs too. A
 * record holds a fingerprint of the operation (so a key reused for
 * another operation, or for a key-value write, is `idempotency_conflict`)
 * and one number: the sequence the operation took or acted on.
 *
 * There must never be an `await` in this module.
 */

import { DomainError } from "../core/errors";
import {
  AUTO_KEY_PREFIX,
  AUTO_KEY_RETENTION_MS,
  CLIENT_KEY_RETENTION_MS,
  dropExpiredRecord,
  readSlotMeta,
  writeSlotMeta,
} from "./kv";

/** The idempotency key of a lease or queue write and its fingerprint. */
export interface KeyedOp {
  readonly idempotencyKey: string;
  /** A digest of the operation and its arguments (the shard makes it). */
  readonly fingerprint: string;
}

/**
 * Takes the slot's next commit sequence: a number never issued in the
 * slot before, larger than every one that was. Must run in the
 * transaction that uses it.
 */
export function nextSeq(sql: SqlStorage, slot: number): number {
  const meta = readSlotMeta(sql, slot);
  const seq = meta.seq + 1;
  writeSlotMeta(sql, slot, { ...meta, seq });
  return seq;
}

/**
 * The number an earlier operation with the same idempotency key stored,
 * or null when there was none (or its record expired).
 * @throws DomainError `idempotency_conflict` when the key was used for
 *   another operation.
 */
export function findKeyed(
  sql: SqlStorage,
  slot: number,
  op: KeyedOp,
  now: number,
): number | null {
  dropExpiredRecord(sql, slot, op.idempotencyKey, now);
  // A multi-slot transaction prepared in this slot records its commit
  // under its key (as commitKeys refuses, kv.ts): an operation recorded
  // under it first would make the part's commit a conflict, and leave the
  // transaction applied in its other slots only.
  if (
    sql
      .exec(
        "SELECT 1 FROM kv_parts WHERE txn_id = ? AND slot = ? LIMIT 1",
        op.idempotencyKey,
        slot,
      )
      .toArray().length > 0
  ) {
    throw new DomainError(
      "idempotency_conflict",
      "that idempotency key is in use by a transaction",
    );
  }
  const row = sql
    .exec<{ fingerprint: string; seq: number }>(
      "SELECT fingerprint, seq FROM kv_commits WHERE slot = ? AND idempotency_key = ?",
      slot,
      op.idempotencyKey,
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  if (row.fingerprint !== op.fingerprint) {
    throw new DomainError(
      "idempotency_conflict",
      "that idempotency key was already used for a different request",
    );
  }
  return row.seq;
}

/** Stores the idempotency record of an operation that just took effect. */
export function recordKeyed(
  sql: SqlStorage,
  slot: number,
  op: KeyedOp,
  seq: number,
  now: number,
): void {
  const retention = op.idempotencyKey.startsWith(AUTO_KEY_PREFIX)
    ? AUTO_KEY_RETENTION_MS
    : CLIENT_KEY_RETENTION_MS;
  sql.exec(
    `INSERT INTO kv_commits (slot, idempotency_key, fingerprint, seq, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
    slot,
    op.idempotencyKey,
    op.fingerprint,
    seq,
    now + retention,
  );
}

/**
 * Whether a key-value write under `idempotencyKey` would be a replay: an
 * unexpired record of it is in the slot. A fenced write checks its fence
 * only when it is not one, so that a retry of a fenced write that was
 * applied replays its answer even after the lease ended.
 */
export function isRecorded(
  sql: SqlStorage,
  slot: number,
  idempotencyKey: string,
  now: number,
): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM kv_commits
         WHERE slot = ? AND idempotency_key = ? AND expires_at >= ?`,
        slot,
        idempotencyKey,
        now,
      )
      .toArray().length > 0
  );
}

/**
 * Whether `stored` (an `acquired_by` or `claimed_by` column) names another
 * client than `by` for the grant of `token`: a stored owner of another
 * token is one older code left, and binds nothing.
 */
export function ownedByAnother(
  stored: string | null,
  token: number,
  by: string | null,
): boolean {
  if (by === null || stored === null) {
    return false;
  }
  const prefix = `${token}:`;
  return stored.startsWith(prefix) && stored !== `${prefix}${by}`;
}
