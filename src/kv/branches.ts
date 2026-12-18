/**
 * Branches: copy-on-write overlays of a key prefix, where an agent tries
 * changes out before a person decides on them (THREAT-MODEL.md, I63-I67).
 *
 * A branch belongs to one client and covers one prefix with a whole
 * {hash tag}, so every key under it lives in one slot, and one part of
 * that slot (a placement's prefix names no hash tag, so it never splits
 * such a range): the branch lives on the shard that holds that slot, in
 * two tables of its own, and a read on the branch merges overlay and base
 * in one synchronous block, with no extra call.
 *
 *  - kv_branches: one row per branch (its prefix, owner, state, expiry,
 *    a counter for the versions of its own writes);
 *  - kv_branch_keys: one row per key the branch wrote: the value (null:
 *    deleted on the branch), its time-to-live, the branch's own version,
 *    and the BASE version the write was made over (null: absent then).
 *
 * The base is read live: a key the branch has not written reads as the
 * base does now. Each write records the base version it was made over;
 * proposing the branch stages a change set (coordinator/changesets.ts)
 * that requires every key to still be at that version, so a base write
 * made since the branch last wrote a key is never overwritten: it is
 * refused at the proposal (`transaction_conflict`) or, if it lands
 * after, at the approval (`conflicted`). specs/branches.spock models it.
 *
 * Nothing here writes the base: this module's SQL writes its own two
 * tables and nothing else, and no other module writes them (semguard
 * `branch-tables-confined`). The tables carry no change-log triggers, so
 * a branch write is never in the change feed, a backup, the export, the
 * search index or the push: a branch is scratch space. It does not follow
 * its slot: a move, a carve, a promotion or a restore leaves it behind,
 * and the shard that gave the slot up deletes it (`dropBranchesOfSlot`,
 * `dropBranchesInRange`, run with the purge of the slot's rows); the
 * branch then answers `branch_not_found`.
 *
 * Every function is synchronous, for `transactionSync`: no await here.
 * The clock is used only for expiry, never to order anything.
 */

import { DomainError } from "../core/errors";
import type { Migration } from "../core/migrations";
import { validateKey } from "../core/validation";
import { requireOwned } from "../slots/ownership";
import { slotOf } from "../slots/partition";
import {
  compareKeys,
  MAX_SCAN_LIMIT,
  MAX_TXN_WRITES,
  prefixSlot,
  prefixUpperBound,
  readKeys,
  scanKeys,
  type KvItem,
  type ReadOptions,
} from "./kv";

/** Request header naming the branch a key-value request reads and writes. */
export const BRANCH_HEADER = "x-stratadb-branch";

/** A branch id: "br_" and 24 random hex digits. */
export const BRANCH_ID_PATTERN = /^br_[0-9a-f]{24}$/;

/** Most keys one branch writes: what one change set can stage. */
export const MAX_BRANCH_KEYS = MAX_TXN_WRITES;
/** Most live branches one client keeps on one shard. */
export const MAX_BRANCHES_PER_CLIENT = 8;
/** Most live branches one shard keeps, every client's. */
export const MAX_BRANCHES_PER_SHARD = 256;
/** How long a branch lives when the request names no time, in seconds. */
export const DEFAULT_BRANCH_TTL_SECONDS = 24 * 60 * 60;
export const MIN_BRANCH_TTL_SECONDS = 60;
export const MAX_BRANCH_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Most expired branches one alarm run deletes. */
export const BRANCH_SWEEP_BATCH = 64;

/** Where a branch stands. */
export type BranchState = "open" | "proposing" | "proposed";

/** Shard migration 34: the branch tables. */
export const BRANCHES_MIGRATION_STATEMENTS: Migration["statements"] = [
  // Not shard data: no change-log triggers, never moved with a slot,
  // never backed up (see the module comment).
  `CREATE TABLE kv_branches (
     id TEXT PRIMARY KEY,
     slot INTEGER NOT NULL,
     prefix TEXT NOT NULL,
     client TEXT NOT NULL,
     state TEXT NOT NULL,
     seq INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     proposal_key TEXT,
     changeset TEXT
   ) WITHOUT ROWID`,
  "CREATE INDEX kv_branches_by_expiry ON kv_branches (expires_at)",
  "CREATE INDEX kv_branches_by_slot ON kv_branches (slot, prefix)",
  "CREATE INDEX kv_branches_by_client ON kv_branches (client, expires_at)",
  `CREATE TABLE kv_branch_keys (
     branch TEXT NOT NULL,
     key TEXT NOT NULL,
     value TEXT,
     ttl_ms INTEGER,
     base_version INTEGER,
     version INTEGER NOT NULL,
     outcome TEXT NOT NULL,
     idempotency_key TEXT NOT NULL,
     fingerprint TEXT NOT NULL,
     PRIMARY KEY (branch, key)
   ) WITHOUT ROWID`,
];

/** A branch as the API shows it. */
export interface BranchView {
  readonly id: string;
  readonly prefix: string;
  readonly client: string;
  readonly state: BranchState;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** How many keys it wrote (deletes included); 0 once proposed. */
  readonly keys: number;
  /** The change set it was proposed as; null before. */
  readonly changeset: string | null;
}

/** A key the branch wrote. */
export interface BranchEntry {
  readonly key: string;
  /** null: deleted on the branch. */
  readonly value: string | null;
  /** Time-to-live from the approval's commit, in ms; null for none. */
  readonly ttlMs: number | null;
  /** The base version the last write of it was made over; null: absent. */
  readonly baseVersion: number | null;
  /** The branch's own version of it. */
  readonly version: number;
}

/** A branch with what it wrote and the base's items of those keys now. */
export interface BranchContents {
  readonly branch: BranchView;
  readonly entries: readonly BranchEntry[];
  /** The base's latest item of each entry's key, in the same order. */
  readonly base: readonly KvItem[];
}

/** An item read through a branch: `branched` when it is the branch's. */
export type BranchItem = KvItem & { readonly branched?: true };

/** One page of a scan through a branch. */
export interface BranchScanPage {
  readonly snapshot: number;
  readonly items: readonly BranchItem[];
  readonly next: string | null;
}

/** A write condition, as the key-value routes take it. */
export type BranchCondition =
  | { readonly kind: "any" }
  | { readonly kind: "absent" }
  | { readonly kind: "version"; readonly version: number };

/** One write to a branch. */
export interface BranchWrite {
  readonly key: string;
  /** null deletes the key on the branch. */
  readonly value: string | null;
  readonly ttlMs: number | null;
  readonly condition: BranchCondition;
}

/** What a branch write answers. */
export interface BranchWriteOutcome {
  readonly key: string;
  readonly outcome: "created" | "updated" | "deleted" | "absent";
  /** The branch's version of the key after the write. */
  readonly version: number;
  readonly replayed: boolean;
}

type BranchRow = {
  id: string;
  slot: number;
  prefix: string;
  client: string;
  state: BranchState;
  seq: number;
  created_at: number;
  expires_at: number;
  proposal_key: string | null;
  changeset: string | null;
};

type EntryRow = {
  key: string;
  value: string | null;
  ttl_ms: number | null;
  base_version: number | null;
  version: number;
  outcome: BranchWriteOutcome["outcome"];
  idempotency_key: string;
  fingerprint: string;
};

/**
 * A branch id, as a path or header names it.
 * @throws DomainError `branch_not_found` for one that cannot be a branch's.
 */
export function validateBranchId(id: string): string {
  if (!BRANCH_ID_PATTERN.test(id)) {
    throw new DomainError("branch_not_found", "no such branch");
  }
  return id;
}

function notFound(): DomainError {
  return new DomainError(
    "branch_not_found",
    "no such branch: it never existed, is another client's, was discarded, expired, or was dropped when its slot moved",
  );
}

function rowOf(sql: SqlStorage, id: string): BranchRow | null {
  return (
    sql
      .exec<BranchRow>(
        `SELECT id, slot, prefix, client, state, seq, created_at, expires_at,
                proposal_key, changeset
         FROM kv_branches WHERE id = ?`,
        id,
      )
      .toArray()[0] ?? null
  );
}

function keyCount(sql: SqlStorage, id: string): number {
  return (
    sql
      .exec<{
        n: number;
      }>("SELECT COUNT(*) AS n FROM kv_branch_keys WHERE branch = ?", id)
      .toArray()[0]?.n ?? 0
  );
}

function viewOf(sql: SqlStorage, row: BranchRow): BranchView {
  return {
    id: row.id,
    prefix: row.prefix,
    client: row.client,
    state: row.state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    keys: keyCount(sql, row.id),
    changeset: row.changeset,
  };
}

/**
 * The caller's live branch, on a slot this shard serves. Another
 * client's branch, an expired one and one that does not exist are the
 * same answer, so nothing tells one client of another's branches.
 * @throws DomainError `branch_not_found`; `stale_map` or
 *   `slot_migrating` when the prefix's slot is not served here.
 */
function requireBranch(
  sql: SqlStorage,
  id: string,
  client: string,
  now: number,
  routedBy: string,
  prefix: string | null = null,
): BranchRow {
  const row = rowOf(sql, id);
  if (row === null) {
    // The caller's map may be out of date, and the branch on another
    // shard: `stale_map` (routed again) before "no such branch".
    requireOwned(sql, slotOf(routedBy), [routedBy]);
    throw notFound();
  }
  if (
    row.client !== client ||
    row.expires_at <= now ||
    (prefix !== null && row.prefix !== prefix)
  ) {
    throw notFound();
  }
  requireOwned(sql, row.slot, [row.prefix]);
  return row;
}

/** @throws DomainError `branch_closed` unless the branch takes writes. */
function requireOpen(row: BranchRow): void {
  if (row.state !== "open") {
    throw new DomainError(
      "branch_closed",
      row.state === "proposed"
        ? `the branch was proposed as change set ${row.changeset ?? ""}: follow it there, or discard the branch`
        : "the branch is being proposed as a change set; it takes no writes",
    );
  }
}

/** @throws DomainError `branch_closed` once the branch was proposed. */
function requireReadable(row: BranchRow): void {
  if (row.state === "proposed") {
    requireOpen(row);
  }
}

/** @throws DomainError `invalid_request` for a key outside the branch. */
function requireUnder(row: BranchRow, keys: readonly string[]): void {
  for (const key of keys) {
    if (!key.startsWith(row.prefix)) {
      throw new DomainError(
        "invalid_request",
        "that key is outside the branch's prefix; a branch reads and writes only keys under it",
      );
    }
  }
}

/**
 * Makes a branch, or answers the one made under the same id (a retry).
 * @throws DomainError `invalid_request` for a prefix without a whole
 *   {hash tag}, `branch_full` past the caps, `stale_map` or
 *   `slot_migrating` when the prefix's slot is not served here.
 */
export function createBranch(
  sql: SqlStorage,
  branch: {
    readonly id: string;
    readonly client: string;
    readonly prefix: string;
    readonly ttlMs: number;
  },
  now: number,
): BranchView {
  validateBranchId(branch.id);
  const slot = prefixSlot(branch.prefix);
  requireOwned(sql, slot, [branch.prefix]);
  const existing = rowOf(sql, branch.id);
  if (existing !== null) {
    if (
      existing.client !== branch.client ||
      existing.prefix !== branch.prefix ||
      existing.expires_at <= now
    ) {
      throw new DomainError(
        "idempotency_conflict",
        "that branch id is taken; send the request again for a new one",
      );
    }
    return viewOf(sql, existing);
  }
  const counts = sql
    .exec<{ mine: number; all: number }>(
      `SELECT COALESCE(SUM(client = ?), 0) AS mine, COUNT(*) AS "all"
       FROM kv_branches WHERE expires_at > ?`,
      branch.client,
      now,
    )
    .toArray()[0] ?? { mine: 0, all: 0 };
  if (counts.mine >= MAX_BRANCHES_PER_CLIENT) {
    throw new DomainError(
      "branch_full",
      `this client has ${MAX_BRANCHES_PER_CLIENT} live branches on this prefix's shard; discard one (DELETE /branches/<id>) first`,
    );
  }
  if (counts.all >= MAX_BRANCHES_PER_SHARD) {
    throw new DomainError(
      "branch_full",
      `this prefix's shard holds ${MAX_BRANCHES_PER_SHARD} live branches; try again once some expire`,
    );
  }
  sql.exec(
    `INSERT INTO kv_branches
       (id, slot, prefix, client, state, seq, created_at, expires_at)
     VALUES (?, ?, ?, ?, 'open', 0, ?, ?)`,
    branch.id,
    slot,
    branch.prefix,
    branch.client,
    now,
    now + branch.ttlMs,
  );
  return viewOf(sql, rowOf(sql, branch.id) as BranchRow);
}

function entryRows(
  sql: SqlStorage,
  id: string,
  keys: readonly string[] | null,
): Map<string, EntryRow> {
  const rows =
    keys === null
      ? sql
          .exec<EntryRow>(
            `SELECT key, value, ttl_ms, base_version, version, outcome,
                    idempotency_key, fingerprint
             FROM kv_branch_keys WHERE branch = ? ORDER BY key`,
            id,
          )
          .toArray()
      : keys.flatMap((key) =>
          sql
            .exec<EntryRow>(
              `SELECT key, value, ttl_ms, base_version, version, outcome,
                      idempotency_key, fingerprint
               FROM kv_branch_keys WHERE branch = ? AND key = ?`,
              id,
              key,
            )
            .toArray(),
        );
  return new Map(rows.map((row) => [row.key, row]));
}

/** What a branch's own row reads as. */
function branchedItem(row: EntryRow): BranchItem {
  return row.value === null
    ? { key: row.key, value: null, version: null }
    : { key: row.key, value: row.value, version: row.version, branched: true };
}

/**
 * Reads keys through a branch: the branch's own writes, and the base as
 * it is now for every other key (one slot, one snapshot of it).
 * @throws DomainError as `readKeys`, `branch_not_found`, `branch_closed`
 *   once proposed, `invalid_request` for a key outside the branch.
 */
export function readBranch(
  sql: SqlStorage,
  id: string,
  client: string,
  keys: readonly string[],
  options: ReadOptions,
  maxKeys?: number,
): { readonly snapshot: number; readonly items: readonly BranchItem[] } {
  const row = requireBranch(sql, id, client, options.now, keys[0] ?? "");
  requireReadable(row);
  requireUnder(row, keys);
  const base = readKeys(sql, keys, null, options, maxKeys);
  const own = entryRows(sql, id, keys);
  return {
    snapshot: base.snapshot,
    items: base.items.map((item) => {
      const mine = own.get(item.key);
      return mine === undefined ? item : branchedItem(mine);
    }),
  };
}

/**
 * One page of a scan through a branch: the base's page, with the
 * branch's own keys in the range it covered put over it, in the order
 * SQLite keeps keys (compareKeys). A page can grow by the branch's keys
 * and is cut back to `limit`; `next` then continues after its last key.
 * @throws DomainError as `scanKeys`, and as {@link readBranch}.
 */
export function scanBranch(
  sql: SqlStorage,
  id: string,
  client: string,
  scan: {
    readonly prefix: string;
    readonly after: string | null;
    readonly limit: number;
    readonly withValues: boolean;
  },
  options: ReadOptions,
): BranchScanPage {
  const row = requireBranch(sql, id, client, options.now, scan.prefix);
  requireReadable(row);
  if (!scan.prefix.startsWith(row.prefix)) {
    throw new DomainError(
      "invalid_request",
      "a scan on a branch lists a prefix under the branch's own",
    );
  }
  const all = [...entryRows(sql, id, null).values()];
  // The base page is asked for as many more keys as the branch deleted,
  // so that a page the branch's deletes thin out still fills.
  const deletes = all.filter((entry) => entry.value === null).length;
  const page = scanKeys(
    sql,
    {
      ...scan,
      limit: Math.min(MAX_SCAN_LIMIT, scan.limit + deletes),
      snapshot: null,
    },
    options,
  );
  const upper = prefixUpperBound(scan.prefix);
  // The range the base page covered: after `after`, up to `next`.
  const covered = (key: string): boolean =>
    key.startsWith(scan.prefix) &&
    (scan.after === null || compareKeys(key, scan.after) > 0) &&
    (page.next === null || compareKeys(key, page.next) <= 0) &&
    (upper === null || compareKeys(key, upper) < 0);
  const own = all.filter((entry) => covered(entry.key));
  const merged = new Map<string, BranchItem>(
    page.items.map((item) => [item.key, item]),
  );
  for (const entry of own) {
    if (entry.value === null) {
      merged.delete(entry.key);
    } else {
      const item = branchedItem(entry);
      merged.set(entry.key, scan.withValues ? item : { ...item, value: null });
    }
  }
  const items = [...merged.values()].sort((a, b) => compareKeys(a.key, b.key));
  if (items.length > scan.limit) {
    const kept = items.slice(0, scan.limit);
    return {
      snapshot: page.snapshot,
      items: kept,
      next: (kept[kept.length - 1] as BranchItem).key,
    };
  }
  return { snapshot: page.snapshot, items, next: page.next };
}

/**
 * Writes one key on a branch. The condition is checked against what the
 * branch reads (its own write of the key, else the base now); the write
 * records the base version it was made over. A retry under the same
 * idempotency key, while that write is still the key's latest on the
 * branch, answers it again (`replayed`).
 * @throws DomainError `precondition_failed`, `idempotency_conflict`,
 *   `branch_full` past MAX_BRANCH_KEYS keys, `branch_closed`, and as
 *   {@link readBranch}.
 */
export function writeBranch(
  sql: SqlStorage,
  id: string,
  client: string,
  write: BranchWrite,
  idempotencyKey: string,
  fingerprint: string,
  options: ReadOptions,
): BranchWriteOutcome {
  validateKey(write.key);
  const row = requireBranch(sql, id, client, options.now, write.key);
  requireUnder(row, [write.key]);
  const mine = entryRows(sql, id, [write.key]).get(write.key);
  if (mine !== undefined && mine.idempotency_key === idempotencyKey) {
    if (mine.fingerprint !== fingerprint) {
      throw new DomainError(
        "idempotency_conflict",
        "this Idempotency-Key was used for a different write",
      );
    }
    return {
      key: write.key,
      outcome: mine.outcome,
      version: mine.version,
      replayed: true,
    };
  }
  requireOpen(row);
  const [base] = readKeys(sql, [write.key], null, options).items as [KvItem];
  const seen: number | null =
    mine === undefined
      ? base.version
      : mine.value === null
        ? null
        : mine.version;
  if (
    (write.condition.kind === "absent" && seen !== null) ||
    (write.condition.kind === "version" && seen !== write.condition.version)
  ) {
    throw new DomainError(
      "precondition_failed",
      "the key is not at the version the condition names, on this branch",
    );
  }
  if (mine === undefined && keyCount(sql, id) >= MAX_BRANCH_KEYS) {
    throw new DomainError(
      "branch_full",
      `a branch writes at most ${MAX_BRANCH_KEYS} keys, what one change set can stage`,
    );
  }
  const version = row.seq + 1;
  const outcome: BranchWriteOutcome["outcome"] =
    write.value === null
      ? seen === null
        ? "absent"
        : "deleted"
      : seen === null
        ? "created"
        : "updated";
  sql.exec("UPDATE kv_branches SET seq = ? WHERE id = ?", version, id);
  sql.exec(
    `INSERT INTO kv_branch_keys
       (branch, key, value, ttl_ms, base_version, version, outcome,
        idempotency_key, fingerprint)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (branch, key) DO UPDATE SET
       value = excluded.value, ttl_ms = excluded.ttl_ms,
       base_version = excluded.base_version, version = excluded.version,
       outcome = excluded.outcome, idempotency_key = excluded.idempotency_key,
       fingerprint = excluded.fingerprint`,
    id,
    write.key,
    write.value,
    write.ttlMs,
    base.version,
    version,
    outcome,
    idempotencyKey,
    fingerprint,
  );
  return { key: write.key, outcome, version, replayed: false };
}

/** The branch, what it wrote and the base's items of those keys now. */
function contentsOf(
  sql: SqlStorage,
  row: BranchRow,
  options: ReadOptions,
): BranchContents {
  const entries = [...entryRows(sql, row.id, null).values()].map(
    (entry): BranchEntry => ({
      key: entry.key,
      value: entry.value,
      ttlMs: entry.ttl_ms,
      baseVersion: entry.base_version,
      version: entry.version,
    }),
  );
  const base =
    entries.length === 0
      ? []
      : readKeys(
          sql,
          entries.map((entry) => entry.key),
          null,
          options,
        ).items;
  return { branch: viewOf(sql, row), entries, base };
}

/**
 * What a branch wrote, for its diff.
 * @throws DomainError as {@link readBranch}.
 */
export function branchContents(
  sql: SqlStorage,
  id: string,
  client: string,
  prefix: string,
  options: ReadOptions,
): BranchContents {
  const row = requireBranch(sql, id, client, options.now, prefix, prefix);
  return contentsOf(sql, row, options);
}

/**
 * Closes a branch to writes for its proposal under `proposalKey`, and
 * answers what it wrote: the change set is built from exactly this.
 * Repeated with the same key, it answers the same (or, once proposed,
 * the change set's id); with another key while one runs, it refuses.
 * @throws DomainError `branch_closed` for another proposal's key, and as
 *   {@link readBranch}.
 */
export function freezeBranch(
  sql: SqlStorage,
  id: string,
  client: string,
  prefix: string,
  proposalKey: string,
  options: ReadOptions,
): BranchContents {
  const row = requireBranch(sql, id, client, options.now, prefix, prefix);
  if (row.state === "open") {
    sql.exec(
      "UPDATE kv_branches SET state = 'proposing', proposal_key = ? WHERE id = ?",
      proposalKey,
      id,
    );
    return contentsOf(sql, rowOf(sql, id) as BranchRow, options);
  }
  if (row.proposal_key !== proposalKey) {
    throw new DomainError(
      "branch_closed",
      "the branch is already proposed (or being proposed) under another Idempotency-Key",
    );
  }
  return row.state === "proposed"
    ? { branch: viewOf(sql, row), entries: [], base: [] }
    : contentsOf(sql, row, options);
}

/**
 * Opens a branch again after its proposal was refused (a conflict, a
 * schema violation): only the proposal that closed it can. Idempotent.
 */
export function reopenBranch(
  sql: SqlStorage,
  id: string,
  client: string,
  prefix: string,
  proposalKey: string,
): boolean {
  requireOwned(sql, prefixSlot(prefix), [prefix]);
  return (
    sql
      .exec(
        `UPDATE kv_branches SET state = 'open', proposal_key = NULL
         WHERE id = ? AND client = ? AND state = 'proposing' AND proposal_key = ?
         RETURNING id`,
        id,
        client,
        proposalKey,
      )
      .toArray().length > 0
  );
}

/**
 * Records the change set a branch was proposed as, and deletes what it
 * wrote: the change set holds it now. Idempotent.
 * @throws DomainError `branch_not_found` when the branch is gone.
 */
export function markProposed(
  sql: SqlStorage,
  id: string,
  client: string,
  prefix: string,
  proposalKey: string,
  changeset: string,
  now: number,
): BranchView {
  const row = requireBranch(sql, id, client, now, prefix, prefix);
  if (row.proposal_key !== proposalKey || row.state === "open") {
    throw new DomainError(
      "branch_closed",
      "the branch is not being proposed under this Idempotency-Key",
    );
  }
  if (row.state === "proposing") {
    sql.exec(
      "UPDATE kv_branches SET state = 'proposed', changeset = ? WHERE id = ?",
      changeset,
      id,
    );
    sql.exec("DELETE FROM kv_branch_keys WHERE branch = ?", id);
  }
  return viewOf(sql, rowOf(sql, id) as BranchRow);
}

/**
 * Deletes a branch and everything it wrote. Idempotent: a branch that
 * is gone answers false.
 * @throws DomainError `stale_map` or `slot_migrating` when the prefix's
 *   slot is not served here.
 */
export function discardBranch(
  sql: SqlStorage,
  id: string,
  client: string,
  prefix: string,
  now: number,
): boolean {
  const row = rowOf(sql, id);
  if (
    row === null ||
    row.client !== client ||
    row.prefix !== prefix ||
    row.expires_at <= now
  ) {
    requireOwned(sql, prefixSlot(prefix), [prefix]);
    return false;
  }
  requireOwned(sql, row.slot, [row.prefix]);
  deleteBranch(sql, id);
  return true;
}

function deleteBranch(sql: SqlStorage, id: string): void {
  sql.exec("DELETE FROM kv_branch_keys WHERE branch = ?", id);
  sql.exec("DELETE FROM kv_branches WHERE id = ?", id);
}

/** Deletes up to `limit` expired branches; answers how many. */
export function sweepBranches(
  sql: SqlStorage,
  now: number,
  limit: number,
): number {
  const due = sql
    .exec<{ id: string }>(
      "SELECT id FROM kv_branches WHERE expires_at <= ? ORDER BY expires_at LIMIT ?",
      now,
      limit,
    )
    .toArray();
  for (const { id } of due) {
    deleteBranch(sql, id);
  }
  return due.length;
}

/** When the next branch expires; null when there is none. */
export function nextBranchExpiry(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{
        at: number | null;
      }>("SELECT MIN(expires_at) AS at FROM kv_branches")
      .toArray()[0]?.at ?? null
  );
}

/**
 * Deletes the branches of a slot this shard gives up (slot-data.ts
 * purgeSlot): a branch does not follow its slot.
 */
export function dropBranchesOfSlot(sql: SqlStorage, slot: number): void {
  sql.exec(
    "DELETE FROM kv_branch_keys WHERE branch IN (SELECT id FROM kv_branches WHERE slot = ?)",
    slot,
  );
  sql.exec("DELETE FROM kv_branches WHERE slot = ?", slot);
}

/**
 * Deletes the branches of a slot whose prefix lies in a carved range
 * (slot-data.ts purgeRange). A branch's prefix has a whole hash tag and a
 * placement's none, so a carve takes a branch's whole range or none of it.
 */
export function dropBranchesInRange(
  sql: SqlStorage,
  slot: number,
  range: { readonly from: string; readonly to: string | null },
): void {
  sql.exec(
    `DELETE FROM kv_branch_keys WHERE branch IN (
       SELECT id FROM kv_branches
       WHERE slot = ? AND prefix >= ? AND (? IS NULL OR prefix < ?))`,
    slot,
    range.from,
    range.to,
    range.to,
  );
  sql.exec(
    `DELETE FROM kv_branches
     WHERE slot = ? AND prefix >= ? AND (? IS NULL OR prefix < ?)`,
    slot,
    range.from,
    range.to,
    range.to,
  );
}
