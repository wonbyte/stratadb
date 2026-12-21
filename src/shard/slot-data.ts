/**
 * Copying a slot's data between shards: paged export from the source, paged
 * import into the target, and the final purge on the source.
 *
 * A slot can hold more data than fits in one RPC message, so it is copied
 * in pages. The Directory drives the loop and persists the cursor after
 * every page, so a crash resumes where it stopped. Import is an upsert:
 * receiving the same page twice leaves the same rows, which is what makes
 * the resume (and any retry) safe.
 *
 * A move copies in two passes (see slot-moves.ts):
 *  - the live pass reads every row while the source still serves the slot,
 *    with change tracking on, so its pages are NOT a consistent snapshot;
 *  - the frozen pass (phase `delta`) runs after the slot is frozen and
 *    sends the current image of every row that changed since tracking
 *    began, or a delete for one that is gone, plus the slot's sequence
 *    state.
 * Every row the live pass may have read in a stale version is in the change
 * set, so after both passes the target holds exactly the frozen source.
 *
 * Moves planned before the two passes existed copy everything frozen, in
 * one pass; those pages are a consistent snapshot on their own.
 */

import {
  dropBranchesInRange,
  dropBranchesOfSlot,
  exportBranches,
  hasBranches,
  importBranches,
  type BranchRecord,
} from "../kv/branches";
import {
  prefixUpperBound,
  readSlotMeta,
  writeSlotMeta,
  type KvSlotMeta,
} from "../kv/kv";
import type { AccountKind } from "../ledger/ledger";
import {
  clearRestrictions,
  slotRestrictions,
  writeRestriction,
  type SlotRestriction,
} from "../slots/ownership";
import { applyDelta, readDelta, type RowChange } from "./slot-moves";

/**
 * The keys a carve copies (placement-carve.ts): those from `from` up to
 * `to` (exclusive; null: no end), a placement's prefix. Of the slot's
 * other rows, a carve copies the idempotency records (all of them: they
 * do not say which keys they wrote, and a retry of a placed key's commit
 * must still be a replay on the placement's shard) and nothing of the
 * ledger, which placements do not cover.
 */
export interface KeyRange {
  readonly from: string;
  readonly to: string | null;
}

/** The range of the keys under `prefix`. */
export function rangeOf(prefix: string): KeyRange {
  return { from: prefix, to: prefixUpperBound(prefix) };
}

/** The whole slot: every key. */
const WHOLE: KeyRange = { from: "", to: null };

/** One version of a key in transit (see kv.ts). A null value is a tombstone. */
export interface KvRecord {
  readonly key: string;
  readonly seq: number;
  readonly value: string | null;
  readonly writtenAt: number;
  readonly supersededSeq: number | null;
  readonly supersededAt: number | null;
  /** Absent from older senders: no expiry, no large value. */
  readonly expiresAt?: number | null;
  readonly blob?: string | null;
  /** The client that wrote it (attribution). Absent from older senders. */
  readonly writtenBy?: string | null;
}

/** The idempotency record of a key-value commit in transit. */
export interface KvCommitRecord {
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly seq: number;
  readonly expiresAt: number;
  /** See KvCommitOutcome.existedBefore. Absent from older senders. */
  readonly existed?: number | null;
  /** A multi-slot commit's slots, as JSON (see kv/txn.ts). */
  readonly peers?: string | null;
}

/** An account row in transit. */
export interface AccountRecord {
  readonly accountId: string;
  readonly kind: AccountKind;
  readonly balance: number;
  readonly version: number;
  /** The client that opened it (attribution). Absent from older senders. */
  readonly createdBy?: string | null;
}

/** A ledger entry row in transit. */
export interface EntryRecord {
  readonly accountId: string;
  readonly version: number;
  readonly transferId: string;
  readonly counterparty: string;
  readonly amount: number;
  readonly balanceAfter: number;
  /** The client that sent the transfer. Absent from older senders. */
  readonly writtenBy?: string | null;
}

/** A prepared, undecided transfer leg in transit (see holds.ts). */
export interface HoldRecord {
  readonly accountId: string;
  readonly transferId: string;
  readonly counterparty: string;
  readonly amount: number;
  readonly checkAt: number;
  readonly attempt: number;
  /** See holds.ts Hold. Absent from a source that predates it: null. */
  readonly adoptedFrom?: number | null;
  /** The client that sent the transfer. Absent from older senders. */
  readonly writtenBy?: string | null;
}

/** A tombstone of a lost transfer leg in transit (see holds.ts). */
export interface LostLegRecord {
  readonly accountId: string;
  readonly transferId: string;
  readonly attempt: number;
  readonly expiresAt: number;
}

/** A lease in transit (see kv/leases.ts). */
export interface LeaseRecord {
  readonly name: string;
  readonly holder: string;
  readonly token: number;
  readonly expiresAt: number;
  readonly acquiredAt: number;
  /**
   * Who acquired it, for its token (kv/keyed.ts ownedByAnother). Absent
   * from older senders: no one known, which binds nothing.
   */
  readonly acquiredBy?: string | null;
}

/** A queue item in transit (see kv/queues.ts). */
export interface QueueItemRecord {
  readonly queue: string;
  readonly id: number;
  readonly value: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly visibleAt: number;
  readonly claimToken: number | null;
  readonly dead: number;
  readonly enqueuedAt: number;
  /** Who claimed it, as LeaseRecord.acquiredBy. Absent from older senders. */
  readonly claimedBy?: string | null;
}

/**
 * Where an export stands. Tables are exported one after another (`phase`);
 * within a table, rows after (`key`, `version`) in primary-key order.
 */
export interface SlotCursor {
  readonly phase:
    | "meta"
    | "kv"
    | "accounts"
    | "entries"
    | "holds"
    | "commits"
    | "lost_legs"
    | "leases"
    | "queue_items"
    | "delta";
  /** For `delta`: the table of the last changed row sent. */
  readonly key: string;
  readonly version: number;
  /**
   * For `delta`: the primary key (JSON) of the last changed row sent. For
   * `holds` and `lost_legs`: the transfer id of the last row sent.
   */
  readonly pk?: string;
}

/** One page of a slot's data. Only one table's array is filled per page. */
export interface SlotPage {
  readonly kv: readonly KvRecord[];
  readonly accounts: readonly AccountRecord[];
  readonly entries: readonly EntryRecord[];
  readonly holds: readonly HoldRecord[];
  readonly commits: readonly KvCommitRecord[];
  /** Absent from a source that predates tombstones of lost legs. */
  readonly lostLegs?: readonly LostLegRecord[];
  /** Absent from a source that predates leases and queues. */
  readonly leases?: readonly LeaseRecord[];
  readonly queueItems?: readonly QueueItemRecord[];
  /** Changed-row images, on pages of the frozen pass only. */
  readonly changes?: readonly RowChange[];
  /**
   * Branches of the slot (kv/branches.ts), whole, on the last pages of
   * the frozen pass, while the freeze refuses every request on them.
   * Absent from older senders; an older receiver drops them.
   */
  readonly branches?: readonly BranchRecord[];
  /**
   * The slot's carves for placements, on the page with `meta` of a move
   * of the whole slot, when it has any. Absent from older senders.
   */
  readonly restrictions?: readonly SlotRestriction[];
  /**
   * The slot's commit sequence and snapshot floor. Sent on the first page
   * only; null on all others.
   */
  readonly meta: KvSlotMeta | null;
  /** Cursor for the next page, or null when the slot is fully exported. */
  readonly next: SlotCursor | null;
}

/** The cursor of the first page. The empty key sorts before every real key. */
export const FIRST_SLOT_CURSOR: SlotCursor = {
  phase: "meta",
  key: "",
  version: 0,
};

/** The cursor of the first page of the frozen pass. */
export const FIRST_DELTA_CURSOR: SlotCursor = {
  phase: "delta",
  key: "",
  version: 0,
};

/**
 * Most rows in one page. Every page is two RPCs and a Directory write while
 * the slot is frozen, so pages are as large as the byte budget allows.
 */
export const EXPORT_PAGE_ROWS = 1_000;

/**
 * Approximate byte budget of one page of key-value rows. Values can be 64
 * KiB each, so a page is cut by size as well as by row count to stay far
 * below RPC message limits.
 */
export const EXPORT_PAGE_BYTES = 512 * 1024;

const EMPTY_PAGE = {
  kv: [],
  accounts: [],
  entries: [],
  holds: [],
  commits: [],
  meta: null,
};

/**
 * The starting phase has no rows of its own; it only marks the first page,
 * which is the one that carries the slot's sequence state (so that versions
 * keep their meaning on the target, whose next commit continues the same
 * sequence).
 */
function exportMeta(_sql: SqlStorage, _slot: number): SlotPage {
  return { ...EMPTY_PAGE, next: { phase: "kv", key: "", version: 0 } };
}

/** Every version of every key: history moves along, so snapshots survive. */
function exportKv(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
  range: KeyRange,
): SlotPage {
  const kv: KvRecord[] = [];
  let bytes = 0;
  let exhausted = true;
  // Iterating lets the loop stop early on the byte budget without loading
  // the rest. Stopping early is safe: there is no await in this function,
  // so the cursor is never left open across one.
  for (const row of sql.exec<{
    key: string;
    seq: number;
    value: string | null;
    written_at: number;
    superseded_seq: number | null;
    superseded_at: number | null;
    expires_at: number | null;
    blob: string | null;
    written_by: string | null;
  }>(
    `SELECT key, seq, value, written_at, superseded_seq, superseded_at,
            expires_at, blob, written_by
     FROM kv_versions
     WHERE slot = ? AND (key, seq) > (?, ?)
       AND key >= ? AND (? IS NULL OR key < ?)
     ORDER BY key, seq LIMIT ?`,
    slot,
    cursor.key,
    cursor.version,
    range.from,
    range.to,
    range.to,
    EXPORT_PAGE_ROWS + 1,
  )) {
    if (kv.length === EXPORT_PAGE_ROWS || bytes >= EXPORT_PAGE_BYTES) {
      exhausted = false;
      break;
    }
    kv.push({
      key: row.key,
      seq: row.seq,
      value: row.value,
      writtenAt: row.written_at,
      supersededSeq: row.superseded_seq,
      supersededAt: row.superseded_at,
      expiresAt: row.expires_at,
      blob: row.blob,
      writtenBy: row.written_by,
    });
    // String length undercounts multi-byte text, which is fine for a budget.
    bytes += row.key.length + (row.value?.length ?? 0);
  }
  const last = kv.at(-1);
  const next: SlotCursor =
    exhausted || last === undefined
      ? { phase: "accounts", key: "", version: 0 }
      : { phase: "kv", key: last.key, version: last.seq };
  return { ...EMPTY_PAGE, kv, next };
}

function exportAccounts(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
): SlotPage {
  const rows = sql
    .exec<{
      account_id: string;
      kind: string;
      balance: number;
      version: number;
      created_by: string | null;
    }>(
      `SELECT account_id, kind, balance, version, created_by FROM accounts
       WHERE slot = ? AND account_id > ? ORDER BY account_id LIMIT ?`,
      slot,
      cursor.key,
      EXPORT_PAGE_ROWS,
    )
    .toArray();
  const accounts = rows.map((row): AccountRecord => ({
    accountId: row.account_id,
    kind: row.kind === "system" ? "system" : "user",
    balance: row.balance,
    version: row.version,
    createdBy: row.created_by,
  }));
  const last = accounts.at(-1);
  const next: SlotCursor =
    accounts.length < EXPORT_PAGE_ROWS || last === undefined
      ? { phase: "entries", key: "", version: 0 }
      : { phase: "accounts", key: last.accountId, version: 0 };
  return { ...EMPTY_PAGE, accounts, next };
}

function exportEntries(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
): SlotPage {
  // Row-value comparison walks the (account_id, version) primary key order.
  const rows = sql
    .exec<{
      account_id: string;
      version: number;
      transfer_id: string;
      counterparty: string;
      amount: number;
      balance_after: number;
      written_by: string | null;
    }>(
      `SELECT account_id, version, transfer_id, counterparty, amount, balance_after,
              written_by
       FROM entries
       WHERE slot = ? AND (account_id, version) > (?, ?)
       ORDER BY account_id, version LIMIT ?`,
      slot,
      cursor.key,
      cursor.version,
      EXPORT_PAGE_ROWS,
    )
    .toArray();
  const entries = rows.map((row): EntryRecord => ({
    accountId: row.account_id,
    version: row.version,
    transferId: row.transfer_id,
    counterparty: row.counterparty,
    amount: row.amount,
    balanceAfter: row.balance_after,
    writtenBy: row.written_by,
  }));
  const last = entries.at(-1);
  const next: SlotCursor =
    entries.length < EXPORT_PAGE_ROWS || last === undefined
      ? { phase: "holds", key: "", version: 0 }
      : { phase: "entries", key: last.accountId, version: last.version };
  return { ...EMPTY_PAGE, entries, next };
}

/**
 * Holds travel with their slot: a transfer that was prepared on the source
 * must still be committable (or abortable) on the target. Paged by
 * (account_id, transfer_id) under row and byte budgets. A page ends where
 * an account ends, with a cursor of the account alone, as older code wrote
 * and reads it (a rollback during a copy goes on from there). Only an
 * account whose holds do not fit one page is split, with `pk` the last
 * transfer sent.
 */
function exportHolds(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
): SlotPage {
  const holds: HoldRecord[] = [];
  let bytes = 0;
  let following: string | null = null;
  for (const row of sql.exec<{
    account_id: string;
    transfer_id: string;
    counterparty: string;
    amount: number;
    check_at: number;
    attempt: number;
    adopted_from: number | null;
    written_by: string | null;
  }>(
    `SELECT account_id, transfer_id, counterparty, amount, check_at, attempt,
            adopted_from, written_by
     FROM holds
     WHERE slot = ? AND (account_id > ? OR
                         (account_id = ? AND ? IS NOT NULL AND transfer_id > ?))
     ORDER BY account_id, transfer_id LIMIT ?`,
    slot,
    cursor.key,
    cursor.key,
    cursor.pk ?? null,
    cursor.pk ?? null,
    EXPORT_PAGE_ROWS + 1,
  )) {
    if (holds.length === EXPORT_PAGE_ROWS || bytes >= EXPORT_PAGE_BYTES) {
      following = row.account_id;
      break;
    }
    holds.push({
      accountId: row.account_id,
      transferId: row.transfer_id,
      counterparty: row.counterparty,
      amount: row.amount,
      checkAt: row.check_at,
      attempt: row.attempt,
      adoptedFrom: row.adopted_from,
      writtenBy: row.written_by,
    });
    bytes +=
      row.account_id.length +
      row.transfer_id.length +
      row.counterparty.length +
      64;
  }
  const last = holds.at(-1);
  if (following === null || last === undefined) {
    return {
      ...EMPTY_PAGE,
      holds,
      next: { phase: "commits", key: "", version: 0 },
    };
  }
  if (following !== last.accountId) {
    // The page ended where an account ended.
    return {
      ...EMPTY_PAGE,
      holds,
      next: { phase: "holds", key: last.accountId, version: 0 },
    };
  }
  // The budget ran out inside an account: leave that account to the next
  // page, unless it is the only one here and does not fit a page at all.
  const kept = holds.filter((hold) => hold.accountId !== last.accountId);
  const end = kept.at(-1);
  if (end !== undefined) {
    return {
      ...EMPTY_PAGE,
      holds: kept,
      next: { phase: "holds", key: end.accountId, version: 0 },
    };
  }
  return {
    ...EMPTY_PAGE,
    holds,
    next: {
      phase: "holds",
      key: last.accountId,
      version: 0,
      pk: last.transferId,
    },
  };
}

/**
 * Idempotency records move too: a retried commit must still be a replay.
 * Expired ones are left behind: they would be ignored on the target, and
 * with clients that send a fresh key per write they can be most of a slot's
 * rows, all copied while the slot is frozen.
 */
function exportCommits(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
): SlotPage {
  const commits = sql
    .exec<{
      idempotency_key: string;
      fingerprint: string;
      seq: number;
      expires_at: number;
      existed: number | null;
      peers: string | null;
    }>(
      `SELECT idempotency_key, fingerprint, seq, expires_at, existed, peers
       FROM kv_commits
       WHERE slot = ? AND idempotency_key > ? AND expires_at > ?
       ORDER BY idempotency_key LIMIT ?`,
      slot,
      cursor.key,
      Date.now(),
      EXPORT_PAGE_ROWS,
    )
    .toArray()
    .map((row): KvCommitRecord => ({
      idempotencyKey: row.idempotency_key,
      fingerprint: row.fingerprint,
      seq: row.seq,
      expiresAt: row.expires_at,
      existed: row.existed,
      peers: row.peers,
    }));
  const last = commits.at(-1);
  // Most slots have no lost legs, leases or queues: they then end here,
  // without a page more.
  const next: SlotCursor | null =
    commits.length < EXPORT_PAGE_ROWS || last === undefined
      ? afterCommits(sql, slot)
      : { phase: "commits", key: last.idempotencyKey, version: 0 };
  return { ...EMPTY_PAGE, commits, next };
}

function hasLostLegs(sql: SqlStorage, slot: number): boolean {
  return (
    sql.exec("SELECT 1 FROM lost_legs WHERE slot = ? LIMIT 1", slot).toArray()
      .length > 0
  );
}

function hasLeases(sql: SqlStorage, slot: number): boolean {
  return (
    sql.exec("SELECT 1 FROM leases WHERE slot = ? LIMIT 1", slot).toArray()
      .length > 0
  );
}

function hasQueueItems(sql: SqlStorage, slot: number): boolean {
  return (
    sql.exec("SELECT 1 FROM queue_items WHERE slot = ? LIMIT 1", slot).toArray()
      .length > 0
  );
}

/** The first phase after the commit records with rows, or null. */
function afterCommits(sql: SqlStorage, slot: number): SlotCursor | null {
  if (hasLostLegs(sql, slot)) {
    return { phase: "lost_legs", key: "", version: 0 };
  }
  return afterLostLegs(sql, slot);
}

/** The first phase after the lost legs with rows, or null. */
function afterLostLegs(sql: SqlStorage, slot: number): SlotCursor | null {
  if (hasLeases(sql, slot)) {
    return { phase: "leases", key: "", version: 0 };
  }
  return afterLeases(sql, slot);
}

/** The queue items' phase when the slot has any, or null. */
function afterLeases(sql: SqlStorage, slot: number): SlotCursor | null {
  return hasQueueItems(sql, slot)
    ? { phase: "queue_items", key: "", version: 0 }
    : null;
}

/**
 * Tombstones of lost legs travel with their slot, like holds: a late
 * prepare must be refused on the slot's new owner too (see holds.ts).
 * Paged by (account, transfer id): the cursor's `key` and `pk`.
 */
function exportLostLegs(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
): SlotPage {
  const lostLegs = sql
    .exec<{
      account_id: string;
      transfer_id: string;
      attempt: number;
      expires_at: number;
    }>(
      `SELECT account_id, transfer_id, attempt, expires_at FROM lost_legs
       WHERE slot = ? AND (account_id, transfer_id) > (?, ?)
       ORDER BY account_id, transfer_id LIMIT ?`,
      slot,
      cursor.key,
      cursor.pk ?? "",
      EXPORT_PAGE_ROWS,
    )
    .toArray()
    .map((row): LostLegRecord => ({
      accountId: row.account_id,
      transferId: row.transfer_id,
      attempt: row.attempt,
      expiresAt: row.expires_at,
    }));
  const last = lostLegs.at(-1);
  const next: SlotCursor | null =
    lostLegs.length < EXPORT_PAGE_ROWS || last === undefined
      ? afterLostLegs(sql, slot)
      : {
          phase: "lost_legs",
          key: last.accountId,
          version: 0,
          pk: last.transferId,
        };
  return { ...EMPTY_PAGE, lostLegs, next };
}

/**
 * Leases travel with their slot, token and all: the slot's sequence (on
 * the first page) keeps the next token above every one issued. Paged by
 * name (the cursor's `key`). Expired ones go too: GET reads them as free.
 */
function exportLeases(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
  range: KeyRange,
): SlotPage {
  const leases = sql
    .exec<{
      name: string;
      holder: string;
      token: number;
      expires_at: number;
      acquired_at: number;
      acquired_by: string | null;
    }>(
      `SELECT name, holder, token, expires_at, acquired_at, acquired_by
       FROM leases
       WHERE slot = ? AND name > ? AND name >= ? AND (? IS NULL OR name < ?)
       ORDER BY name LIMIT ?`,
      slot,
      cursor.key,
      range.from,
      range.to,
      range.to,
      EXPORT_PAGE_ROWS,
    )
    .toArray()
    .map((row): LeaseRecord => ({
      name: row.name,
      holder: row.holder,
      token: row.token,
      expiresAt: row.expires_at,
      acquiredAt: row.acquired_at,
      acquiredBy: row.acquired_by,
    }));
  const last = leases.at(-1);
  const next: SlotCursor | null =
    leases.length < EXPORT_PAGE_ROWS || last === undefined
      ? afterLeases(sql, slot)
      : { phase: "leases", key: last.name, version: 0 };
  return { ...EMPTY_PAGE, leases, next };
}

/**
 * Queue items travel with their slot, claims and all: a claim's token
 * still acks the item on the new owner. Paged by (queue, id): the
 * cursor's `key` and `version`, under the row and byte budgets.
 */
function exportQueueItems(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
  range: KeyRange,
): SlotPage {
  const queueItems: QueueItemRecord[] = [];
  let bytes = 0;
  let exhausted = true;
  for (const row of sql.exec<{
    queue: string;
    id: number;
    value: string;
    attempts: number;
    max_attempts: number;
    visible_at: number;
    claim_token: number | null;
    dead: number;
    enqueued_at: number;
    claimed_by: string | null;
  }>(
    `SELECT queue, id, value, attempts, max_attempts, visible_at,
            claim_token, dead, enqueued_at, claimed_by
     FROM queue_items
     WHERE slot = ? AND (queue, id) > (?, ?)
       AND queue >= ? AND (? IS NULL OR queue < ?)
     ORDER BY queue, id LIMIT ?`,
    slot,
    cursor.key,
    cursor.version,
    range.from,
    range.to,
    range.to,
    EXPORT_PAGE_ROWS + 1,
  )) {
    if (queueItems.length === EXPORT_PAGE_ROWS || bytes >= EXPORT_PAGE_BYTES) {
      exhausted = false;
      break;
    }
    queueItems.push({
      queue: row.queue,
      id: row.id,
      value: row.value,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      visibleAt: row.visible_at,
      claimToken: row.claim_token,
      dead: row.dead,
      enqueuedAt: row.enqueued_at,
      claimedBy: row.claimed_by,
    });
    bytes += row.queue.length + row.value.length + 64;
  }
  const last = queueItems.at(-1);
  const next: SlotCursor | null =
    exhausted || last === undefined
      ? null
      : { phase: "queue_items", key: last.queue, version: last.id };
  return { ...EMPTY_PAGE, queueItems, next };
}

/** Reads one page of one table. */
function exportPhase(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
  range: KeyRange,
): SlotPage {
  const carve = range !== WHOLE;
  switch (cursor.phase) {
    case "meta":
      return exportMeta(sql, slot);
    case "kv":
      return exportKv(sql, slot, cursor, range);
    case "accounts":
    case "entries":
    case "holds":
      // The ledger is not placed: a carve leaves it where it is.
      return carve
        ? { ...EMPTY_PAGE, next: { phase: "commits", key: "", version: 0 } }
        : cursor.phase === "accounts"
          ? exportAccounts(sql, slot, cursor)
          : cursor.phase === "entries"
            ? exportEntries(sql, slot, cursor)
            : exportHolds(sql, slot, cursor);
    case "commits":
      return exportCommits(sql, slot, cursor);
    case "lost_legs":
      return carve
        ? { ...EMPTY_PAGE, next: afterLostLegs(sql, slot) }
        : exportLostLegs(sql, slot, cursor);
    case "leases":
      return exportLeases(sql, slot, cursor, range);
    case "queue_items":
      return exportQueueItems(sql, slot, cursor, range);
    case "delta":
      // Reached only through exportDeltaPage, which checks the slot state.
      throw new Error("the frozen pass is read with exportDeltaPage");
  }
}

function hasRows(page: SlotPage): boolean {
  return (
    page.kv.length > 0 ||
    page.accounts.length > 0 ||
    page.entries.length > 0 ||
    page.holds.length > 0 ||
    page.commits.length > 0 ||
    (page.lostLegs?.length ?? 0) > 0 ||
    (page.leases?.length ?? 0) > 0 ||
    (page.queueItems?.length ?? 0) > 0
  );
}

/**
 * Reads one page of a slot's data, starting after `cursor`. The caller must
 * have checked that the slot is in the `exporting` state.
 *
 * Tables with nothing (more) to send are skipped within the same call, so
 * a page always carries rows unless it is the last one. Most slots hold
 * only some kinds of data, and many are empty; without the skipping, every
 * slot would cost one round trip per table. The slot's sequence state
 * rides along on whichever page turns out to be the first.
 */
export function exportSlotPage(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
  range: KeyRange = WHOLE,
): SlotPage {
  const meta = cursor.phase === "meta" ? readSlotMeta(sql, slot) : null;
  let page = exportPhase(sql, slot, cursor, range);
  while (!hasRows(page) && page.next !== null) {
    page = exportPhase(sql, slot, page.next, range);
  }
  return { ...page, meta, ...restrictionsOf(sql, slot, meta, range) };
}

/**
 * The slot's carves, for the page that carries its sequence state, when
 * the whole slot moves: its keys that left for placements must stay
 * refused on its new owner. Absent from other pages, from a carve's own
 * pages (the target's restriction is its own), and when there are none.
 */
function restrictionsOf(
  sql: SqlStorage,
  slot: number,
  meta: KvSlotMeta | null,
  range: KeyRange,
): { restrictions?: readonly SlotRestriction[] } {
  if (meta === null || range !== WHOLE) {
    return {};
  }
  const carved = slotRestrictions(sql, slot).filter(
    (restriction) => restriction.kind === "carved",
  );
  return carved.length === 0 ? {} : { restrictions: carved };
}

/**
 * Reads one page of the frozen pass: the current image of rows that
 * changed since tracking began. The first page also carries the slot's
 * sequence state, read while frozen, so it is final. The caller must have
 * checked that the slot is `exporting` with tracking on.
 */
export function exportDeltaPage(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
  range: KeyRange = WHOLE,
): SlotPage {
  if (cursor.key === BRANCHES_CURSOR_KEY) {
    return exportBranchPage(sql, slot, cursor.pk ?? "", range);
  }
  const first = cursor.pk === undefined;
  const delta = readDelta(
    sql,
    slot,
    first ? null : { tbl: cursor.key, pk: cursor.pk ?? "" },
    EXPORT_PAGE_ROWS,
    EXPORT_PAGE_BYTES,
    range === WHOLE ? null : (tbl, pk) => carriedByCarve(tbl, pk, range),
  );
  const meta = first ? readSlotMeta(sql, slot) : null;
  return {
    ...EMPTY_PAGE,
    ...restrictionsOf(sql, slot, meta, range),
    meta,
    changes: delta.changes,
    next:
      delta.next === null
        ? firstBranchCursor(sql, slot, range)
        : {
            phase: "delta",
            key: delta.next.tbl,
            version: 0,
            pk: delta.next.pk,
          },
  };
}

/**
 * The frozen pass's cursor of the branches' pages: `pk` is the last
 * branch id sent. No table is named so (readDelta's are tables).
 */
const BRANCHES_CURSOR_KEY = "@branches";

/** The first branch page's cursor, when the slot has any in `range`. */
function firstBranchCursor(
  sql: SqlStorage,
  slot: number,
  range: KeyRange,
): SlotCursor | null {
  return hasBranches(sql, slot, range)
    ? { phase: "delta", key: BRANCHES_CURSOR_KEY, version: 0, pk: "" }
    : null;
}

/** One page of the frozen pass's branches: whole branches, by id. */
function exportBranchPage(
  sql: SqlStorage,
  slot: number,
  afterId: string,
  range: KeyRange,
): SlotPage {
  const page = exportBranches(
    sql,
    slot,
    range,
    afterId,
    EXPORT_PAGE_BYTES,
    Date.now(),
  );
  return {
    ...EMPTY_PAGE,
    branches: page.branches,
    next:
      page.next === null
        ? null
        : {
            phase: "delta",
            key: BRANCHES_CURSOR_KEY,
            version: 0,
            pk: page.next,
          },
  };
}

/**
 * Whether a changed row (`pk`: its primary key as JSON, slot_dirty) goes
 * with a carve of `range`: a version, lease or queue item of a key in
 * the range, or an idempotency record; never a row of the ledger.
 */
function carriedByCarve(tbl: string, pk: string, range: KeyRange): boolean {
  if (tbl === "kv_commits") {
    return true;
  }
  if (tbl !== "kv_versions" && tbl !== "leases" && tbl !== "queue_items") {
    return false;
  }
  // Written by the tracking triggers: the key (name, queue) comes first.
  const [key] = JSON.parse(pk) as unknown[];
  return typeof key === "string" && key.startsWith(range.from);
}

/**
 * Writes one page into this shard. Upserts, so applying a page twice is
 * harmless. The caller must have checked that the slot is `importing` and
 * must run this inside `transactionSync`.
 */
export function importSlotPage(
  sql: SqlStorage,
  slot: number,
  page: SlotPage,
): void {
  if (page.meta !== null) {
    writeSlotMeta(sql, slot, page.meta);
  }
  if (page.meta !== null && page.restrictions !== undefined) {
    // The source's carves of the slot come with it: the placed keys
    // stay refused here as they were there.
    clearRestrictions(sql, slot);
    for (const restriction of page.restrictions) {
      writeRestriction(sql, { ...restriction, slot });
    }
    ensureCarveGuards(sql, page.restrictions);
  }
  if (page.changes !== undefined) {
    applyDelta(sql, slot, page.changes);
  }
  if (page.branches !== undefined) {
    importBranches(sql, slot, page.branches, Date.now());
  }
  for (const row of page.kv) {
    sql.exec(
      `INSERT OR REPLACE INTO kv_versions
         (key, seq, slot, value, written_at, superseded_seq, superseded_at,
          expires_at, blob, written_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.key,
      row.seq,
      slot,
      row.value,
      row.writtenAt,
      row.supersededSeq,
      row.supersededAt,
      row.expiresAt ?? null,
      row.blob ?? null,
      row.writtenBy ?? null,
    );
  }
  for (const row of page.commits) {
    sql.exec(
      `INSERT OR REPLACE INTO kv_commits
         (slot, idempotency_key, fingerprint, seq, expires_at, existed, peers)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      slot,
      row.idempotencyKey,
      row.fingerprint,
      row.seq,
      row.expiresAt,
      row.existed ?? null,
      row.peers ?? null,
    );
  }
  for (const row of page.accounts) {
    sql.exec(
      `INSERT OR REPLACE INTO accounts
         (account_id, slot, kind, balance, version, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      row.accountId,
      slot,
      row.kind,
      row.balance,
      row.version,
      row.createdBy ?? null,
    );
  }
  for (const row of page.entries) {
    sql.exec(
      `INSERT OR REPLACE INTO entries
         (account_id, version, slot, transfer_id, counterparty, amount,
          balance_after, written_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      row.accountId,
      row.version,
      slot,
      row.transferId,
      row.counterparty,
      row.amount,
      row.balanceAfter,
      row.writtenBy ?? null,
    );
  }
  for (const row of page.holds) {
    sql.exec(
      `INSERT OR REPLACE INTO holds
         (account_id, transfer_id, slot, counterparty, amount, check_at, attempt,
          adopted_from, written_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.accountId,
      row.transferId,
      slot,
      row.counterparty,
      row.amount,
      row.checkAt,
      row.attempt,
      row.adoptedFrom ?? null,
      row.writtenBy ?? null,
    );
  }
  for (const row of page.leases ?? []) {
    sql.exec(
      `INSERT OR REPLACE INTO leases
         (name, slot, holder, token, expires_at, acquired_at, acquired_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      row.name,
      slot,
      row.holder,
      row.token,
      row.expiresAt,
      row.acquiredAt,
      row.acquiredBy ?? null,
    );
  }
  for (const row of page.queueItems ?? []) {
    sql.exec(
      `INSERT OR REPLACE INTO queue_items
         (queue, id, slot, value, attempts, max_attempts, visible_at,
          claim_token, dead, enqueued_at, claimed_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.queue,
      row.id,
      slot,
      row.value,
      row.attempts,
      row.maxAttempts,
      row.visibleAt,
      row.claimToken,
      row.dead,
      row.enqueuedAt,
      row.claimedBy ?? null,
    );
  }
  for (const row of page.lostLegs ?? []) {
    sql.exec(
      `INSERT OR REPLACE INTO lost_legs
         (account_id, transfer_id, slot, attempt, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      row.accountId,
      row.transferId,
      slot,
      row.attempt,
      row.expiresAt,
    );
  }
}

/**
 * Deletes every row of a slot. Used by the source once the target owns the
 * slot, and by a target before it starts a fresh import. Must run inside
 * `transactionSync` together with the ownership change it belongs to.
 * Answers how many live branches it dropped (kv/branches.ts): after a
 * move, copies of them are on the target.
 */
export function purgeSlot(sql: SqlStorage, slot: number): number {
  sql.exec("DELETE FROM kv_versions WHERE slot = ?", slot);
  sql.exec("DELETE FROM kv_slots WHERE slot = ?", slot);
  sql.exec("DELETE FROM kv_commits WHERE slot = ?", slot);
  sql.exec("DELETE FROM kv_commit_notes WHERE slot = ?", slot);
  // Holds are this shard's own (kv.ts holdAbsent): a slot that comes
  // back must not find one that kept nothing while it was away.
  sql.exec("DELETE FROM kv_absent_holds WHERE slot = ?", slot);
  sql.exec("DELETE FROM entries WHERE slot = ?", slot);
  sql.exec("DELETE FROM holds WHERE slot = ?", slot);
  sql.exec("DELETE FROM lost_legs WHERE slot = ?", slot);
  sql.exec("DELETE FROM leases WHERE slot = ?", slot);
  sql.exec("DELETE FROM queue_items WHERE slot = ?", slot);
  sql.exec("DELETE FROM accounts WHERE slot = ?", slot);
  sql.exec("DELETE FROM kv_locks WHERE slot = ?", slot);
  sql.exec("DELETE FROM kv_parts WHERE slot = ?", slot);
  // The slot's branches (kv/branches.ts): a move's frozen pass copied
  // them; a promotion's copy never had them.
  const branches = dropBranchesOfSlot(sql, slot, Date.now());
  clearRestrictions(sql, slot);
  dropCarveGuardsWhenUnused(sql);
  return branches;
}

/**
 * Deletes the rows of the keys under a carve's range from a slot that
 * gave them up (placement-carve.ts): their versions, holds, leases and
 * queue items, and its branches (kv/branches.ts), which the carve's frozen
 * pass copied. The slot's idempotency
 * records and ledger stay. Must run inside `transactionSync` with the
 * carve's release.
 */
export function purgeRange(
  sql: SqlStorage,
  slot: number,
  range: KeyRange,
): void {
  sql.exec(
    "DELETE FROM kv_versions WHERE slot = ? AND key >= ? AND (? IS NULL OR key < ?)",
    slot,
    range.from,
    range.to,
    range.to,
  );
  // As purgeSlot's: a key that comes back must not find a hold that kept
  // nothing while it was away.
  sql.exec(
    "DELETE FROM kv_absent_holds WHERE slot = ? AND key >= ? AND (? IS NULL OR key < ?)",
    slot,
    range.from,
    range.to,
    range.to,
  );
  sql.exec(
    "DELETE FROM leases WHERE slot = ? AND name >= ? AND (? IS NULL OR name < ?)",
    slot,
    range.from,
    range.to,
    range.to,
  );
  sql.exec(
    "DELETE FROM queue_items WHERE slot = ? AND queue >= ? AND (? IS NULL OR queue < ?)",
    slot,
    range.from,
    range.to,
    range.to,
  );
  dropBranchesInRange(sql, slot, range);
}

/**
 * The guard triggers of carves: storage itself refuses a new version,
 * lease or queue item (or a change to one) of a key under a carve that
 * is frozen or given up, and, on a placement's shard, of a key outside
 * the placement, whatever code writes it. They are what keeps a release
 * of the code from before placements (a rollback), which knows nothing
 * of carves, from writing a placed key on the shard that gave it up, or
 * another key on a placement's shard (THREAT-MODEL.md, I62). Made by the
 * first carve or placement import that needs them (none before: a shard
 * with no placement pays nothing on its writes), and dropped again once
 * the shard holds no restriction at all (dropCarveGuardsWhenUnused).
 */
const CARVE_GUARD_STATEMENTS: readonly string[] = [
  `CREATE TRIGGER IF NOT EXISTS kv_versions_carve_guard_insert
     BEFORE INSERT ON kv_versions
     WHEN EXISTS (SELECT 1 FROM slot_prefixes AS p
                  WHERE p.slot = NEW.slot
                    AND ((p.kind = 'carved' AND p.state IN ('exporting', 'released')
                          AND substr(NEW.key, 1, length(p.prefix)) = p.prefix)
                      OR (p.kind = 'only'
                          AND substr(NEW.key, 1, length(p.prefix)) <> p.prefix)))
     BEGIN SELECT RAISE(ABORT, 'the key is not this shard''s to write'); END`,
  `CREATE TRIGGER IF NOT EXISTS kv_versions_carve_guard_update
     BEFORE UPDATE ON kv_versions
     WHEN EXISTS (SELECT 1 FROM slot_prefixes AS p
                  WHERE p.slot = NEW.slot
                    AND ((p.kind = 'carved' AND p.state IN ('exporting', 'released')
                          AND substr(NEW.key, 1, length(p.prefix)) = p.prefix)
                      OR (p.kind = 'only'
                          AND substr(NEW.key, 1, length(p.prefix)) <> p.prefix)))
     BEGIN SELECT RAISE(ABORT, 'the key is not this shard''s to write'); END`,
  `CREATE TRIGGER IF NOT EXISTS leases_carve_guard_insert
     BEFORE INSERT ON leases
     WHEN EXISTS (SELECT 1 FROM slot_prefixes AS p
                  WHERE p.slot = NEW.slot
                    AND ((p.kind = 'carved' AND p.state IN ('exporting', 'released')
                          AND substr(NEW.name, 1, length(p.prefix)) = p.prefix)
                      OR (p.kind = 'only'
                          AND substr(NEW.name, 1, length(p.prefix)) <> p.prefix)))
     BEGIN SELECT RAISE(ABORT, 'the lease is not this shard''s to write'); END`,
  `CREATE TRIGGER IF NOT EXISTS leases_carve_guard_update
     BEFORE UPDATE ON leases
     WHEN EXISTS (SELECT 1 FROM slot_prefixes AS p
                  WHERE p.slot = NEW.slot
                    AND ((p.kind = 'carved' AND p.state IN ('exporting', 'released')
                          AND substr(NEW.name, 1, length(p.prefix)) = p.prefix)
                      OR (p.kind = 'only'
                          AND substr(NEW.name, 1, length(p.prefix)) <> p.prefix)))
     BEGIN SELECT RAISE(ABORT, 'the lease is not this shard''s to write'); END`,
  `CREATE TRIGGER IF NOT EXISTS queue_items_carve_guard_insert
     BEFORE INSERT ON queue_items
     WHEN EXISTS (SELECT 1 FROM slot_prefixes AS p
                  WHERE p.slot = NEW.slot
                    AND ((p.kind = 'carved' AND p.state IN ('exporting', 'released')
                          AND substr(NEW.queue, 1, length(p.prefix)) = p.prefix)
                      OR (p.kind = 'only'
                          AND substr(NEW.queue, 1, length(p.prefix)) <> p.prefix)))
     BEGIN SELECT RAISE(ABORT, 'the queue is not this shard''s to write'); END`,
  `CREATE TRIGGER IF NOT EXISTS queue_items_carve_guard_update
     BEFORE UPDATE ON queue_items
     WHEN EXISTS (SELECT 1 FROM slot_prefixes AS p
                  WHERE p.slot = NEW.slot
                    AND ((p.kind = 'carved' AND p.state IN ('exporting', 'released')
                          AND substr(NEW.queue, 1, length(p.prefix)) = p.prefix)
                      OR (p.kind = 'only'
                          AND substr(NEW.queue, 1, length(p.prefix)) <> p.prefix)))
     BEGIN SELECT RAISE(ABORT, 'the queue is not this shard''s to write'); END`,
];

/**
 * Drops the guard triggers, in the same order as made. Each guards only
 * keys a row of `slot_prefixes` names (its WHEN clause), so with that
 * table empty they refuse nothing, and dropping them changes no answer:
 * the release before placements (a rollback) writes as it would with
 * them. Any later restriction that needs them makes them again first
 * (ensureCarveGuards, in the same transaction as it is written).
 */
const DROP_CARVE_GUARD_STATEMENTS: readonly string[] = [
  "DROP TRIGGER IF EXISTS kv_versions_carve_guard_insert",
  "DROP TRIGGER IF EXISTS kv_versions_carve_guard_update",
  "DROP TRIGGER IF EXISTS leases_carve_guard_insert",
  "DROP TRIGGER IF EXISTS leases_carve_guard_update",
  "DROP TRIGGER IF EXISTS queue_items_carve_guard_insert",
  "DROP TRIGGER IF EXISTS queue_items_carve_guard_update",
];

/**
 * Drops the guard triggers once no restriction is left on this shard
 * (every carve aborted, every carved or placed slot gone from it), so
 * that its writes stop paying their probe (review). Cheap when there is
 * nothing to drop: one read of `slot_prefixes`, one of `sqlite_master` (the triggers
 * are made and dropped together, so the first stands for all).
 * Must run inside the `transactionSync` that removed the last
 * restriction, so that no write sees the restriction gone and the
 * triggers still there, or the reverse (both refuse nothing then).
 */
export function dropCarveGuardsWhenUnused(sql: SqlStorage): void {
  if (sql.exec("SELECT 1 FROM slot_prefixes LIMIT 1").toArray().length > 0) {
    return;
  }
  const made =
    sql
      .exec(
        `SELECT 1 FROM sqlite_master
         WHERE type = 'trigger' AND name = 'kv_versions_carve_guard_insert'`,
      )
      .toArray().length > 0;
  if (!made) {
    return;
  }
  for (const statement of DROP_CARVE_GUARD_STATEMENTS) {
    // semguard: -sql-text-from-constants -- the guard triggers' drops are module constants
    sql.exec(statement);
  }
}

/** Makes the guard triggers when one of `restrictions` needs them. */
export function ensureCarveGuards(
  sql: SqlStorage,
  restrictions: readonly SlotRestriction[],
): void {
  if (
    restrictions.some(
      (restriction) =>
        restriction.kind === "only" || restriction.state !== "tracking",
    )
  ) {
    for (const statement of CARVE_GUARD_STATEMENTS) {
      // semguard: -sql-text-from-constants -- the guard triggers are module constants
      sql.exec(statement);
    }
  }
}
