/**
 * Work queues: items enqueued by some agents and claimed, worked on and
 * acknowledged by others, each delivered to one claimer at a time.
 *
 * A queue has a name (validated like a key) and lives in that key's slot,
 * so on one shard: its throughput is that shard's (some hundreds of
 * writes a second, shared with the slot's other data), and a busy queue
 * is split by the application into several names.
 *
 * An item's id is the slot's commit sequence when it was enqueued
 * (keyed.ts): unique, never reused, and in enqueue order, so the queue is
 * FIFO by id, never by clock. A claim makes up to `max` visible items
 * invisible for a visibility timeout and gives each the claim's token,
 * again a new commit sequence; the item's attempt count goes up by one.
 * Ack (delete), release (visible again, after an optional delay) and
 * extend (a longer timeout) name the token, and are refused
 * (`claim_lost`) unless the item is still claimed with it and its timeout
 * has not passed. An item whose timeout passes is visible again with the
 * same count, so a slow worker's late ack, after the item was claimed
 * again under a new token, is refused: an item is acked at most once.
 *
 * An item claimed `maxAttempts` times and not acked (its last timeout
 * passed, or it was released) is dead: never claimed again, listed by
 * `listDead`, until it is requeued (attempts from zero) or deleted. Dead
 * items are found and marked by the next claim; reads count an item whose
 * last claim lapsed at its limit as dead already.
 *
 * Rows travel with their slot like every other slot row (slot-data.ts,
 * slot-moves.ts) and are logged and backed up (changelog.ts). The clock
 * decides only visibility and delays; nothing is ordered by it.
 *
 * There must never be an `await` in this module.
 */

import { DomainError } from "../core/errors";
import type { Migration } from "../core/migrations";
import { validateKey, validateValue } from "../core/validation";
import { requireOwned } from "../slots/ownership";
import { slotOf } from "../slots/partition";
import { collectGarbage } from "./kv";
import {
  findKeyed,
  nextSeq,
  ownedByAnother,
  recordKeyed,
  type KeyedOp,
} from "./keyed";

/** Most items one queue holds, dead ones included. */
export const MAX_QUEUE_ITEMS = 10_000;
/** Most items one claim returns. */
export const MAX_CLAIM_ITEMS = 32;
/** Bounds of a claim's visibility timeout, in milliseconds. */
export const MIN_VISIBILITY_MS = 1_000;
export const MAX_VISIBILITY_MS = 12 * 60 * 60 * 1_000;
/** The visibility timeout of a claim that names none. */
export const DEFAULT_VISIBILITY_MS = 30_000;
/** The longest delay of an enqueue or a release, in milliseconds. */
export const MAX_QUEUE_DELAY_MS = 24 * 60 * 60 * 1_000;
/** Bounds and default of an item's attempts before it is dead. */
export const MAX_ATTEMPTS_LIMIT = 100;
export const DEFAULT_MAX_ATTEMPTS = 5;
/** Most dead items one page lists. */
export const MAX_DEAD_PAGE = 100;

/** The columns of `queue_items`, as shard migration 31 created them. */
export const QUEUE_ITEMS_COLUMNS: readonly string[] = [
  "queue",
  "id",
  "slot",
  "value",
  "attempts",
  "max_attempts",
  "visible_at",
  "claim_token",
  "dead",
  "enqueued_at",
];

/** Shard migration 31: the queue items table. */
export const QUEUE_ITEMS_MIGRATION_STATEMENTS: Migration["statements"] = [
  // claim_token is null unless the item is claimed (or its claim lapsed);
  // dead is 1 once the item was marked dead.
  `CREATE TABLE queue_items (
     queue TEXT NOT NULL,
     id INTEGER NOT NULL,
     slot INTEGER NOT NULL,
     value TEXT NOT NULL,
     attempts INTEGER NOT NULL,
     max_attempts INTEGER NOT NULL,
     visible_at INTEGER NOT NULL,
     claim_token INTEGER,
     dead INTEGER NOT NULL DEFAULT 0,
     enqueued_at INTEGER NOT NULL,
     PRIMARY KEY (queue, id)
   )`,
  "CREATE INDEX queue_items_by_slot ON queue_items (slot, queue, id)",
];

/**
 * Shard migration 41: who claimed an item, as `<token>:<client>`, so an
 * ack, release or extension names the client that claimed it. Nullable: a
 * row from before, or one claimed again by code from before (whose token
 * no longer matches the stored one), binds nothing, as before.
 */
export const QUEUE_CLAIMED_BY_MIGRATION_STATEMENTS: Migration["statements"] = [
  "ALTER TABLE queue_items ADD COLUMN claimed_by TEXT",
];

/**
 * Shard migration 40: a queue's live items, and its claimed ones by when
 * their claim lapses, so that a claim (CLAIMABLE_SQL, MARK_LAPSED_DEAD_SQL)
 * reads neither the dead items nor every claimed one.
 */
export const QUEUE_CLAIM_INDEX_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE INDEX IF NOT EXISTS queue_items_live
       ON queue_items (queue, id) WHERE dead = 0`,
  `CREATE INDEX IF NOT EXISTS queue_items_claimed_by_lapse
       ON queue_items (queue, visible_at)
       WHERE dead = 0 AND claim_token IS NOT NULL`,
];

/**
 * Marks dead the items whose last claim lapsed with no attempt left.
 * Parameters: queue, now.
 */
export const MARK_LAPSED_DEAD_SQL = `UPDATE queue_items SET dead = 1, claim_token = NULL
  WHERE queue = ? AND dead = 0 AND claim_token IS NOT NULL
    AND visible_at <= ? AND attempts >= max_attempts`;

/**
 * The oldest items a claim may take. Parameters: queue, now, limit.
 */
export const CLAIMABLE_SQL = `SELECT id, value, attempts, max_attempts, visible_at, claim_token,
       dead, enqueued_at
  FROM queue_items
  WHERE queue = ? AND dead = 0 AND visible_at <= ?
  ORDER BY id LIMIT ?`;

/** An item as a claim hands it out. */
export interface ClaimedItem {
  readonly id: number;
  /** The value, as the JSON text it was enqueued as. */
  readonly value: string;
  /** How many times it has been claimed, this claim included. */
  readonly attempts: number;
  readonly maxAttempts: number;
  /** Pass it to ack, release and extend. */
  readonly claimToken: number;
  /** When the claim lapses unless extended, in milliseconds. */
  readonly claimExpiresAt: number;
  readonly enqueuedAt: number;
}

/** An item that is dead. */
export interface DeadItem {
  readonly id: number;
  readonly value: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly enqueuedAt: number;
}

/** A queue's counts, now. */
export interface QueueStats {
  readonly queue: string;
  /** Visible: the next claim may take them. */
  readonly ready: number;
  /** Not visible yet: enqueued or released with a delay. */
  readonly delayed: number;
  /** Claimed, with the claim's timeout still running. */
  readonly claimed: number;
  readonly dead: number;
  /** Every item stored, dead ones included (at most MAX_QUEUE_ITEMS). */
  readonly total: number;
  /** When the oldest ready item was enqueued; null without one. */
  readonly oldestReadyEnqueuedAt: number | null;
}

type ItemRow = {
  id: number;
  value: string;
  attempts: number;
  max_attempts: number;
  visible_at: number;
  claim_token: number | null;
  dead: number;
  enqueued_at: number;
  /** `<token>:<client>` since shard migration 41; null before. */
  claimed_by?: string | null;
};

function invalid(reason: string): DomainError {
  return new DomainError("invalid_request", reason);
}

function wholeMs(value: number, min: number, max: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw invalid(`${label} must be a whole number from ${min} to ${max}`);
  }
}

function requireId(id: number, label: string): void {
  if (!Number.isSafeInteger(id) || id < 1) {
    throw invalid(`${label} must be a positive integer`);
  }
}

/** The queue's slot, after checking its name and that this shard owns it. */
function ownedQueue(sql: SqlStorage, queue: string): number {
  validateKey(queue);
  const slot = slotOf(queue);
  requireOwned(sql, slot, [queue]);
  return slot;
}

/**
 * Whether a row is dead now: marked, or claimed for the last time with
 * the claim lapsed. In SQL as DEAD_NOW (with the time bound twice).
 */
const DEAD_NOW = `(dead = 1 OR (claim_token IS NOT NULL AND visible_at <= ?
                   AND attempts >= max_attempts))`;

function readItem(sql: SqlStorage, queue: string, id: number): ItemRow | null {
  return (
    sql
      .exec<ItemRow>(
        `SELECT id, value, attempts, max_attempts, visible_at, claim_token,
                dead, enqueued_at, claimed_by
         FROM queue_items WHERE queue = ? AND id = ?`,
        queue,
        id,
      )
      .toArray()[0] ?? null
  );
}

function claimLost(): DomainError {
  return new DomainError(
    "claim_lost",
    "the item is not claimed with this token: its claim lapsed and it may have been claimed again, or it was acked or released",
  );
}

/**
 * The item, still claimed with `token`, its timeout not passed, and by
 * `by` when the claim recorded who made it (found by the security audit:
 * tokens are a slot's sequence numbers, and a suspended client may still
 * ack and release, so another client's are refused).
 * @throws DomainError `claim_lost`, or `forbidden` for another client.
 */
function claimedWith(
  sql: SqlStorage,
  queue: string,
  id: number,
  claimToken: number,
  now: number,
  by: string | null,
): ItemRow {
  requireId(id, "id");
  requireId(claimToken, "claimToken");
  const row = readItem(sql, queue, id);
  if (
    row === null ||
    row.dead === 1 ||
    row.claim_token !== claimToken ||
    row.visible_at <= now
  ) {
    throw claimLost();
  }
  if (ownedByAnother(row.claimed_by ?? null, claimToken, by)) {
    throw new DomainError(
      "forbidden",
      "another client claimed this item: only the client that claimed it may ack, release or extend it",
    );
  }
  return row;
}

/**
 * Adds an item at the queue's tail. A retry under the same idempotency
 * key answers the id it was given and adds nothing, even after the item
 * was acked: an enqueue happens at most once per key. Must run inside
 * `transactionSync`.
 * @throws DomainError `queue_full`, `invalid_request`,
 *   `idempotency_conflict`, `stale_map`, `slot_migrating`.
 */
export function enqueueItem(
  sql: SqlStorage,
  item: {
    readonly queue: string;
    /** JSON text. */
    readonly value: string;
    readonly delayMs: number;
    readonly maxAttempts: number;
  },
  op: KeyedOp,
  now: number,
): { readonly id: number; readonly replayed: boolean } {
  const slot = ownedQueue(sql, item.queue);
  validateValue(item.value);
  wholeMs(item.delayMs, 0, MAX_QUEUE_DELAY_MS, "delayMs");
  wholeMs(item.maxAttempts, 1, MAX_ATTEMPTS_LIMIT, "maxAttempts");
  const replay = findKeyed(sql, slot, op, now);
  if (replay !== null) {
    return { id: replay, replayed: true };
  }
  const size = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM queue_items WHERE queue = ?",
      item.queue,
    )
    .one().n;
  if (size >= MAX_QUEUE_ITEMS) {
    throw new DomainError(
      "queue_full",
      `the queue holds its limit of ${MAX_QUEUE_ITEMS} items; ack, delete dead items, or retry later`,
    );
  }
  const id = nextSeq(sql, slot);
  sql.exec(
    `INSERT INTO queue_items
       (queue, id, slot, value, attempts, max_attempts, visible_at,
        claim_token, dead, enqueued_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, NULL, 0, ?)`,
    item.queue,
    id,
    slot,
    item.value,
    item.maxAttempts,
    now + item.delayMs,
    now,
  );
  recordKeyed(sql, slot, op, id, now);
  collectGarbage(sql, slot, now);
  return { id, replayed: false };
}

/**
 * Claims up to `max` visible items, oldest first, for `visibilityMs`:
 * each gets this claim's token and one more attempt. Marks dead, first,
 * the items whose last claim lapsed at their limit. A retry under the same
 * idempotency key answers the items still claimed with the claim's token
 * (none once they are acked or their timeout passed), and claims nothing
 * more. Must run inside `transactionSync`.
 * @throws DomainError `invalid_request`, `idempotency_conflict`,
 *   `stale_map`, `slot_migrating`.
 */
export function claimItems(
  sql: SqlStorage,
  item: {
    readonly queue: string;
    readonly visibilityMs: number;
    readonly max: number;
  },
  op: KeyedOp,
  now: number,
  by: string | null = null,
): ClaimedItem[] {
  const slot = ownedQueue(sql, item.queue);
  wholeMs(
    item.visibilityMs,
    MIN_VISIBILITY_MS,
    MAX_VISIBILITY_MS,
    "visibilityTimeoutMs",
  );
  wholeMs(item.max, 1, MAX_CLAIM_ITEMS, "max");
  const replay = findKeyed(sql, slot, op, now);
  if (replay !== null) {
    return sql
      .exec<ItemRow>(
        `SELECT id, value, attempts, max_attempts, visible_at, claim_token,
                dead, enqueued_at
         FROM queue_items
         WHERE queue = ? AND claim_token = ? AND dead = 0 AND visible_at > ?
         ORDER BY id`,
        item.queue,
        replay,
        now,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        value: row.value,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        claimToken: replay,
        claimExpiresAt: row.visible_at,
        enqueuedAt: row.enqueued_at,
      }));
  }
  sql.exec(MARK_LAPSED_DEAD_SQL, item.queue, now);
  const rows = sql
    .exec<ItemRow>(CLAIMABLE_SQL, item.queue, now, item.max)
    .toArray();
  if (rows.length === 0) {
    return [];
  }
  const claimToken = nextSeq(sql, slot);
  const claimExpiresAt = now + item.visibilityMs;
  recordKeyed(sql, slot, op, claimToken, now);
  collectGarbage(sql, slot, now);
  return rows.map((row) => {
    sql.exec(
      `UPDATE queue_items
       SET attempts = attempts + 1, visible_at = ?, claim_token = ?,
           claimed_by = ?
       WHERE queue = ? AND id = ?`,
      claimExpiresAt,
      claimToken,
      by === null ? null : `${claimToken}:${by}`,
      item.queue,
      row.id,
    );
    return {
      id: row.id,
      value: row.value,
      attempts: row.attempts + 1,
      maxAttempts: row.max_attempts,
      claimToken,
      claimExpiresAt,
      enqueuedAt: row.enqueued_at,
    };
  });
}

/**
 * Acknowledges a claimed item: it is done, and deleted. A retry under the
 * same idempotency key answers success again. Must run inside
 * `transactionSync`.
 * @throws DomainError `claim_lost` unless the item is claimed with the
 *   token now.
 */
export function ackItem(
  sql: SqlStorage,
  item: {
    readonly queue: string;
    readonly id: number;
    readonly claimToken: number;
  },
  op: KeyedOp,
  now: number,
  by: string | null = null,
): { readonly replayed: boolean } {
  const slot = ownedQueue(sql, item.queue);
  if (findKeyed(sql, slot, op, now) !== null) {
    return { replayed: true };
  }
  claimedWith(sql, item.queue, item.id, item.claimToken, now, by);
  sql.exec(
    "DELETE FROM queue_items WHERE queue = ? AND id = ?",
    item.queue,
    item.id,
  );
  recordKeyed(sql, slot, op, item.id, now);
  collectGarbage(sql, slot, now);
  return { replayed: false };
}

/**
 * Gives a claimed item back: visible again after `delayMs`, or dead when
 * it has had its attempts. A retry under the same idempotency key answers
 * the item's state now. Must run inside `transactionSync`.
 * @throws DomainError `claim_lost` unless the item is claimed with the
 *   token now.
 */
export function releaseItem(
  sql: SqlStorage,
  item: {
    readonly queue: string;
    readonly id: number;
    readonly claimToken: number;
    readonly delayMs: number;
  },
  op: KeyedOp,
  now: number,
  by: string | null = null,
): {
  readonly dead: boolean;
  readonly visibleAt: number | null;
  readonly replayed: boolean;
} {
  const slot = ownedQueue(sql, item.queue);
  wholeMs(item.delayMs, 0, MAX_QUEUE_DELAY_MS, "delayMs");
  if (findKeyed(sql, slot, op, now) !== null) {
    // The item as it is now: claimed again, acked or dead since, maybe.
    const row = readItem(sql, item.queue, item.id);
    const dead = row !== null && isDead(row, now);
    return {
      dead,
      visibleAt: row === null || dead ? null : row.visible_at,
      replayed: true,
    };
  }
  const row = claimedWith(sql, item.queue, item.id, item.claimToken, now, by);
  const dead = row.attempts >= row.max_attempts;
  const visibleAt = now + item.delayMs;
  sql.exec(
    `UPDATE queue_items SET claim_token = NULL, dead = ?, visible_at = ?
     WHERE queue = ? AND id = ?`,
    dead ? 1 : 0,
    visibleAt,
    item.queue,
    item.id,
  );
  recordKeyed(sql, slot, op, item.id, now);
  collectGarbage(sql, slot, now);
  return { dead, visibleAt: dead ? null : visibleAt, replayed: false };
}

/**
 * Moves a claim's timeout to `visibilityMs` from now. A retry under the
 * same idempotency key answers the claim as it is, while the token still
 * holds the item. Must run inside `transactionSync`.
 * @throws DomainError `claim_lost` unless the item is claimed with the
 *   token now.
 */
export function extendClaim(
  sql: SqlStorage,
  item: {
    readonly queue: string;
    readonly id: number;
    readonly claimToken: number;
    readonly visibilityMs: number;
  },
  op: KeyedOp,
  now: number,
  by: string | null = null,
): { readonly claimExpiresAt: number; readonly replayed: boolean } {
  const slot = ownedQueue(sql, item.queue);
  wholeMs(
    item.visibilityMs,
    MIN_VISIBILITY_MS,
    MAX_VISIBILITY_MS,
    "visibilityTimeoutMs",
  );
  const replay = findKeyed(sql, slot, op, now);
  const row = claimedWith(sql, item.queue, item.id, item.claimToken, now, by);
  if (replay !== null) {
    return { claimExpiresAt: row.visible_at, replayed: true };
  }
  const claimExpiresAt = now + item.visibilityMs;
  sql.exec(
    "UPDATE queue_items SET visible_at = ? WHERE queue = ? AND id = ?",
    claimExpiresAt,
    item.queue,
    item.id,
  );
  recordKeyed(sql, slot, op, item.id, now);
  collectGarbage(sql, slot, now);
  return { claimExpiresAt, replayed: false };
}

/** The queue's counts now. */
export function queueStats(
  sql: SqlStorage,
  queue: string,
  now: number,
): QueueStats {
  ownedQueue(sql, queue);
  const row = sql
    .exec<{
      total: number;
      dead: number | null;
      claimed: number | null;
      delayed: number | null;
    }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN ${DEAD_NOW} THEN 1 ELSE 0 END) AS dead,
              SUM(CASE WHEN dead = 0 AND claim_token IS NOT NULL
                        AND visible_at > ? THEN 1 ELSE 0 END) AS claimed,
              SUM(CASE WHEN dead = 0 AND claim_token IS NULL
                        AND visible_at > ? THEN 1 ELSE 0 END) AS delayed
       FROM queue_items WHERE queue = ?`,
      now,
      now,
      now,
      queue,
    )
    .one();
  const oldest = sql
    .exec<{ enqueued_at: number }>(
      `SELECT enqueued_at FROM queue_items
       WHERE queue = ? AND dead = 0 AND visible_at <= ?
         AND (claim_token IS NULL OR attempts < max_attempts)
       ORDER BY id LIMIT 1`,
      queue,
      now,
    )
    .toArray()[0];
  const dead = row.dead ?? 0;
  const claimed = row.claimed ?? 0;
  const delayed = row.delayed ?? 0;
  return {
    queue,
    ready: row.total - dead - claimed - delayed,
    delayed,
    claimed,
    dead,
    total: row.total,
    oldestReadyEnqueuedAt: oldest?.enqueued_at ?? null,
  };
}

/** One page of the queue's dead items, by id after `after`. */
export function listDead(
  sql: SqlStorage,
  item: {
    readonly queue: string;
    readonly after: number;
    readonly limit: number;
  },
  now: number,
): { readonly items: DeadItem[]; readonly next: number | null } {
  ownedQueue(sql, item.queue);
  wholeMs(item.limit, 1, MAX_DEAD_PAGE, "limit");
  if (!Number.isSafeInteger(item.after) || item.after < 0) {
    throw invalid("after must be a non-negative integer");
  }
  const rows = sql
    .exec<ItemRow>(
      `SELECT id, value, attempts, max_attempts, visible_at, claim_token,
              dead, enqueued_at
       FROM queue_items
       WHERE queue = ? AND id > ? AND ${DEAD_NOW}
       ORDER BY id LIMIT ?`,
      item.queue,
      item.after,
      now,
      item.limit + 1,
    )
    .toArray();
  const items = rows.slice(0, item.limit).map((row) => ({
    id: row.id,
    value: row.value,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    enqueuedAt: row.enqueued_at,
  }));
  return {
    items,
    next: rows.length > item.limit ? (items.at(-1)?.id ?? null) : null,
  };
}

/**
 * Makes a dead item visible again, with no attempts. Idempotent: an item
 * that is not dead (requeued already, say) is left as it is.
 * @returns whether the item was requeued.
 * @throws DomainError `not_found` when the queue has no such item.
 */
export function requeueDead(
  sql: SqlStorage,
  item: { readonly queue: string; readonly id: number },
  now: number,
): { readonly requeued: boolean } {
  ownedQueue(sql, item.queue);
  requireId(item.id, "id");
  const row = readItem(sql, item.queue, item.id);
  if (row === null) {
    throw new DomainError("not_found", "the queue has no item with that id");
  }
  if (!isDead(row, now)) {
    return { requeued: false };
  }
  sql.exec(
    `UPDATE queue_items
     SET dead = 0, attempts = 0, claim_token = NULL, visible_at = ?
     WHERE queue = ? AND id = ?`,
    now,
    item.queue,
    item.id,
  );
  return { requeued: true };
}

/**
 * Deletes a dead item. Idempotent: a missing item, or one that is not
 * dead (which is left alone), answers false.
 */
export function deleteDead(
  sql: SqlStorage,
  item: { readonly queue: string; readonly id: number },
  now: number,
): { readonly deleted: boolean } {
  ownedQueue(sql, item.queue);
  requireId(item.id, "id");
  const row = readItem(sql, item.queue, item.id);
  if (row === null || !isDead(row, now)) {
    return { deleted: false };
  }
  sql.exec(
    "DELETE FROM queue_items WHERE queue = ? AND id = ?",
    item.queue,
    item.id,
  );
  return { deleted: true };
}

function isDead(row: ItemRow, now: number): boolean {
  return (
    row.dead === 1 ||
    (row.claim_token !== null &&
      row.visible_at <= now &&
      row.attempts >= row.max_attempts)
  );
}
