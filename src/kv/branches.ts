/**
 * Branches: copy-on-write overlays of a key prefix, where an agent tries
 * changes out before a person decides on them (THREAT-MODEL.md, I65-I69).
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
 *    and the BASE version the branch's first write of it was made over
 *    (null: absent then).
 *
 * The base is read live: a key the branch has not written reads as the
 * base does now. The first write of a key records the base version it
 * was made over, and later writes of it keep that version: proposing the
 * branch stages a change set (coordinator/changesets.ts) that requires
 * every key to still be at it, so a base write made since the branch
 * first wrote a key is never overwritten: it is refused at the proposal
 * (`transaction_conflict`) or, if it lands after, at the approval
 * (`conflicted`). Only an explicit rebase moves it: a write conditioned
 * on the base's version (`If-Match: "<n>"`), which says the writer saw
 * the base as it is now. specs/branches.spock models it.
 *
 * Nothing here writes the base: this module's SQL writes its own two
 * tables and nothing else, and no other module writes them (semguard
 * `branch-tables-confined`). The tables carry no change-log triggers, so
 * a branch write is never in the change feed, a backup, the export, the
 * search index or the push: a branch is scratch space, never backed up.
 * It follows its slot on a move and a carve: the frozen pass of the move
 * (slot-data.ts) copies its rows, `exportBranches` and `importBranches`,
 * while the freeze refuses every request on it (`requireOwned`), and the
 * base versions it recorded mean the same on the target, which continues
 * the slot's sequence. A promotion or a restore drops it (the copy is
 * restored from R2, which never held it): `dropBranchesOfSlot` counts
 * the live ones it drops, and the branch then answers
 * `branch_not_found`.
 *
 * Every function is synchronous, for `transactionSync`: no await here.
 * The clock is used only for expiry, never to order anything.
 */

import {
  bindingOf,
  rowStandsFor,
  SAME_CLIENT_SQL,
  sameClientSqlParams,
  type ClientBinding,
} from "../core/client-id";
import { DomainError } from "../core/errors";
import type { Migration } from "../core/migrations";
import { validateKey } from "../core/validation";
import { requireOwned } from "../slots/ownership";
import { slotOf } from "../slots/partition";
import {
  compareKeys,
  CLIENT_KEY_RETENTION_MS,
  holdAbsent,
  importAbsentHold,
  MAX_ABSENT_HOLD_MS,
  MAX_SCAN_LIMIT,
  MAX_TXN_WRITES,
  prefixSlot,
  prefixUpperBound,
  readKeys,
  scanKeys,
  standingHold,
  writtenSince,
  type AbsentHold,
  type KvItem,
  type ReadOptions,
} from "./kv";

/** Request header naming the branch a key-value request reads and writes. */
export const BRANCH_HEADER = "x-stratadb-branch";

/** A branch id: "br_" and 24 random hex digits. */
export const BRANCH_ID_PATTERN = /^br_[0-9a-f]{24}$/;

/** Most keys one branch writes: what one change set can stage. */
export const MAX_BRANCH_KEYS = MAX_TXN_WRITES;
/**
 * Most open (or being proposed) branches one client keeps on one shard:
 * what bounds the values a client keeps there (8 x 16 x 64 KiB). There is
 * no cap shared by every client, so that one client cannot fill a shard
 * for the others: the operator, who creates clients, bounds the total.
 */
export const MAX_BRANCHES_PER_CLIENT = 8;
/**
 * Most live branches of one client on one shard, proposed ones included:
 * a proposed branch keeps no values, only its change set's id, until it
 * expires.
 */
export const MAX_LIVE_BRANCHES_PER_CLIENT = 64;
/**
 * How long a branch being proposed outlives its expiry: it is neither
 * discarded nor swept while its proposal may have staged a change set,
 * so that the same request again finds it; past this, it is swept.
 */
export const PROPOSING_GRACE_MS = 60 * 60 * 1_000;
/** How long a branch lives when the request names no time, in seconds. */
export const DEFAULT_BRANCH_TTL_SECONDS = 24 * 60 * 60;
export const MIN_BRANCH_TTL_SECONDS = 60;
export const MAX_BRANCH_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Most expired branches one alarm run deletes. */
export const BRANCH_SWEEP_BATCH = 64;

/** Where a branch stands. */
export type BranchState = "open" | "proposing" | "proposed";

/** Shard migration 35: the branch tables. */
export const BRANCHES_MIGRATION_STATEMENTS: Migration["statements"] = [
  // Not shard data: no change-log triggers, never backed up; moved with
  // a slot by its frozen pass (see the module comment).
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

/**
 * Shard migration 37: which branch a client's `Idempotency-Key` made, so
 * that the same request sent again answers that branch, and the same key
 * on another request (another prefix or time to live) is refused. Expand
 * only: a new table, which code from before never reads. Not shard data
 * (no change-log triggers, never backed up) and not moved with a slot: a
 * request sent again after its branch's slot moved makes a new branch,
 * as one with no key does. A row is kept CLIENT_KEY_RETENTION_MS past its
 * branch's latest end, so that a key whose branch is gone is refused, not
 * taken for a new branch; deleted by the next keyed request's insert or
 * the branch alarm's sweep, or with its slot (dropBranchesOfSlot, from slot-data.ts purgeSlot).
 */
export const BRANCH_REQUESTS_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE kv_branch_requests (
     slot INTEGER NOT NULL,
     client TEXT NOT NULL,
     idempotency_key TEXT NOT NULL,
     fingerprint TEXT NOT NULL,
     branch TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     PRIMARY KEY (slot, client, idempotency_key)
   ) WITHOUT ROWID`,
  "CREATE INDEX kv_branch_requests_by_expiry ON kv_branch_requests (expires_at)",
];

/**
 * Shard migration 39: the slot sequence a branch's first write of a key
 * read the base absent at (or its last rebase onto absent), so that the
 * proposal requires the key never written since, not merely absent again
 * (an ABA: created and deleted on the base meanwhile). The key is held
 * from then on (kv.ts holdAbsent), so garbage collection keeps what
 * writtenSince needs. Expand only: a nullable column, which code from
 * before neither reads nor writes; a row it writes has none, and its
 * proposal then requires the key absent since the freeze, as before.
 */
export const BRANCH_BASE_SEQ_MIGRATION_STATEMENTS: Migration["statements"] = [
  "ALTER TABLE kv_branch_keys ADD COLUMN base_seq INTEGER",
];

/**
 * Shard migration 42: the creation time of the client record a branch
 * and a keyed branch request were made for, so a client deleted and
 * created again under the name (another principal) neither reaches the
 * old one's branches nor replays its requests, nor is counted against its
 * caps (found by the security audit). Expand only: nullable columns,
 * which code from before neither reads nor writes; a row without one (or
 * a caller that names none: `API_TOKEN`, a Worker from before) is bound to
 * the name alone, as before.
 */
export const BRANCH_CLIENT_CREATED_MIGRATION_STATEMENTS: Migration["statements"] =
  [
    "ALTER TABLE kv_branches ADD COLUMN client_created_at INTEGER",
    "ALTER TABLE kv_branch_requests ADD COLUMN client_created_at INTEGER",
  ];

/**
 * Shard migration 43: the id (src/core/client-id.ts) of the client a
 * branch and a keyed branch request were made for, beside its creation
 * time (migration 42), so that a client deleted and created again in the
 * same millisecond is still another principal. Expand only: nullable
 * columns, which code from before neither reads nor writes; a row without
 * one (made before, or by the release before during a rollback) is bound
 * by its creation time, as before (client-id.ts `sameClient`), and a row
 * with neither to the name alone. `client_created_at` is still written,
 * for the release before.
 */
export const BRANCH_CLIENT_ID_MIGRATION_STATEMENTS: Migration["statements"] = [
  "ALTER TABLE kv_branches ADD COLUMN client_id TEXT",
  "ALTER TABLE kv_branch_requests ADD COLUMN client_id TEXT",
];

/** A caller that recorded nothing of a client: the name alone decides. */
const NO_CALLER: ClientBinding = { id: null, createdAt: null };

/**
 * Whether a row names another principal than `client` as the caller
 * recorded it (client-id.ts `rowStandsFor`, which SAME_CLIENT_SQL
 * repeats in SQL).
 */
function otherPrincipal(
  row: {
    readonly client: string;
    readonly client_id: string | null;
    readonly client_created_at: number | null;
  },
  client: string,
  caller: ClientBinding,
): boolean {
  return (
    row.client !== client ||
    !rowStandsFor(bindingOf(row.client_id, row.client_created_at), caller)
  );
}

/** Expired request records a keyed branch request deletes, at most. */
const REQUEST_GC_BATCH = 16;

/**
 * Deletes up to `limit` idempotency records past their time: by the next
 * keyed request, and by the alarm's sweep (sweepBranches), which is armed
 * for them too (nextBranchExpiry), so none is left on a shard no keyed
 * request reaches again.
 */
function dropExpiredRequests(
  sql: SqlStorage,
  now: number,
  limit: number,
): void {
  sql.exec(
    `DELETE FROM kv_branch_requests
     WHERE (slot, client, idempotency_key) IN (
       SELECT slot, client, idempotency_key FROM kv_branch_requests
       WHERE expires_at <= ? ORDER BY expires_at LIMIT ?)`,
    now,
    limit,
  );
}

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
  /**
   * The base version its first write (or last rebase) was made over;
   * null: absent then. What the proposal requires.
   */
  readonly baseVersion: number | null;
  /**
   * For a key absent then: the slot sequence it was read absent at, held
   * from then on. The proposal requires it never written since. Absent:
   * a row written before migration 39, or by an older shard.
   */
  readonly baseSeq?: number;
  /**
   * The key is absent on the base now but was written there after
   * `baseSeq` (created and deleted again, or garbage collection passed
   * it): the base changed under the branch, as a new version would.
   */
  readonly baseWritten?: true;
  /** The branch's own version of it. */
  readonly version: number;
}

/** A branch with what it wrote and the base's items of those keys now. */
export interface BranchContents {
  readonly branch: BranchView;
  readonly entries: readonly BranchEntry[];
  /** The base's latest item of each entry's key, in the same order. */
  readonly base: readonly KvItem[];
  /**
   * The slot sequence `base` was read at, when a freeze held its absent
   * keys there (kv.ts holdAbsent): the proposal's `since` for them.
   */
  readonly snapshot?: number;
}

/** An item read through a branch: `branched` when it is the branch's. */
export type BranchItem = KvItem & { readonly branched?: true };

/** One page of a scan through a branch. */
export interface BranchScanPage {
  readonly snapshot: number;
  readonly items: readonly BranchItem[];
  readonly next: string | null;
}

/**
 * A write condition on a branch. `version` names the BASE's version
 * (`If-Match: "<n>"`), checked against the base now, and rebases the key:
 * the proposal will require that version. `branchVersion` names the
 * branch's own version of a key it wrote (`If-Match: "b<n>"`).
 */
export type BranchCondition =
  | { readonly kind: "any" }
  | { readonly kind: "absent" }
  | { readonly kind: "version"; readonly version: number }
  | { readonly kind: "branchVersion"; readonly version: number };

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
  /** Since shard migration 42; null before. */
  client_created_at: number | null;
  /** Since shard migration 43; null before. */
  client_id: string | null;
};

type EntryRow = {
  key: string;
  value: string | null;
  ttl_ms: number | null;
  base_version: number | null;
  base_seq: number | null;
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
    "no such branch: it never existed, is another client's, was discarded, expired, or was dropped by a promotion or a restore",
  );
}

function rowOf(sql: SqlStorage, id: string): BranchRow | null {
  return (
    sql
      .exec<BranchRow>(
        `SELECT id, slot, prefix, client, state, seq, created_at, expires_at,
                proposal_key, changeset, client_created_at, client_id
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
  caller: ClientBinding = NO_CALLER,
): BranchRow {
  const row = rowOf(sql, id);
  if (row === null) {
    // The caller's map may be out of date, and the branch on another
    // shard: `stale_map` (routed again) before "no such branch".
    requireOwned(sql, slotOf(routedBy), [routedBy]);
    throw notFound();
  }
  if (
    otherPrincipal(row, client, caller) ||
    expiresAt(row) <= now ||
    (prefix !== null && row.prefix !== prefix)
  ) {
    throw notFound();
  }
  requireOwned(sql, row.slot, [row.prefix]);
  return row;
}

/** When a branch is gone: a proposing one, after a grace period. */
function expiresAt(row: BranchRow): number {
  return row.state === "proposing"
    ? row.expires_at + PROPOSING_GRACE_MS
    : row.expires_at;
}

/**
 * Until when a key the branch read absent is held (kv.ts holdAbsent):
 * the branch's end, a proposal's grace included. The freeze holds it
 * longer, for as long as its change set may wait (holdProposed).
 */
function holdUntil(row: BranchRow): number {
  return row.expires_at + PROPOSING_GRACE_MS;
}

/** The same, in SQL, over kv_branches' columns. */
// 3600000 is PROPOSING_GRACE_MS, written out: SQL text is made of
// literals only (semguard sql-text-from-constants); the branches tests
// check the two agree.
export const EXPIRES_AT_SQL =
  "(CASE state WHEN 'proposing' THEN expires_at + 3600000 ELSE expires_at END)";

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

/** A branch just made, or answered again (`replayed`). */
export interface CreatedBranch extends BranchView {
  /** It was made by an earlier request with the same Idempotency-Key. */
  readonly replayed?: boolean;
}

/**
 * Makes a branch, or answers the one made under the same id (the
 * router's retry of this request). With an `idempotencyKey` (the
 * client's, in its stored form), the branch an earlier request with the
 * same key made is answered instead (`replayed`), as long as its
 * `fingerprint` (prefix and time to live) is the same and the branch is
 * still there; `idempotency_conflict` otherwise. Each branch made has
 * the id it was asked under, random, so a key never names two branches.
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
    /** The client's Idempotency-Key, stored form; absent: none sent. */
    readonly idempotencyKey?: string;
    /** What the request asked for (prefix, time to live). */
    readonly fingerprint?: string;
    /** The client record's id (client-id.ts); null or absent for none known. */
    readonly clientId?: string | null;
    /** The client record's creation time; null or absent for none known. */
    readonly clientCreatedAt?: number | null;
  },
  now: number,
): CreatedBranch {
  // Both are written (the creation time for the release before ids); a
  // row is compared with the caller by id where both have one, else by
  // creation time (a Worker from before ids sends none).
  const createdAt = branch.clientCreatedAt ?? null;
  const caller = bindingOf(branch.clientId, createdAt);
  validateBranchId(branch.id);
  const slot = prefixSlot(branch.prefix);
  requireOwned(sql, slot, [branch.prefix]);
  const keyed =
    branch.idempotencyKey === undefined
      ? null
      : {
          key: branch.idempotencyKey,
          fingerprint: branch.fingerprint ?? branch.prefix,
        };
  const asked =
    keyed === null
      ? null
      : (sql
          .exec<{ fingerprint: string; branch: string }>(
            `SELECT fingerprint, branch FROM kv_branch_requests
             WHERE slot = ? AND client = ? AND idempotency_key = ?
               AND expires_at > ? AND ${SAME_CLIENT_SQL}`,
            slot,
            branch.client,
            keyed.key,
            now,
            ...sameClientSqlParams(caller),
          )
          .toArray()[0] ?? null);
  if (asked !== null && asked.fingerprint !== keyed?.fingerprint) {
    throw new DomainError(
      "idempotency_conflict",
      "this Idempotency-Key was used to make another branch (another prefix or ttlSeconds); send this request with a new Idempotency-Key",
    );
  }
  const id = asked?.branch ?? branch.id;
  const existing = rowOf(sql, id);
  if (existing !== null && !otherPrincipal(existing, branch.client, caller)) {
    if (expiresAt(existing) > now) {
      // The router's retry of this same request is not a replay.
      return id === branch.id
        ? viewOf(sql, existing)
        : { ...viewOf(sql, existing), replayed: true };
    }
  }
  if (asked !== null || existing !== null) {
    throw new DomainError(
      "idempotency_conflict",
      asked !== null
        ? "the branch this Idempotency-Key made is gone (discarded or expired); send the request with a new Idempotency-Key"
        : "that branch id is taken; send the request again for a new one",
    );
  }
  const counts = sql
    .exec<{ open: number; live: number }>(
      `SELECT COALESCE(SUM(state <> 'proposed'), 0) AS open, COUNT(*) AS live
       FROM kv_branches
       WHERE client = ? AND ${EXPIRES_AT_SQL} > ? AND ${SAME_CLIENT_SQL}`,
      branch.client,
      now,
      ...sameClientSqlParams(caller),
    )
    .toArray()[0] ?? { open: 0, live: 0 };
  if (counts.open >= MAX_BRANCHES_PER_CLIENT) {
    throw new DomainError(
      "branch_full",
      `this client has ${MAX_BRANCHES_PER_CLIENT} branches not yet proposed on this prefix's shard; propose or discard one (DELETE /branches/<id>) first`,
    );
  }
  if (counts.live >= MAX_LIVE_BRANCHES_PER_CLIENT) {
    throw new DomainError(
      "branch_full",
      `this client keeps ${MAX_LIVE_BRANCHES_PER_CLIENT} branches on this prefix's shard, proposed ones included; discard proposed ones it no longer follows`,
    );
  }
  sql.exec(
    `INSERT INTO kv_branches
       (id, slot, prefix, client, state, seq, created_at, expires_at,
        client_created_at, client_id)
     VALUES (?, ?, ?, ?, 'open', 0, ?, ?, ?, ?)`,
    branch.id,
    slot,
    branch.prefix,
    branch.client,
    now,
    now + branch.ttlMs,
    createdAt,
    caller.id,
  );
  if (keyed !== null) {
    dropExpiredRequests(sql, now, REQUEST_GC_BATCH);
    // Kept past the branch's latest end (a proposal's grace included).
    sql.exec(
      `INSERT OR REPLACE INTO kv_branch_requests
         (slot, client, idempotency_key, fingerprint, branch, expires_at,
          client_created_at, client_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      slot,
      branch.client,
      keyed.key,
      keyed.fingerprint,
      branch.id,
      now + branch.ttlMs + PROPOSING_GRACE_MS + CLIENT_KEY_RETENTION_MS,
      createdAt,
      caller.id,
    );
  }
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
            `SELECT key, value, ttl_ms, base_version, base_seq, version, outcome,
                    idempotency_key, fingerprint
             FROM kv_branch_keys WHERE branch = ? ORDER BY key`,
            id,
          )
          .toArray()
      : keys.flatMap((key) =>
          sql
            .exec<EntryRow>(
              `SELECT key, value, ttl_ms, base_version, base_seq, version, outcome,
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
  caller: ClientBinding = NO_CALLER,
): { readonly snapshot: number; readonly items: readonly BranchItem[] } {
  const row = requireBranch(
    sql,
    id,
    client,
    options.now,
    keys[0] ?? "",
    null,
    caller,
  );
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
  caller: ClientBinding = NO_CALLER,
): BranchScanPage {
  const row = requireBranch(
    sql,
    id,
    client,
    options.now,
    scan.prefix,
    null,
    caller,
  );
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
  caller: ClientBinding = NO_CALLER,
): BranchWriteOutcome {
  validateKey(write.key);
  const row = requireBranch(
    sql,
    id,
    client,
    options.now,
    write.key,
    null,
    caller,
  );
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
  const read = readKeys(sql, [write.key], null, options);
  const [base] = read.items as [KvItem];
  // What the branch reads of the key: its own write, else the base now.
  const exists =
    mine === undefined ? base.version !== null : mine.value !== null;
  const condition = write.condition;
  if (
    (condition.kind === "absent" && exists) ||
    (condition.kind === "version" && base.version !== condition.version) ||
    (condition.kind === "branchVersion" &&
      (mine === undefined ||
        mine.value === null ||
        mine.version !== condition.version))
  ) {
    throw new DomainError(
      "precondition_failed",
      condition.kind === "version"
        ? "the base is not at the version If-Match names: read the key without the branch for its version now"
        : "the key is not at the version the condition names, on this branch",
    );
  }
  // The base version the proposal will require: the one the first write
  // of the key was made over, kept by later writes, so that a base write
  // in between is never overwritten without being seen; a write
  // conditioned on the base's version now rebases the key onto it.
  //
  // A key read absent is required never written since that read, not
  // merely absent again (an ABA: created and deleted on the base in
  // between): its sequence is kept with it, and the key held from then
  // on, so that garbage collection keeps what writtenSince needs. A
  // write conditioned absent (If-None-Match: *) that finds the base
  // absent too rebases the key onto the base as it is now.
  const rebase =
    condition.kind === "version" ||
    (condition.kind === "absent" && base.version === null);
  const baseVersion =
    mine === undefined || rebase ? base.version : mine.base_version;
  const baseSeq =
    baseVersion !== null
      ? null
      : mine === undefined || rebase
        ? read.snapshot
        : mine.base_seq;
  if (mine === undefined && keyCount(sql, id) >= MAX_BRANCH_KEYS) {
    throw new DomainError(
      "branch_full",
      `a branch writes at most ${MAX_BRANCH_KEYS} keys, what one change set can stage`,
    );
  }
  const version = row.seq + 1;
  const outcome: BranchWriteOutcome["outcome"] =
    write.value === null
      ? exists
        ? "deleted"
        : "absent"
      : exists
        ? "updated"
        : "created";
  sql.exec("UPDATE kv_branches SET seq = ? WHERE id = ?", version, id);
  if (baseSeq !== null && baseSeq !== mine?.base_seq) {
    holdAbsent(
      sql,
      row.slot,
      [write.key],
      baseSeq,
      holdUntil(row),
      options.now,
    );
  }
  sql.exec(
    `INSERT INTO kv_branch_keys
       (branch, key, value, ttl_ms, base_version, base_seq, version, outcome,
        idempotency_key, fingerprint)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (branch, key) DO UPDATE SET
       value = excluded.value, ttl_ms = excluded.ttl_ms,
       base_version = excluded.base_version, base_seq = excluded.base_seq,
       version = excluded.version,
       outcome = excluded.outcome, idempotency_key = excluded.idempotency_key,
       fingerprint = excluded.fingerprint`,
    id,
    write.key,
    write.value,
    write.ttlMs,
    baseVersion,
    baseSeq,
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
  const rows = [...entryRows(sql, row.id, null).values()];
  if (rows.length === 0) {
    return { branch: viewOf(sql, row), entries: [], base: [] };
  }
  const read = readKeys(
    sql,
    rows.map((entry) => entry.key),
    null,
    options,
  );
  const entries = rows.map((entry, index): BranchEntry => {
    const seq = entry.base_version === null ? entry.base_seq : null;
    // A delete of a key the base does not have changes nothing (the
    // proposal leaves it out), whatever happened to the key meanwhile.
    const written =
      seq !== null &&
      entry.value !== null &&
      read.items[index]?.version === null &&
      writtenSince(sql, entry.key, seq, options.now);
    return {
      key: entry.key,
      value: entry.value,
      ttlMs: entry.ttl_ms,
      baseVersion: entry.base_version,
      ...(seq === null ? {} : { baseSeq: seq }),
      ...(written ? { baseWritten: true as const } : {}),
      version: entry.version,
    };
  });
  return {
    branch: viewOf(sql, row),
    entries,
    base: read.items,
    snapshot: read.snapshot,
  };
}

/**
 * Holds the keys a frozen branch's proposal would stage as absent (kv.ts
 * holdAbsent), at the snapshot its base was read at, for as long as the
 * longest change set may wait: its commit then requires them never
 * written since the freeze (KvRead.since).
 */
function holdProposed(
  sql: SqlStorage,
  contents: BranchContents,
  now: number,
): void {
  const snapshot = contents.snapshot;
  if (snapshot === undefined) {
    return;
  }
  contents.entries.forEach((entry, index) => {
    if (entry.baseVersion === null && contents.base[index]?.version === null) {
      // From the sequence its first write read it absent at (held since,
      // writeBranch), else, for a row from before that, the freeze's.
      holdAbsent(
        sql,
        slotOf(entry.key),
        [entry.key],
        entry.baseSeq ?? snapshot,
        now + MAX_ABSENT_HOLD_MS,
        now,
      );
    }
  });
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
  caller: ClientBinding = NO_CALLER,
): BranchContents {
  const row = requireBranch(
    sql,
    id,
    client,
    options.now,
    prefix,
    prefix,
    caller,
  );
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
  caller: ClientBinding = NO_CALLER,
): BranchContents {
  const row = requireBranch(
    sql,
    id,
    client,
    options.now,
    prefix,
    prefix,
    caller,
  );
  if (row.state === "open") {
    sql.exec(
      "UPDATE kv_branches SET state = 'proposing', proposal_key = ? WHERE id = ?",
      proposalKey,
      id,
    );
    const contents = contentsOf(sql, rowOf(sql, id) as BranchRow, options);
    holdProposed(sql, contents, options.now);
    return contents;
  }
  if (row.proposal_key !== proposalKey) {
    throw new DomainError(
      "branch_closed",
      "the branch is already proposed (or being proposed) under another Idempotency-Key",
    );
  }
  if (row.state === "proposed") {
    return { branch: viewOf(sql, row), entries: [], base: [] };
  }
  const contents = contentsOf(sql, row, options);
  holdProposed(sql, contents, options.now);
  return contents;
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
  caller: ClientBinding = NO_CALLER,
): boolean {
  requireOwned(sql, prefixSlot(prefix), [prefix]);
  return (
    sql
      .exec(
        `UPDATE kv_branches SET state = 'open', proposal_key = NULL
         WHERE id = ? AND client = ? AND state = 'proposing' AND proposal_key = ?
           AND ${SAME_CLIENT_SQL}
         RETURNING id`,
        id,
        client,
        proposalKey,
        ...sameClientSqlParams(caller),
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
  caller: ClientBinding = NO_CALLER,
): BranchView {
  const row = requireBranch(sql, id, client, now, prefix, prefix, caller);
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
  unstaged?: string,
  caller: ClientBinding = NO_CALLER,
): boolean {
  const row = rowOf(sql, id);
  if (
    row === null ||
    otherPrincipal(row, client, caller) ||
    row.prefix !== prefix ||
    expiresAt(row) <= now
  ) {
    requireOwned(sql, prefixSlot(prefix), [prefix]);
    return false;
  }
  requireOwned(sql, row.slot, [row.prefix]);
  if (
    row.state === "proposing" &&
    (unstaged === undefined || unstaged !== row.proposal_key)
  ) {
    // Its proposal may have staged a change set: the same request again
    // finishes it (or opens the branch again), and only then can it go,
    // unless the Worker found nothing staged under its proposal's key
    // (`unstaged`, routes/branches.ts deleteBranch).
    throw new DomainError(
      "branch_closed",
      "the branch is being proposed: send the proposal again with its Idempotency-Key to finish it, then discard the branch",
    );
  }
  deleteBranch(sql, id);
  return true;
}

function deleteBranch(sql: SqlStorage, id: string): void {
  sql.exec("DELETE FROM kv_branch_keys WHERE branch = ?", id);
  sql.exec("DELETE FROM kv_branches WHERE id = ?", id);
}

/**
 * The stored idempotency key of a branch's proposal while it is being
 * proposed; null otherwise (or for no such branch of `client`'s). For the
 * Worker's check that nothing was staged under it; never answered to a
 * client.
 */
export function proposingKey(
  sql: SqlStorage,
  id: string,
  client: string,
  prefix: string,
  now: number,
  caller: ClientBinding = NO_CALLER,
): string | null {
  const row = rowOf(sql, id);
  if (
    row === null ||
    otherPrincipal(row, client, caller) ||
    row.prefix !== prefix ||
    row.state !== "proposing" ||
    expiresAt(row) <= now
  ) {
    return null;
  }
  requireOwned(sql, row.slot, [row.prefix]);
  return row.proposal_key;
}

/**
 * Deletes up to `limit` expired branches; answers how many. A branch
 * being proposed is kept for PROPOSING_GRACE_MS past its expiry.
 */
export function sweepBranches(
  sql: SqlStorage,
  now: number,
  limit: number,
): number {
  const due = sql
    .exec<{ id: string }>(
      `SELECT id FROM kv_branches WHERE ${EXPIRES_AT_SQL} <= ?
       ORDER BY expires_at LIMIT ?`,
      now,
      limit,
    )
    .toArray();
  for (const { id } of due) {
    deleteBranch(sql, id);
  }
  dropExpiredRequests(sql, now, limit);
  return due.length;
}

/**
 * The earliest expiry of any branch, a proposing one's grace left out:
 * one step of the expiry index, so the alarm's check on a shard without
 * a branch due costs one statement. Never later than nextBranchExpiry.
 */
export function earliestBranchExpiry(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{
        at: number | null;
      }>(
        `SELECT MIN(at) AS at FROM (
           SELECT MIN(expires_at) AS at FROM kv_branches
           UNION ALL SELECT MIN(expires_at) FROM kv_branch_requests)`,
      )
      .toArray()[0]?.at ?? null
  );
}

/**
 * When the next branch is due to be swept, a proposing one's grace
 * included, or the next idempotency record (kv_branch_requests) to be
 * dropped; null when there is none. What the alarm is armed for.
 */
export function nextBranchExpiry(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{
        at: number | null;
      }>(
        `SELECT MIN(at) AS at FROM (
           SELECT MIN(${EXPIRES_AT_SQL}) AS at FROM kv_branches
           UNION ALL SELECT MIN(expires_at) FROM kv_branch_requests)`,
      )
      .toArray()[0]?.at ?? null
  );
}

/**
 * Deletes the branches of a slot this shard no longer serves
 * (slot-data.ts purgeSlot): the source's, once a move committed (its
 * frozen pass copied them), a target's leftovers of an import, and a
 * promotion's, whose copy, restored from R2, never had them. Answers how
 * many of them were live (not yet expired at `now`).
 */
export function dropBranchesOfSlot(
  sql: SqlStorage,
  slot: number,
  now: number,
): number {
  const live =
    sql
      .exec<{
        n: number;
      }>(
        `SELECT COUNT(*) AS n FROM kv_branches WHERE slot = ? AND ${EXPIRES_AT_SQL} > ?`,
        slot,
        now,
      )
      .toArray()[0]?.n ?? 0;
  sql.exec(
    "DELETE FROM kv_branch_keys WHERE branch IN (SELECT id FROM kv_branches WHERE slot = ?)",
    slot,
  );
  sql.exec("DELETE FROM kv_branches WHERE slot = ?", slot);
  sql.exec("DELETE FROM kv_branch_requests WHERE slot = ?", slot);
  return live;
}

/** A branch in transit with its slot: its row and every key it wrote. */
export interface BranchRecord {
  readonly id: string;
  readonly prefix: string;
  readonly client: string;
  readonly state: BranchState;
  readonly seq: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly proposalKey: string | null;
  readonly changeset: string | null;
  /** The client record's creation time; absent from an older shard. */
  readonly clientCreatedAt?: number | null;
  /** The client record's id (client-id.ts); absent from an older shard. */
  readonly clientId?: string | null;
  readonly keys: readonly {
    readonly key: string;
    readonly value: string | null;
    readonly ttlMs: number | null;
    readonly baseVersion: number | null;
    /** BranchEntry.baseSeq; absent from an older shard. */
    readonly baseSeq?: number;
    /**
     * The hold that keeps what was written to the key since `baseSeq`
     * (kv.ts holdAbsent). Absent when none stood, and from an older shard.
     */
    readonly hold?: AbsentHold;
    readonly version: number;
    readonly outcome: string;
    readonly idempotencyKey: string;
    readonly fingerprint: string;
  }[];
}

/** Whether `slot` holds a branch in `range`: one index step (kv_branches_by_slot). */
export function hasBranches(
  sql: SqlStorage,
  slot: number,
  range: { readonly from: string; readonly to: string | null },
): boolean {
  return (
    sql
      .exec(
        `SELECT 1 FROM kv_branches
         WHERE slot = ? AND prefix >= ? AND (? IS NULL OR prefix < ?)
         LIMIT 1`,
        slot,
        range.from,
        range.to,
        range.to,
      )
      .toArray().length > 0
  );
}

/**
 * A page of a slot's branches whose prefix is in `range`, after branch
 * `afterId`, whole branches up to about `maxBytes` (at least one): read
 * by the frozen pass of a move or a carve (slot-data.ts), while the
 * freeze refuses every request on them. `next`: the last id sent, or
 * null when there are no more.
 */
export function exportBranches(
  sql: SqlStorage,
  slot: number,
  range: { readonly from: string; readonly to: string | null },
  afterId: string,
  maxBytes: number,
  now: number,
): {
  readonly branches: readonly BranchRecord[];
  readonly next: string | null;
} {
  const branches: BranchRecord[] = [];
  let bytes = 0;
  for (const row of sql
    .exec<BranchRow>(
      `SELECT id, slot, prefix, client, state, seq, created_at, expires_at,
              proposal_key, changeset, client_created_at, client_id
       FROM kv_branches
       WHERE slot = ? AND id > ? AND prefix >= ? AND (? IS NULL OR prefix < ?)
       ORDER BY id`,
      slot,
      afterId,
      range.from,
      range.to,
      range.to,
    )
    .toArray()) {
    if (branches.length > 0 && bytes >= maxBytes) {
      return { branches, next: branches[branches.length - 1]?.id ?? null };
    }
    const keys = [...entryRows(sql, row.id, null).values()].map((entry) => {
      const hold =
        entry.base_seq === null
          ? null
          : standingHold(sql, entry.key, entry.base_seq, now);
      return {
        key: entry.key,
        value: entry.value,
        ttlMs: entry.ttl_ms,
        baseVersion: entry.base_version,
        ...(entry.base_seq === null ? {} : { baseSeq: entry.base_seq }),
        ...(hold === null ? {} : { hold }),
        version: entry.version,
        outcome: entry.outcome,
        idempotencyKey: entry.idempotency_key,
        fingerprint: entry.fingerprint,
      };
    });
    branches.push({
      id: row.id,
      prefix: row.prefix,
      client: row.client,
      state: row.state,
      seq: row.seq,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      proposalKey: row.proposal_key,
      changeset: row.changeset,
      clientCreatedAt: row.client_created_at,
      clientId: row.client_id,
      keys,
    });
    bytes += keys.reduce(
      (sum, entry) => sum + entry.key.length + (entry.value?.length ?? 0) + 64,
      256,
    );
  }
  return { branches, next: null };
}

/**
 * Stores branches a move or a carve brought (slot-data.ts importSlotPage),
 * replacing any of the same id: applying a page twice is harmless.
 */
export function importBranches(
  sql: SqlStorage,
  slot: number,
  branches: readonly BranchRecord[],
  now: number,
): void {
  for (const branch of branches) {
    sql.exec("DELETE FROM kv_branch_keys WHERE branch = ?", branch.id);
    sql.exec(
      `INSERT OR REPLACE INTO kv_branches
         (id, slot, prefix, client, state, seq, created_at, expires_at,
          proposal_key, changeset, client_created_at, client_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      branch.id,
      slot,
      branch.prefix,
      branch.client,
      branch.state,
      branch.seq,
      branch.createdAt,
      branch.expiresAt,
      branch.proposalKey,
      branch.changeset,
      branch.clientCreatedAt ?? null,
      bindingOf(branch.clientId, null).id,
    );
    for (const entry of branch.keys) {
      sql.exec(
        `INSERT INTO kv_branch_keys
           (branch, key, value, ttl_ms, base_version, base_seq, version,
            outcome, idempotency_key, fingerprint)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        branch.id,
        entry.key,
        entry.value,
        entry.ttlMs,
        entry.baseVersion,
        entry.baseSeq ?? null,
        entry.version,
        entry.outcome,
        entry.idempotencyKey,
        entry.fingerprint,
      );
    }
    // The source's holds of what this branch read absent stand here too
    // (kv.ts importAbsentHold), and are held on for the branch. From an
    // older source, which sends none, a key is held again when the slot's
    // floor still allows it; else its proposal is refused, not guessed.
    for (const entry of branch.keys) {
      if (entry.hold !== undefined) {
        importAbsentHold(sql, slot, entry.key, entry.hold, now);
      }
      if (entry.baseVersion === null && entry.baseSeq !== undefined) {
        holdAbsent(
          sql,
          slot,
          [entry.key],
          entry.baseSeq,
          branch.state === "proposing"
            ? now + MAX_ABSENT_HOLD_MS
            : branch.expiresAt + PROPOSING_GRACE_MS,
          now,
        );
      }
    }
  }
}

/**
 * Deletes the branches of a slot whose prefix lies in a carved range
 * (slot-data.ts purgeRange), once the carve committed: its frozen pass
 * copied them to the placement's shard. A branch's prefix has a whole
 * hash tag and a placement's none, so a carve takes a branch's whole
 * range or none of it.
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
