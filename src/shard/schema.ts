/**
 * The Shard's SQLite schema history, run by every Shard instance as it
 * starts (base.ts) and again after a restored copy is discarded.
 */

import { SNAPSHOT_PROGRESS_MIGRATION_STATEMENTS } from "../backup/backup";
import { FEED_CONFIG_MIGRATION_STATEMENTS } from "../backup/feeds";
import { PUSH_MIGRATION_STATEMENTS } from "../backup/push";
import { SEARCH_MIGRATION_STATEMENTS } from "../backup/search-index";
import {
  ATTRIBUTED_COLUMNS_AT_MIGRATION_30,
  CHANGELOG_MIGRATION_STATEMENTS,
  CHANGELOG_TXN_MIGRATION_STATEMENTS,
  RESTORE_REPLACED_AT_MIGRATION_STATEMENTS,
  RESTORE_STATE_MIGRATION_STATEMENTS,
  HOLDS_COLUMNS_AT_MIGRATION_6,
  KV_COMMITS_COLUMNS_AT_MIGRATION_10,
  KV_LOCKS_COLUMNS_AT_MIGRATION_14,
  KV_PARTS_COLUMNS_AT_MIGRATION_14,
  retriggerStatements,
  triggerStatements,
  SNAPSHOT_TIME_MIGRATION_STATEMENTS,
} from "../backup/changelog";
import {
  EXPORT_IMPORTS_MIGRATION_STATEMENTS,
  EXPORT_MARKERS_MIGRATION_STATEMENTS,
  EXPORT_MIGRATION_STATEMENTS,
} from "../backup/export";
import {
  HOLD_ADOPTED_MIGRATION_STATEMENTS,
  HOLD_ATTEMPT_MIGRATION_STATEMENTS,
  HOLDS_MIGRATION_STATEMENTS,
  LOST_LEGS_COLUMNS,
  LOST_LEGS_MIGRATION_STATEMENTS,
} from "../ledger/holds";
import { LEDGER_MIGRATION_STATEMENTS } from "../ledger/ledger";
import {
  LEASE_ACQUIRED_BY_MIGRATION_STATEMENTS,
  LEASES_COLUMNS,
  LEASES_MIGRATION_STATEMENTS,
} from "../kv/leases";
import {
  QUEUE_CLAIMED_BY_MIGRATION_STATEMENTS,
  QUEUE_ITEMS_COLUMNS,
  QUEUE_ITEMS_MIGRATION_STATEMENTS,
  QUEUE_CLAIM_INDEX_MIGRATION_STATEMENTS,
} from "../kv/queues";
import {
  BLOB_ID_MIGRATION_STATEMENTS,
  KV_CHANGES_INDEX_MIGRATION_STATEMENTS,
  KV_GC_INDEX_MIGRATION_STATEMENTS,
  KV_MIGRATION_STATEMENTS,
  KV_COMMIT_EXISTED_MIGRATION_STATEMENTS,
  KV_COMMIT_NOTES_MIGRATION_STATEMENTS,
  ABSENT_HOLDS_MIGRATION_STATEMENTS,
  KV_V15_MIGRATION_STATEMENTS,
  KV_SLOT_EXPIRY_INDEX_MIGRATION_STATEMENTS,
} from "../kv/kv";
import {
  KV_TXN_MIGRATION_STATEMENTS,
  KV_PART_ADOPTED_MIGRATION_STATEMENTS,
} from "../kv/txn";
import type { Migration } from "../core/migrations";
import {
  BRANCH_BASE_SEQ_MIGRATION_STATEMENTS,
  BRANCH_CLIENT_CREATED_MIGRATION_STATEMENTS,
  BRANCH_CLIENT_ID_MIGRATION_STATEMENTS,
  BRANCH_REQUESTS_MIGRATION_STATEMENTS,
  BRANCHES_MIGRATION_STATEMENTS,
} from "../kv/branches";
import {
  PROMOTION_MIGRATION_STATEMENTS,
  PROMOTION_END_MIGRATION_STATEMENTS,
  PROMOTION_REOPEN_MIGRATION_STATEMENTS,
} from "./promotion";
import {
  SLOT_MOVE_FENCE_MIGRATION_STATEMENTS,
  SLOT_MOVES_MIGRATION_STATEMENTS,
  trackingStatements,
} from "./slot-moves";
import {
  SLOT_PREFIXES_MIGRATION_STATEMENTS,
  SLOTS_MIGRATION_STATEMENTS,
} from "../slots/ownership";
import { SHARD_SUSPENSIONS_MIGRATION_STATEMENTS } from "./suspensions";

/**
 * The shard's schema history. Append only; never edit a shipped entry.
 */
export const SHARD_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "slot ownership table",
    statements: SLOTS_MIGRATION_STATEMENTS,
  },
  {
    version: 2,
    name: "versioned key-value tables",
    statements: KV_MIGRATION_STATEMENTS,
  },
  {
    version: 3,
    name: "ledger tables",
    statements: LEDGER_MIGRATION_STATEMENTS,
  },
  {
    version: 4,
    name: "two-phase commit holds",
    statements: HOLDS_MIGRATION_STATEMENTS,
  },
  {
    version: 5,
    name: "change log, triggers and backup state",
    statements: CHANGELOG_MIGRATION_STATEMENTS,
  },
  {
    version: 6,
    name: "attempt number on holds",
    statements: [
      ...HOLD_ATTEMPT_MIGRATION_STATEMENTS,
      ...retriggerStatements("holds", HOLDS_COLUMNS_AT_MIGRATION_6),
    ],
  },
  {
    version: 7,
    name: "time of the newest snapshot",
    statements: SNAPSHOT_TIME_MIGRATION_STATEMENTS,
  },
  {
    version: 8,
    name: "transaction boundaries in the change log",
    statements: CHANGELOG_TXN_MIGRATION_STATEMENTS,
  },
  {
    version: 9,
    name: "restore bookkeeping",
    statements: RESTORE_STATE_MIGRATION_STATEMENTS,
  },
  {
    version: 10,
    name: "outcome of single-key writes in idempotency records",
    statements: [
      ...KV_COMMIT_EXISTED_MIGRATION_STATEMENTS,
      ...retriggerStatements("kv_commits", KV_COMMITS_COLUMNS_AT_MIGRATION_10),
    ],
  },
  {
    version: 11,
    name: "move ids and change tracking for slot copies",
    statements: SLOT_MOVES_MIGRATION_STATEMENTS,
  },
  {
    version: 12,
    name: "promotions of a restored copy",
    statements: PROMOTION_MIGRATION_STATEMENTS,
  },
  {
    version: 13,
    name: "progress of an unfinished snapshot",
    statements: SNAPSHOT_PROGRESS_MIGRATION_STATEMENTS,
  },
  {
    version: 14,
    name: "multi-slot key-value transactions",
    statements: [
      ...KV_TXN_MIGRATION_STATEMENTS,
      ...triggerStatements("kv_parts", KV_PARTS_COLUMNS_AT_MIGRATION_14),
      ...triggerStatements("kv_locks", KV_LOCKS_COLUMNS_AT_MIGRATION_14),
    ],
  },
  {
    version: 15,
    name: "expiring keys, large values, prefix scans, transaction peers",
    statements: [
      ...KV_V15_MIGRATION_STATEMENTS,
      "ALTER TABLE kv_parts ADD COLUMN peers TEXT",
      ...retriggerStatements("kv_versions", [
        "key",
        "seq",
        "slot",
        "value",
        "written_at",
        "superseded_seq",
        "superseded_at",
        "expires_at",
        "blob",
      ]),
      ...retriggerStatements("kv_commits", [
        ...KV_COMMITS_COLUMNS_AT_MIGRATION_10,
        "peers",
      ]),
      ...retriggerStatements("kv_locks", [
        ...KV_LOCKS_COLUMNS_AT_MIGRATION_14,
        "expires_at",
      ]),
      ...retriggerStatements("kv_parts", [
        ...KV_PARTS_COLUMNS_AT_MIGRATION_14,
        "peers",
      ]),
    ],
  },
  {
    version: 16,
    name: "the shards a promotion handed this shard's large values to",
    statements: [
      // Not logged: it says where this shard's slots went, which is not
      // data a restore of this shard should bring back.
      "CREATE TABLE blob_heirs (shard TEXT PRIMARY KEY) WITHOUT ROWID",
    ],
  },
  {
    version: 17,
    name: "finding a large value's object by its id",
    statements: BLOB_ID_MIGRATION_STATEMENTS,
  },
  {
    version: 18,
    name: "fences of slot moves",
    statements: SLOT_MOVE_FENCE_MIGRATION_STATEMENTS,
  },
  {
    version: 19,
    name: "ended promotions",
    statements: PROMOTION_END_MIGRATION_STATEMENTS,
  },
  {
    version: 20,
    name: "the attempt an adopted hold was made for",
    statements: [
      ...HOLD_ADOPTED_MIGRATION_STATEMENTS,
      ...retriggerStatements("holds", [
        ...HOLDS_COLUMNS_AT_MIGRATION_6,
        "adopted_from",
      ]),
    ],
  },
  {
    version: 21,
    name: "the attempt an adopted transaction part was prepared for",
    statements: [
      ...KV_PART_ADOPTED_MIGRATION_STATEMENTS,
      ...retriggerStatements("kv_parts", [
        ...KV_PARTS_COLUMNS_AT_MIGRATION_14,
        "peers",
        "adopted_from",
      ]),
    ],
  },
  {
    version: 22,
    name: "tombstones of transfer legs a commit found lost",
    statements: [
      ...LOST_LEGS_MIGRATION_STATEMENTS,
      ...triggerStatements("lost_legs", LOST_LEGS_COLUMNS),
      ...trackingStatements("lost_legs"),
    ],
  },
  {
    version: 23,
    name: "rounds of abandoned promotions a copy reopened",
    statements: PROMOTION_REOPEN_MIGRATION_STATEMENTS,
  },
  {
    version: 24,
    name: "indexes for garbage collection, commit expiry and lock scans",
    statements: KV_GC_INDEX_MIGRATION_STATEMENTS,
  },
  {
    version: 25,
    name: "versions in commit order, for the change feed",
    statements: KV_CHANGES_INDEX_MIGRATION_STATEMENTS,
  },
  {
    version: 26,
    name: "the cursor of the export to a pipeline stream",
    statements: EXPORT_MIGRATION_STATEMENTS,
  },
  {
    version: 27,
    name: "slot-move imports the export passes over",
    statements: EXPORT_IMPORTS_MIGRATION_STATEMENTS,
  },
  {
    version: 28,
    name: "when a restored copy's state was replaced on its source",
    statements: RESTORE_REPLACED_AT_MIGRATION_STATEMENTS,
  },
  {
    version: 29,
    name: "promotion markers waiting for the export",
    statements: EXPORT_MARKERS_MIGRATION_STATEMENTS,
  },
  {
    version: 30,
    name: "the client that wrote each version, entry, hold, part and account",
    // Attribution (THREAT-MODEL.md, I28). Expand only: every column is
    // nullable, rows from before it read as written by no one known, and
    // code from before it never names the column, so a rollback runs.
    statements: [
      "ALTER TABLE kv_versions ADD COLUMN written_by TEXT",
      "ALTER TABLE accounts ADD COLUMN created_by TEXT",
      "ALTER TABLE entries ADD COLUMN written_by TEXT",
      "ALTER TABLE holds ADD COLUMN written_by TEXT",
      "ALTER TABLE kv_parts ADD COLUMN written_by TEXT",
      ...Object.entries(ATTRIBUTED_COLUMNS_AT_MIGRATION_30).flatMap(
        ([table, columns]) => retriggerStatements(table, columns),
      ),
    ],
  },
  {
    version: 31,
    name: "leases and work queues",
    statements: [
      ...LEASES_MIGRATION_STATEMENTS,
      ...triggerStatements("leases", LEASES_COLUMNS),
      ...trackingStatements("leases"),
      ...QUEUE_ITEMS_MIGRATION_STATEMENTS,
      ...triggerStatements("queue_items", QUEUE_ITEMS_COLUMNS),
      ...trackingStatements("queue_items"),
    ],
  },
  {
    version: 32,
    name: "search index and change push",
    statements: [
      ...FEED_CONFIG_MIGRATION_STATEMENTS,
      ...SEARCH_MIGRATION_STATEMENTS,
      ...PUSH_MIGRATION_STATEMENTS,
    ],
  },
  {
    version: 33,
    name: "slots held in part, for tenant placement",
    // Expand only: a new table, empty until a placement's migration
    // reaches this shard; code from before it never reads it. Its guard
    // triggers (placement-carve.ts) are made by the first carve.
    statements: SLOT_PREFIXES_MIGRATION_STATEMENTS,
  },
  {
    version: 34,
    name: "client suspensions",
    // Expand only: two new tables (suspensions.ts), the clients'
    // suspensions and which of the Directory's rows this shard holds,
    // empty until the Directory hands it a suspension; code from before
    // them never reads them.
    statements: SHARD_SUSPENSIONS_MIGRATION_STATEMENTS,
  },
  {
    version: 35,
    name: "branches of key prefixes",
    // Expand only: two new tables, empty until a branch is made; code
    // from before it never reads them, and a rollback leaves them to the
    // next release's sweep (kv/branches.ts).
    statements: BRANCHES_MIGRATION_STATEMENTS,
  },
  {
    version: 36,
    name: "notes kept with commit records",
    // Expand only: a new table, not logged and not moved, which code from
    // before never reads; a rollback leaves it, and its notes are dropped
    // when this release's next note is kept (kv/kv.ts keepNote).
    statements: KV_COMMIT_NOTES_MIGRATION_STATEMENTS,
  },
  {
    version: 37,
    name: "the branches' idempotency records",
    // Expand only: a new table, not logged and not moved, which code from
    // before never reads; a rollback leaves it, and its rows are dropped
    // by this release's next keyed branch request (kv/branches.ts).
    statements: BRANCH_REQUESTS_MIGRATION_STATEMENTS,
  },
  {
    version: 38,
    name: "holds on keys a change set staged as absent",
    // Expand only: a new table, not logged, moved only for the keys of a
    // slot's branches (kv/kv.ts importAbsentHold), which code from
    // before never reads; under it a hold keeps nothing, and a commit
    // that names one refuses once the slot's floor has passed it
    // (kv/kv.ts writtenSince). A rollback leaves the rows to this
    // release's next hold, or to their slot's purge.
    statements: ABSENT_HOLDS_MIGRATION_STATEMENTS,
  },
  {
    version: 39,
    name: "the sequence a branch read a key absent at",
    // Expand only: a nullable column of kv_branch_keys, which code from
    // before neither reads nor writes (its statements name their
    // columns); a row it writes has none, and this release then holds the
    // key from the freeze, as before (kv/branches.ts).
    statements: BRANCH_BASE_SEQ_MIGRATION_STATEMENTS,
  },
  {
    version: 40,
    name: "indexes for a write's expiry and a queue's claims",
    // Expand only: indexes, which code from before does not name; a
    // rollback keeps them, and SQLite keeps them current.
    statements: [
      ...KV_SLOT_EXPIRY_INDEX_MIGRATION_STATEMENTS,
      ...QUEUE_CLAIM_INDEX_MIGRATION_STATEMENTS,
    ],
  },
  {
    version: 41,
    name: "who acquired a lease and who claimed a queue item",
    // Expand only: a nullable column of each, which code from before
    // neither reads nor writes (its statements name their columns), with
    // the change-log triggers made again to log it. A row that code
    // writes keeps an owner of an older token, which binds nothing
    // (kv/keyed.ts ownedByAnother), so a rollback runs as before.
    statements: [
      ...LEASE_ACQUIRED_BY_MIGRATION_STATEMENTS,
      ...retriggerStatements("leases", [...LEASES_COLUMNS, "acquired_by"]),
      ...QUEUE_CLAIMED_BY_MIGRATION_STATEMENTS,
      ...retriggerStatements("queue_items", [
        ...QUEUE_ITEMS_COLUMNS,
        "claimed_by",
      ]),
    ],
  },
  {
    version: 42,
    name: "the client record a branch was made for",
    // Expand only: nullable columns of kv_branches and kv_branch_requests
    // (not shard data: no change-log triggers), which code from before
    // neither reads nor writes; a row it writes is bound to the name
    // alone, as before (kv/branches.ts).
    statements: BRANCH_CLIENT_CREATED_MIGRATION_STATEMENTS,
  },
  {
    version: 43,
    name: "the id of the client a branch was made for",
    // Expand only: nullable columns of kv_branches and kv_branch_requests
    // (not shard data: no change-log triggers), which code from before
    // neither reads nor writes; a row it writes keeps the client's
    // creation time, by which it is compared, as before
    // (kv/branches.ts, src/core/client-id.ts).
    statements: BRANCH_CLIENT_ID_MIGRATION_STATEMENTS,
  },
];
