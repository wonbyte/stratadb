/**
 * Shard: one Durable Object holding a set of slots in its own SQLite
 * database.
 *
 * Why a Durable Object: there is exactly one live instance per shard name,
 * it is single-threaded, and its storage is local and transactional. That
 * gives each shard serializable transactions without any locking code.
 *
 * Rules every method here follows
 *  - RPC methods are synchronous. With no `await`, the input gate keeps
 *    other requests out for the whole method, so a read and the write that
 *    depends on it are atomic. The output gate then holds the reply until
 *    the writes are durable, so a caller never sees a result that could
 *    still be lost.
 *  - Every data method first checks, in that same synchronous block, that
 *    this shard owns the slot of the key (see slots.ts). The caller's shard
 *    map is never trusted.
 *  - Domain failures are RETURNED as a `Result`, never thrown across RPC
 *    (see errors.ts). Anything that throws is a bug or an infrastructure
 *    fault.
 *  - No state lives in instance fields. Fields vanish on eviction; SQLite
 *    does not.
 */

import { ownedBucket } from "./bucket-owner";
import { DurableObject } from "cloudflare:workers";
import { coordinatorFor, TXN_RETENTION_MS, type Decision } from "./coordinator";
import {
  pruneBackups,
  restoreFromBackup,
  shipLog,
  snapshotInProgress,
  SNAPSHOT_PROGRESS_MIGRATION_STATEMENTS,
  writeSnapshot,
  type RestoreReport,
  type RestoreTarget,
  type SnapshotManifest,
} from "./backup";
import {
  CHANGELOG_MIGRATION_STATEMENTS,
  CHANGELOG_TXN_MIGRATION_STATEMENTS,
  currentLsn,
  digestTables,
  LOGGED_TABLES,
  markTransactionEnd,
  readBackupState,
  RESTORE_STATE_MIGRATION_STATEMENTS,
  truncateLog,
  HOLDS_COLUMNS_AT_MIGRATION_6,
  KV_COMMITS_COLUMNS_AT_MIGRATION_10,
  KV_LOCKS_COLUMNS_AT_MIGRATION_14,
  KV_PARTS_COLUMNS_AT_MIGRATION_14,
  retriggerStatements,
  triggerStatements,
  SNAPSHOT_TIME_MIGRATION_STATEMENTS,
  unshippedCount,
  type BackupState,
  type TableDigest,
} from "./changelog";
import { capture, DomainError, type ErrorCode, type Result } from "./errors";
import {
  advanceExport,
  capExportBacklog,
  EXPORT_BACKLOG_ALERT_RECORDS,
  EXPORT_IMPORTS_MIGRATION_STATEMENTS,
  EXPORT_MIGRATION_STATEMENTS,
  exportBacklog,
  exportRefusal,
  exportBatch,
  exportPendingCount,
  hasExportPending,
  readExportState,
  recordImport,
  setExportActive,
  type ExportBatchReport,
  type ExportSink,
} from "./export";
import {
  abortLeg,
  commitLeg,
  commitLegOrRecordLost,
  deferHold,
  dueHolds,
  listHolds,
  markRestoredHolds,
  HOLD_ADOPTED_MIGRATION_STATEMENTS,
  HOLD_ATTEMPT_MIGRATION_STATEMENTS,
  HOLDS_MIGRATION_STATEMENTS,
  LOST_LEGS_COLUMNS,
  LOST_LEGS_MIGRATION_STATEMENTS,
  nextHoldCheck,
  nextLostLegExpiry,
  notPrepared,
  prepareLeg,
  sweepLostLegs,
  type Hold,
  type PrepareOutcome,
  type TransferLeg,
} from "./holds";
import {
  applyTransfer,
  auditLedger,
  createAccount,
  findEntry,
  getAccount,
  LEDGER_MIGRATION_STATEMENTS,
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
} from "./ledger";
import {
  AUTO_KEY_PREFIX,
  AUTO_KEY_RETENTION_MS,
  BLOB_ID_MIGRATION_STATEMENTS,
  blobIdInUse,
  CLIENT_KEY_RETENTION_MS,
  collectGarbage,
  commitKeys,
  KV_CHANGES_INDEX_MIGRATION_STATEMENTS,
  KV_GC_INDEX_MIGRATION_STATEMENTS,
  KV_MIGRATION_STATEMENTS,
  KV_COMMIT_EXISTED_MIGRATION_STATEMENTS,
  KV_V15_MIGRATION_STATEMENTS,
  latestItem,
  liveBefore,
  nextBlobDelete,
  nextExpirySweep,
  readChanges,
  readKeys,
  scanKeys,
  slotsWithExpiredKeys,
  trashOrphans,
  type KvChangePage,
  type KvScanPage,
  type KvCommit,
  type KvCommitOutcome,
  type KvItem,
  type KvRead,
  type KvSnapshot,
  type KvWrite,
} from "./kv";
import {
  abortKvPart,
  commitKvPart,
  deferPart,
  dueParts,
  KV_TXN_MIGRATION_STATEMENTS,
  KV_PART_ADOPTED_MIGRATION_STATEMENTS,
  listParts,
  markRestoredKvParts,
  nextPartCheck,
  prepareKvPart,
  requireNoParts,
  type KvPart,
  type KvPartRef,
  type KvPrepareOutcome,
  type PreparedPart,
} from "./kv-txn";
import { blobObjectId, blobObjectKey, blobSize } from "./large-values";
import { errorFields, errorNameFields, log, logRef } from "./log";
import { recordExport } from "./observability";
import { runMigrations, type Migration } from "./migrations";
import type { LatestRead } from "./read-cache";
import { sha256Hex } from "./digest";
import { slotOf } from "./partition";
import {
  adoptSlots,
  fenceSlots,
  matchesPlan,
  PROMOTION_MIGRATION_STATEMENTS,
  forgetEnded,
  hasEnded,
  isStaleEnd,
  PROMOTION_END_MIGRATION_STATEMENTS,
  PROMOTION_REOPEN_MIGRATION_STATEMENTS,
  purgeFencedSlot,
  recordEnded,
  requireNotEnded,
  slotSequences,
  trimCopy,
  unfenceSlots,
  type PromotionPlan,
} from "./promotion";
import { withRetry } from "./retry";
import { callOwner } from "./router";
import {
  coordinatorStub,
  directoryStub,
  holdIfStranded,
  shardStub,
} from "./residency";
import { slotsByShard } from "./shard-map";
import { MAX_BATCH_KEYS } from "./validation";
import {
  beginTracking,
  claimForExport,
  claimForImport,
  endTracking,
  findSlotMove,
  isTrackedFor,
  markAborted,
  recordFence,
  requireFresh,
  requireMove,
  requireNewerMove,
  SLOT_MOVE_FENCE_MIGRATION_STATEMENTS,
  SLOT_MOVES_MIGRATION_STATEMENTS,
  trackingStatements,
  UNFENCED,
} from "./slot-moves";
import {
  exportDeltaPage,
  exportSlotPage,
  importSlotPage,
  purgeSlot,
  type SlotCursor,
  type SlotPage,
} from "./slot-data";
import {
  activateSlot,
  assignSlots,
  abortExport,
  abortImport,
  beginExport,
  beginImport,
  findSlot,
  listSlots,
  releaseSlot,
  requireOwned,
  requireState,
  SLOTS_MIGRATION_STATEMENTS,
  type SlotRecord,
} from "./slots";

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
];

/**
 * The longest a change-feed read waits for a commit, in milliseconds
 * (`kvChanges`). Short, so that a waiting request holds the shard (and
 * the Worker's request) for no longer than a long poll should.
 */
export const MAX_CHANGES_WAIT_MS = 25_000;

/**
 * How long change records wait to be shipped to R2, in milliseconds. A
 * short batching window: long enough to put many writes in one object,
 * short enough that little is at risk if the object's storage were lost.
 */
export const LOG_SHIP_DELAY_MS = 1_000;
/** Log segments one alarm run uploads before yielding to a fresh run. */
const SHIP_SEGMENTS_PER_ALARM = 8;
/**
 * Snapshot parts one alarm run uploads before yielding to a fresh run (a
 * part is at most SNAPSHOT_PART_ROWS rows or BACKUP_OBJECT_BYTES). Keeps
 * each run well inside the platform's limits however large the shard; a
 * larger snapshot simply takes several runs.
 */
export const SNAPSHOT_PARTS_PER_ALARM = 32;
/**
 * A snapshot is taken once this many changes have been logged since the
 * last one, which bounds how much log a restore has to replay...
 */
export const SNAPSHOT_EVERY_RECORDS = 50_000;
/**
 * ...but no more often than this, in milliseconds. A snapshot copies the
 * whole shard, so on a large, busy shard a records-only rule would copy
 * gigabytes every few minutes. Replaying up to an hour of log is cheap by
 * comparison.
 */
export const SNAPSHOT_MIN_INTERVAL_MS = 60 * 60 * 1_000;
/**
 * A shard that has changed at all gets a new snapshot at least this often,
 * in milliseconds, however few the changes. Old backup history can only be
 * deleted up to a snapshot (see pruneBackups), so without this a quiet
 * shard would keep its whole log forever.
 */
export const SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
/**
 * Unshipped change records above which the alarm logs an error on every
 * run. Records accumulate in the shard (counting against its storage) for
 * as long as R2 cannot be written, so this needs a person's attention.
 */
export const BACKUP_BACKLOG_ALERT_RECORDS = 10_000;

/** A fingerprint of a shard's data and the LSN it describes. */
export interface ShardDigest {
  /**
   * The LSN the fingerprint was taken at, in the same synchronous step, so
   * the two always match. For a rebuilt copy: the SOURCE LSN it was
   * restored to, so that it compares directly with the source's digest.
   */
  readonly lsn: number;
  readonly tables: Record<string, TableDigest>;
}

/** How far logging, shipping and snapshots have got on one shard. */
export interface BackupStatus extends BackupState {
  readonly shard: string;
  /** The LSN of the newest change. */
  readonly currentLsn: number;
  /** Change records not yet in R2. */
  readonly pendingRecords: number;
  /** Whether the export to a pipeline stream is on (export.ts). */
  readonly exportActive: boolean;
  /** Every change record up to this LSN has been exported or skipped. */
  readonly exportedLsn: number;
  /** Change records not yet exported; 0 while the export is off. */
  readonly exportPendingRecords: number;
}

/**
 * How long a prepared leg waits for the coordinator's decision before this
 * shard starts asking for it, in milliseconds. Comfortably longer than a
 * healthy transaction takes, so the inquiry only runs when something broke.
 */
export const IN_DOUBT_TIMEOUT_MS = 30_000;
/** Pause between inquiries about a hold that is still undecided. */
const IN_DOUBT_RETRY_DELAY_MS = 10_000;
/** Slots one alarm run sweeps for expired keys. */
const EXPIRY_SLOTS_PER_ALARM = 16;
/** R2 objects of large values one alarm run deletes (one batch call). */
const BLOB_DELETES_PER_ALARM = 500;
/**
 * How long a shard waits before trying the trash again after a pass that
 * deleted nothing (slots were moving, or a check failed), doubling up to
 * the maximum. Without it the alarm would come back every second, each
 * time asking the Directory for its status, for as long as a rebalance
 * runs.
 */
export const BLOB_RETRY_MIN_MS = 15_000;
export const BLOB_RETRY_MAX_MS = 10 * 60_000;
/**
 * How long a shard waits before sending to the export stream again after a
 * send failed, doubling up to the maximum (export.ts). The records stay in
 * the log meanwhile.
 */
export const EXPORT_RETRY_MIN_MS = 15_000;
export const EXPORT_RETRY_MAX_MS = 10 * 60_000;
/** Export batches one alarm run sends before yielding to a fresh run. */
const EXPORT_BATCHES_PER_ALARM = 8;
/** Promotions of promoted copies followed when asking who needs a value. */
const MAX_BLOB_HEIR_DEPTH = 4;

/**
 * How long the tombstone of a lost transfer leg is kept, in milliseconds
 * (see holds.ts). A week: well past the day the coordinator keeps the
 * record that names the leg lost (TXN_RETENTION_MS), and past any message
 * of that attempt still in flight.
 */
export const LOST_LEG_RETENTION_MS = 7 * TXN_RETENTION_MS;
/** Expired tombstones of lost legs one alarm run deletes. */
const LOST_LEG_SWEEP_BATCH = 500;

/** Holds looked into per alarm run, to bound the work of one run. */
const IN_DOUBT_BATCH_SIZE = 50;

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

/** A promotion step this copy refuses. */
function refuse(reason: string): Result<void> {
  return { ok: false, error: { code: "promotion_refused", reason } };
}

/** A SQLite-backed shard. See the module comment for its concurrency rules. */
export class Shard extends DurableObject<Cloudflare.Env> {
  private readonly sql: SqlStorage;

  /**
   * When the pending alarm is due, if this instance set one. A cache only
   * (see `armShipping`); never relied on for correctness.
   */
  private alarmAt: number | null = null;
  /**
   * Not before when the trash is tried again, and the next wait, after a
   * pass that did not finish (see BLOB_RETRY_MIN_MS). In memory: an
   * eviction only brings the next try forward.
   */
  private blobRetryAt = 0;
  private blobRetryDelay = BLOB_RETRY_MIN_MS;
  /** The same for the export stream (see EXPORT_RETRY_MIN_MS). */
  private exportRetryAt = 0;
  private exportRetryDelay = EXPORT_RETRY_MIN_MS;
  /** Whether this instance logged that the residency rule refused the export. */
  private exportRefusalLogged = false;

  /**
   * Whether this instance is writing a snapshot. In memory only: after an
   * eviction a snapshot in progress is gone too, so there is nothing to
   * guard against.
   */
  private snapshotRunning = false;

  /** Whether this instance is restoring into itself. In memory only. */
  private restoring = false;
  /**
   * Change-feed reads waiting for a write (`kvChanges`). In memory only:
   * see there why losing them is harmless.
   */
  private readonly writeWaiters = new Set<() => void>();

  /** Serializes concurrent shipLog() calls in this instance. In memory only. */
  private shipping = false;
  private shippingWaiters: (() => void)[] = [];

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Synchronous, so the schema is current before the first request runs.
    runMigrations(ctx.storage, SHARD_MIGRATIONS);
  }

  // ---------------------------------------------------------------------
  // Key-value
  // ---------------------------------------------------------------------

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
    // Computed before the transaction: hashing is asynchronous, and nothing
    // has been read yet, so letting other requests in here is harmless.
    const fingerprint = await writeFingerprint(
      key,
      extras.blob === undefined ? value : extras.blob.digest,
      condition,
      extras.ttlMs ?? null,
      extras.blob !== undefined,
    );
    // A large-value write recorded by code from before the blob wrapper
    // (writeFingerprint) still replays under its old fingerprint.
    const legacyFingerprint =
      extras.blob === undefined
        ? null
        : await writeFingerprint(
            key,
            extras.blob.digest,
            condition,
            extras.ttlMs ?? null,
          );
    return capture(() =>
      // The read of the current version and the write are in one
      // synchronous transaction, so no other request can slip in between.
      this.write(() => {
        const now = Date.now();
        const stored =
          legacyFingerprint === null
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
          stored === legacyFingerprint && stored !== undefined
            ? stored
            : fingerprint,
          now,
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
      }),
    );
  }

  /**
   * Deletes one key if `condition` holds, at most once per idempotency key
   * (see {@link putValue}). Deleting a missing key succeeds.
   */
  async deleteValue(
    key: string,
    condition: WriteCondition,
    idempotencyKey: string,
  ): Promise<Result<DeleteResult>> {
    const fingerprint = await writeFingerprint(key, null, condition, null);
    return capture(() =>
      this.write(() => {
        const now = Date.now();
        const { snapshot, replayed, existedBefore } = this.commitOne(
          { key, value: null },
          condition,
          idempotencyKey,
          fingerprint,
          now,
        );
        const existed =
          existedBefore ?? liveBefore(this.sql, key, snapshot, now);
        return { existed, snapshot, replayed };
      }),
    );
  }

  /** Reads several keys of one slot at one snapshot. See {@link readKeys}. */
  readKeys(
    keys: readonly string[],
    snapshot: number | null,
  ): Result<KvSnapshot> {
    return capture(() => readKeys(this.sql, keys, snapshot, this.reading()));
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
      await this.nextWrite(deadline);
    }
  }

  /**
   * Commits a multi-key transaction against one slot, refusing it if any
   * key it read has changed. See {@link commitKeys}.
   */
  commitKeys(commit: KvCommit, requestId: string): Result<KvCommitOutcome> {
    const result = capture(() =>
      this.write(() =>
        commitKeys(this.sql, commit, "transaction_conflict", Date.now()),
      ),
    );
    log("info", "kv commit", {
      requestId,
      txnRef: logRef(commit.idempotencyKey),
      shard: this.ctx.id.name,
      outcome: !result.ok
        ? result.error.code
        : result.value.replayed
          ? "replayed"
          : "committed",
    });
    return result;
  }

  // ---------------------------------------------------------------------
  // Ledger
  // ---------------------------------------------------------------------

  /** Creates a ledger account. Idempotent; see {@link createAccount}. */
  createAccount(
    accountId: string,
    kind: AccountKind,
  ): Result<CreateAccountOutcome> {
    return capture(() =>
      this.write(() => createAccount(this.sql, accountId, kind)),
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
  ): Result<TransferOutcome> {
    const result = capture(() =>
      this.write(() => applyTransfer(this.sql, request)),
    );
    const outcome: "replayed" | "committed" | ErrorCode =
      describeTransferResult(result);
    log("info", "transfer", {
      requestId,
      transferRef: logRef(request.transferId),
      shard: this.ctx.id.name,
      outcome,
    });
    return result;
  }

  // ---------------------------------------------------------------------
  // Two-phase commit participant. Called by the Coordinator of a
  // cross-shard transfer; see holds.ts for the protocol.
  // ---------------------------------------------------------------------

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
    const result = capture(() =>
      this.write(() =>
        prepareLeg(this.sql, leg, Date.now() + IN_DOUBT_TIMEOUT_MS),
      ),
    );
    this.logLeg("prepare", leg, requestId, result);
    // A storage operation: awaiting it does not let other requests in, and
    // it commits together with the hold written above.
    await this.scheduleAlarm();
    return result;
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
   * and lock its keys (kv-txn.ts). Arms the in-doubt check, like a hold.
   */
  async prepareKvPart(
    part: KvPart,
    requestId: string,
  ): Promise<Result<KvPrepareOutcome>> {
    const result = capture(() =>
      this.write(() =>
        prepareKvPart(
          this.sql,
          part,
          Date.now() + IN_DOUBT_TIMEOUT_MS,
          Date.now(),
        ),
      ),
    );
    this.logPart("prepare", part, requestId, result);
    await this.scheduleAlarm();
    return result;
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
   * restored is left to the in-doubt check (kv-txn.ts abortKvPart).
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

  /**
   * The shard's one alarm does all of its background work, in order:
   *
   *  1. In-doubt resolution. A hold that has waited longer than expected
   *     for its decision (the coordinator may have crashed, or a prepare
   *     may have arrived after the transaction was over) is settled by
   *     asking its coordinator.
   *  2. Log shipping. Unshipped change records are copied to R2.
   *  3. A snapshot, when enough has changed since the last one.
   *  4. The export, when a pipeline binding is configured (export.ts):
   *     changes the stream has not taken yet are sent to it.
   *
   * One alarm per object, so the work lives in tables (holds, changelog)
   * and the alarm is pointed at whichever is due first.
   *
   * Never throws (a throwing alarm is dropped by the platform after 6
   * retries): each part handles its own errors, and the alarm is always
   * set again while work remains.
   */
  override async alarm(): Promise<void> {
    this.alarmAt = null;
    // An object of the deployment's earlier jurisdiction (residency.ts).
    const held = await holdIfStranded(this.ctx, this.env, this.env.SHARD);
    if (held !== null) {
      this.alarmAt = held;
      return;
    }
    if (readBackupState(this.sql).restoredFrom !== null) {
      return; // An inert copy (see restoreFrom).
    }
    try {
      this.syncExportActive();
    } catch (error) {
      log("error", "turning the export on or off failed", errorFields(error));
    }
    try {
      for (const hold of dueHolds(this.sql, Date.now(), IN_DOUBT_BATCH_SIZE)) {
        await this.resolveHold(hold);
      }
      for (const part of dueParts(this.sql, Date.now(), IN_DOUBT_BATCH_SIZE)) {
        await this.resolvePart(part);
      }
    } catch (error) {
      log("error", "in-doubt resolution failed", errorFields(error));
    }
    try {
      this.write(() =>
        sweepLostLegs(this.sql, Date.now(), LOST_LEG_SWEEP_BATCH),
      );
    } catch (error) {
      log("error", "lost-leg sweep failed", errorFields(error));
    }
    try {
      await this.sweepExpired();
    } catch (error) {
      log("error", "expired-key sweep failed", errorFields(error));
    }
    try {
      await this.withShippingLock(async () =>
        shipLog(
          await this.ownedBucket(),
          this.shardName(),
          this.sql,
          SHIP_SEGMENTS_PER_ALARM,
        ),
      );
      if (this.snapshotDue()) {
        const finished = await this.runSnapshot(SNAPSHOT_PARTS_PER_ALARM);
        if (finished !== null) {
          await this.pruneHistory();
        }
      }
    } catch (error) {
      log("error", "backup to R2 failed", {
        shard: this.shardName(),
        ...errorFields(error),
      });
    }
    try {
      await this.exportChanges();
    } catch (error) {
      log("error", "export to the pipeline stream failed", {
        shard: this.shardName(),
        ...errorNameFields(error),
      });
    }
    if (readExportState(this.sql).active) {
      const exportBacklogRecords: number = exportBacklog(this.sql);
      if (exportBacklogRecords >= EXPORT_BACKLOG_ALERT_RECORDS) {
        log(
          "error",
          "export backlog: change records are not reaching the stream",
          {
            shard: this.shardName(),
            backlogRecords: exportBacklogRecords,
          },
        );
      }
    }
    const backlog: number = unshippedCount(this.sql);
    if (backlog >= BACKUP_BACKLOG_ALERT_RECORDS) {
      log("error", "backup backlog: change records are not reaching R2", {
        shard: this.shardName(),
        pendingRecords: backlog,
      });
    }
    await this.scheduleAlarm();
  }

  // ---------------------------------------------------------------------
  // Backup and restore. See changelog.ts and backup.ts.
  // ---------------------------------------------------------------------

  /** Reports how far logging, shipping and snapshots have got. */
  backupStatus(): BackupStatus {
    return {
      shard: this.shardName(),
      currentLsn: currentLsn(this.sql),
      pendingRecords: unshippedCount(this.sql),
      ...readBackupState(this.sql),
      ...this.exportStatus(),
    };
  }

  /**
   * The backup bucket, once it is known to be this deployment's: every
   * write and delete in it goes through here (bucket-owner.ts).
   *
   * @throws BucketOwnedElsewhere when another deployment claimed it.
   */
  private ownedBucket(): Promise<R2Bucket> {
    return ownedBucket(this.env.BACKUPS, this.env.DEPLOYMENT);
  }

  /**
   * Ships every pending change record to R2 now, instead of waiting for
   * the alarm. For operators before maintenance, and for tests.
   */
  private async withShippingLock<T>(run: () => Promise<T>): Promise<T> {
    while (this.shipping) {
      await new Promise<void>((resolve) => {
        this.shippingWaiters.push(resolve);
      });
    }
    this.shipping = true;
    try {
      return await run();
    } finally {
      this.shipping = false;
      const next = this.shippingWaiters.shift();
      next?.();
    }
  }

  async flushLog(): Promise<BackupStatus> {
    const targetLsn = currentLsn(this.sql);
    const bucket = await this.ownedBucket();
    await this.withShippingLock(async () => {
      while (
        readBackupState(this.sql).shippedLsn < targetLsn &&
        unshippedCount(this.sql) > 0
      ) {
        const shipped = await shipLog(bucket, this.shardName(), this.sql, 1);
        if (shipped.records === 0) {
          break;
        }
      }
    });
    return this.backupStatus();
  }

  /**
   * Writes a complete snapshot of this shard to R2 now.
   * @returns `snapshot_in_progress` when one is already running, and
   *   `invalid_request` for a restored copy that has not been promoted.
   */
  async takeSnapshot(): Promise<Result<SnapshotManifest>> {
    if (readBackupState(this.sql).restoredFrom !== null) {
      // An inert copy keeps no log of its own, so no snapshot of it could
      // ever be completed; once promoted it takes one by itself.
      return {
        ok: false,
        error: {
          code: "invalid_request",
          reason: `${this.shardName()} is a restored copy, which is not backed up until it is promoted`,
        },
      };
    }
    if (this.snapshotRunning) {
      return {
        ok: false,
        error: {
          code: "snapshot_in_progress",
          reason: `a snapshot of ${this.shardName()} is already running`,
        },
      };
    }
    // Finishes the snapshot under way, if there is one: it is as good.
    const manifest = await this.runSnapshot();
    if (manifest === null) {
      // semguard: -domain-errors-not-thrown-over-rpc -- a broken invariant, not a domain failure: the caller retries or reports it
      throw new Error("an unbounded snapshot run stopped early");
    }
    return { ok: true, value: manifest };
  }

  /**
   * Whether the alarm should take a snapshot now. The first one is taken
   * as soon as there is anything to back up: until then a restore depends
   * on every log record since LSN 1, and data written before the change log
   * existed would be missing from it altogether.
   */
  private snapshotDue(): boolean {
    const { snapshotLsn, snapshotAt } = readBackupState(this.sql);
    const lsn = currentLsn(this.sql);
    if (this.snapshotRunning) {
      return false;
    }
    if (snapshotInProgress(this.sql)) {
      return true; // Carry on with it.
    }
    if (lsn === 0) {
      return false;
    }
    const age = Date.now() - snapshotAt;
    return (
      snapshotLsn === 0 ||
      (lsn - snapshotLsn >= SNAPSHOT_EVERY_RECORDS &&
        age >= SNAPSHOT_MIN_INTERVAL_MS) ||
      (lsn > snapshotLsn && age >= SNAPSHOT_MAX_AGE_MS)
    );
  }

  /**
   * Deletes backup history older than the retention window, after a new
   * snapshot (the only event that can make more of it unnecessary). A
   * failure is logged and left for the next snapshot: it costs storage,
   * never a restore.
   */
  private async pruneHistory(): Promise<void> {
    try {
      const report = await pruneBackups(
        await this.ownedBucket(),
        this.shardName(),
        Date.now(),
      );
      if (report.deletedSnapshots > 0 || report.deletedLogSegments > 0) {
        log("info", "old backup history deleted", {
          shard: this.shardName(),
          // semguard: -log-fields-flat -- a PruneReport: two LSN counts, a start LSN and a flag
          ...report,
        });
      }
    } catch (error) {
      log("warn", "pruning old backups failed", {
        shard: this.shardName(),
        ...errorFields(error),
      });
    }
  }

  /**
   * Runs (or continues) the snapshot, at most `maxParts` parts of it, never
   * two runs at once in this instance. Each snapshot also gets its own
   * directory in R2 (see backup.ts), so even a second one running elsewhere
   * (after an eviction) cannot mix its parts with this.
   * @returns the manifest once complete, null while parts remain.
   */
  private async runSnapshot(
    maxParts = Number.POSITIVE_INFINITY,
  ): Promise<SnapshotManifest | null> {
    this.snapshotRunning = true;
    try {
      return await writeSnapshot(
        await this.ownedBucket(),
        this.shardName(),
        this.sql,
        maxParts,
        (bucket, name, sql, maxSegments) =>
          this.withShippingLock(() => shipLog(bucket, name, sql, maxSegments)),
      );
    } finally {
      this.snapshotRunning = false;
    }
  }

  /**
   * Rebuilds this shard from the R2 backup of `sourceShard`, as of
   * `target`. Only an untouched shard may be restored into: restoring over
   * live data would silently mix two histories. A restore that failed part
   * way can be run again into the same shard, from the same source; it
   * starts over.
   *
   * The rebuilt shard is a copy for inspection or recovery. It is not in
   * the shard map, so it receives no traffic until an operator decides
   * what to do with it, and it is inert: its alarm ships nothing to R2 and
   * settles no holds (a restored hold must not commit or abort anything on
   * the live cluster). Its rows are not written to its own change log.
   */
  async restoreFrom(
    sourceShard: string,
    target: RestoreTarget,
  ): Promise<Result<RestoreReport>> {
    const state = readBackupState(this.sql);
    const retry =
      state.restoredFrom === sourceShard && state.restoredLsn === null;
    const untouched = currentLsn(this.sql) === 0 && state.restoredFrom === null;
    // The emptiness check alone is not enough: the restore awaits R2, so a
    // second restore arriving meanwhile would also find the shard empty and
    // both would write into it.
    if (this.restoring || (!retry && !untouched)) {
      return {
        ok: false,
        error: {
          code: "restore_target_not_empty",
          reason: `shard ${this.shardName()} already holds data or is being restored; restore into a new shard name`,
        },
      };
    }
    this.restoring = true;
    try {
      this.ctx.storage.transactionSync(() => {
        for (const spec of LOGGED_TABLES) {
          this.sql.exec(`DELETE FROM ${spec.name}`);
        }
        this.sql.exec("DELETE FROM changelog");
        this.sql.exec(
          `UPDATE backup_state
           SET restored_from = ?, restored_lsn = NULL, restore_done = 0`,
          sourceShard,
        );
      });
      const report = await restoreFromBackup(
        this.env.BACKUPS,
        sourceShard,
        this.sql,
        (apply) =>
          this.ctx.storage.transactionSync(() => {
            apply();
            // An inert copy keeps no log of its own.
            this.sql.exec("DELETE FROM changelog");
          }),
        target,
      );
      this.sql.exec(
        "UPDATE backup_state SET restored_lsn = ?, restore_done = 1",
        report.restoredLsn,
      );
      log("info", "shard restored from backup", {
        shard: this.shardName(),
        sourceShard,
        // semguard: -log-fields-flat -- a RestoreReport: LSNs and row counts
        ...report,
      });
      return { ok: true, value: report };
    } catch (error) {
      if (error instanceof DomainError) {
        return {
          ok: false,
          error: { code: error.code, reason: error.message },
        };
      }
      // semguard: -domain-errors-not-thrown-over-rpc -- re-throws an infrastructure error: DomainErrors were returned just above
      throw error;
    } finally {
      this.restoring = false;
    }
  }

  /**
   * Deletes a copy rebuilt from a backup (see {@link restoreFrom}), so that
   * a restore drill leaves nothing behind. Afterwards this shard is empty
   * and untouched again. Refused for a live shard and while a restore runs.
   */
  async discardCopy(): Promise<Result<void>> {
    const refused = (reason: string): Result<void> => ({
      ok: false,
      error: { code: "invalid_request", reason },
    });
    if (readBackupState(this.sql).restoredFrom === null || this.restoring) {
      return refused(
        `shard ${this.shardName()} is not a finished or failed restored copy; only those can be discarded`,
      );
    }
    // The old shard's slots are fenced for the copy from the first step of
    // a promotion: without the copy they would stay unserved.
    const promotion = await withRetry(() =>
      directoryStub(this.env).promotionOf(this.shardName()),
    );
    // Re-read: the await let other calls in.
    if (readBackupState(this.sql).restoredFrom === null || this.restoring) {
      return refused(
        `shard ${this.shardName()} is no longer a restored copy; only those can be discarded`,
      );
    }
    if (promotion !== null) {
      return refused(
        `shard ${this.shardName()} is being promoted (promotion ${promotion}); it can be discarded once that is over`,
      );
    }
    // deleteAll deletes the alarm too (compatibility date 2026-02-24 on;
    // backup.test.ts checks it).
    this.alarmAt = null;
    await this.ctx.storage.deleteAll();
    // deleteAll removed the schema too: recreate it, empty.
    runMigrations(this.ctx.storage, SHARD_MIGRATIONS);
    log("info", "restored copy discarded", { shard: this.shardName() });
    return { ok: true, value: undefined };
  }

  // ---------------------------------------------------------------------
  // Promotion of a restored copy. Driven by the Directory; see
  // promotion.ts. Every method is idempotent.
  // ---------------------------------------------------------------------

  /**
   * Old shard: stop serving `slots`, keeping their rows, and report every
   * slot's commit sequence as it stands once nothing more can be written.
   * Refused (`promotion_refused`) for a promotion that is over here (see
   * promotion.ts ended_promotions); a caller that names none (one deployed
   * before the id was sent) is not checked.
   */
  fenceForPromotion(
    slots: readonly number[],
    mapVersion: number,
    heirs: readonly string[] = [],
    promotionId?: string,
  ): Result<Record<number, number>> {
    return capture(() =>
      this.write(() => {
        if (promotionId !== undefined) {
          requireNotEnded(this.sql, promotionId);
        }
        for (const slot of slots) {
          requireNoParts(this.sql, slot);
        }
        fenceSlots(this.sql, slots, mapVersion);
        // The copies taking over may still refer to large values this
        // shard collected after their restore point. Each deletion still
        // happens on schedule, but only once no heir refers to the value
        // (see sweepExpired).
        for (const heir of heirs) {
          this.sql.exec(
            "INSERT INTO blob_heirs (shard) VALUES (?) ON CONFLICT DO NOTHING",
            heir,
          );
        }
        return slotSequences(this.sql);
      }),
    );
  }

  /**
   * Which of these large values this shard still needs: referenced by a
   * version it keeps, waiting out its own grace period, or needed by a
   * shard it handed its slots to in a promotion (asked in turn, `depth`
   * hops at most).
   */
  async blobsInUse(
    blobs: readonly string[],
    depth = MAX_BLOB_HEIR_DEPTH,
  ): Promise<string[]> {
    const used = new Set(
      await this.objectsInUse(blobs.map(blobObjectId), depth),
    );
    return blobs.filter((blob) => used.has(blobObjectId(blob)));
  }

  /** {@link blobsInUse} by object id (`blobs/<id>`), for orphan-sweep.ts. */
  async objectsInUse(
    ids: readonly string[],
    depth = MAX_BLOB_HEIR_DEPTH,
  ): Promise<string[]> {
    const used = new Set(ids.filter((id) => blobIdInUse(this.sql, id)));
    const rest = ids.filter((id) => !used.has(id));
    if (rest.length > 0) {
      const heirs = this.blobHeirs();
      if (heirs.length > 0) {
        if (depth <= 0) {
          // Fail closed: past the heir depth limit we cannot prove the
          // remaining objects are unused, so treat them all as in use.
          return [...ids];
        }
        const answers = await Promise.all(
          heirs.map((heir): Promise<string[]> =>
            withRetry(() =>
              shardStub(this.env, heir).objectsInUse(rest, depth - 1),
            ),
          ),
        );
        answers.flat().forEach((id) => used.add(id));
      }
    }
    return ids.filter((id) => used.has(id));
  }

  /** Trashes objects the orphan sweep found unused: kv.ts trashOrphans. */
  async trashOrphans(blobs: readonly string[]): Promise<Result<string[]>> {
    const result = capture(() =>
      this.ctx.storage.transactionSync(() =>
        trashOrphans(this.sql, blobs, Date.now()),
      ),
    );
    await this.scheduleAlarm();
    return result;
  }

  private blobHeirs(): string[] {
    return this.sql
      .exec<{ shard: string }>("SELECT shard FROM blob_heirs")
      .toArray()
      .map((row) => row.shard);
  }

  /**
   * Old shard, when a promotion is abandoned before any copy took over:
   * serve the slots it fenced again (see promotion.ts unfenceSlots), and
   * forget the copies as heirs of its large values. Records the promotion
   * as ended, so that a fence of it arriving later is refused; a repeat
   * of this call, which may land at any later time, does nothing.
   */
  unfenceAfterPromotion(
    slots: readonly number[],
    mapVersion: number,
    copies: readonly string[],
    promotionId?: string,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        if (promotionId !== undefined) {
          if (hasEnded(this.sql, promotionId)) {
            return;
          }
          recordEnded(this.sql, promotionId, Date.now());
        }
        unfenceSlots(this.sql, slots, mapVersion);
        for (const copy of copies) {
          this.sql.exec("DELETE FROM blob_heirs WHERE shard = ?", copy);
        }
      }),
    );
  }

  /**
   * Old shard, once the copy serves: delete the rows of a slot it gave up.
   * Records the promotion (when named) as ended: a late fence of it finds
   * nothing to do.
   */
  purgeAfterPromotion(slot: number, promotionId?: string): Result<void> {
    return capture(() =>
      this.write(() => {
        purgeFencedSlot(this.sql, slot);
        if (promotionId !== undefined) {
          recordEnded(this.sql, promotionId, Date.now());
        }
      }),
    );
  }

  /**
   * Copy, when the Directory abandons a promotion: from now on refuse to
   * take over in it (see promotion.ts ended_promotions). `round` is the
   * Directory's abandonment round (absent from a Directory from before
   * rounds): an end of a round this copy has seen reopened is a late
   * retry, and records nothing. Nor does an end reaching a shard that is
   * no restored copy (one discarded, which forgot what it reopened): it
   * cannot take over, and once restored again it asks the Directory
   * first, which refuses while the promotion is being abandoned.
   * @returns whether this copy took over in it already, in which case the
   *   promotion cannot be abandoned and nothing is recorded.
   */
  endPromotion(promotionId: string, round?: number): boolean {
    return this.ctx.storage.transactionSync(() => {
      if (this.hasPromotion(promotionId)) {
        return true;
      }
      const copy = readBackupState(this.sql).restoredFrom !== null;
      if (copy && !isStaleEnd(this.sql, promotionId, round)) {
        recordEnded(this.sql, promotionId, Date.now());
      }
      return false;
    });
  }

  /**
   * Copy, when the Directory calls off abandoning a promotion because
   * another copy took over first: undo {@link endPromotion} of `round`
   * and every earlier one, so that this copy can take over too.
   * Idempotent; does nothing on a copy that took over (endPromotion
   * recorded nothing there).
   */
  reopenPromotion(promotionId: string, round?: number): void {
    this.ctx.storage.transactionSync(() => {
      if (!this.hasPromotion(promotionId)) {
        forgetEnded(this.sql, promotionId, round, Date.now());
      }
    });
  }

  /** Whether this shard took over in the promotion `promotionId`. */
  hasPromotion(promotionId: string): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM promotions WHERE promotion_id = ?", promotionId)
        .toArray().length > 0
    );
  }

  /**
   * Restored copy: take over `plan.slots` and become a live shard. From
   * here on it logs its changes and backs up to R2 under its own name, so
   * a snapshot of everything it holds is written straight away (if that
   * fails, the alarm takes one on its next run). Its alarm also starts
   * settling the holds it restored, by asking their coordinators.
   */
  async promoteCopy(plan: PromotionPlan): Promise<Result<void>> {
    const isDone = (): boolean => this.hasPromotion(plan.promotionId);
    const refusal = (): Result<void> | null => {
      const state = readBackupState(this.sql);
      if (state.restoredFrom === null || state.restoredLsn === null) {
        return refuse(
          `shard ${this.shardName()} is not a finished restored copy`,
        );
      }
      if (this.restoring) {
        return refuse(`shard ${this.shardName()} is being restored`);
      }
      if (!matchesPlan(state, plan)) {
        // Discarded and restored again since the plan was made: not the
        // copy the operator checked and asked to promote.
        return refuse(
          `shard ${this.shardName()} is no longer the restored copy the promotion was planned for`,
        );
      }
      return null;
    };
    if (!isDone()) {
      const early = refusal();
      if (early !== null) {
        return early;
      }
      // Only for the promotion the Directory has in progress for this
      // copy: a late call of an abandoned one (delayed, or from a run
      // that read the promotion before it was abandoned) must not take
      // over a copy that was restored again meanwhile.
      const current = await withRetry(() =>
        directoryStub(this.env).promotionOf(this.shardName(), "take over"),
      );
      if (current !== plan.promotionId) {
        return refuse(
          `promotion ${plan.promotionId} is not the one in progress for shard ${this.shardName()}`,
        );
      }
    }
    // Re-read: the await let other calls in.
    if (!isDone()) {
      const late = refusal();
      if (late !== null) {
        return late;
      }
      const adopted = capture(() =>
        this.ctx.storage.transactionSync(() => {
          // Abandoned meanwhile: endPromotion reached this copy first.
          requireNotEnded(this.sql, plan.promotionId);
          adoptSlots(this.sql, plan);
          // A late abort message must not drop a hold it restored: on the
          // shard as it was, a later attempt may have committed its leg.
          // The in-doubt check settles those (holds.ts abortLeg).
          markRestoredHolds(this.sql);
          // The same for prepared key-value parts: a later attempt may have
          // committed there (kv-txn.ts abortKvPart).
          markRestoredKvParts(this.sql);
          // Its own history starts here; the snapshot below covers all of
          // it, so the records of this very transaction need not ship.
          this.sql.exec("DELETE FROM changelog");
          this.sql.exec(
            `UPDATE backup_state
             SET shipped_lsn = ?, snapshot_lsn = 0, snapshot_at = 0,
                 restored_from = NULL, restored_lsn = NULL, restore_done = 0`,
            currentLsn(this.sql),
          );
          // Nor are they exported: the export of a promoted copy starts
          // here too (export.ts).
          advanceExport(this.sql, currentLsn(this.sql));
          this.sql.exec(
            "INSERT INTO promotions (promotion_id, promoted_at) VALUES (?, ?)",
            plan.promotionId,
            Date.now(),
          );
        }),
      );
      if (!adopted.ok) {
        return adopted;
      }
      log("info", "restored copy promoted", {
        shard: this.shardName(),
        promotionId: plan.promotionId,
        slots: plan.slots.length,
      });
    }
    if (readBackupState(this.sql).snapshotLsn === 0 && !this.snapshotRunning) {
      try {
        await this.runSnapshot();
      } catch (error) {
        log("error", "first snapshot after promotion failed", {
          shard: this.shardName(),
          ...errorFields(error),
        });
        this.armShipping();
      }
    }
    await this.scheduleAlarm();
    return { ok: true, value: undefined };
  }

  /**
   * Replays more of the source's log into a finished restored copy, up to
   * the end of the transaction at `lsn`, as if it had been restored there
   * in the first place. Only a copy nothing has changed since its restore
   * can be advanced (a cluster restore does so before trimming).
   */
  async advanceRestore(lsn: number): Promise<Result<RestoreReport>> {
    const invalid = (reason: string): Result<RestoreReport> => ({
      ok: false,
      error: { code: "invalid_request", reason },
    });
    const initial = readBackupState(this.sql);
    if (
      initial.restoredFrom === null ||
      initial.restoredLsn === null ||
      initial.restoreChanged ||
      this.restoring
    ) {
      return invalid(
        `shard ${this.shardName()} is not an unchanged, finished restored copy`,
      );
    }
    if (!Number.isSafeInteger(lsn) || lsn < initial.restoredLsn) {
      return invalid(
        `a copy restored to LSN ${initial.restoredLsn} cannot go back to ${lsn}`,
      );
    }
    const promotion = await withRetry(() =>
      directoryStub(this.env).promotionOf(this.shardName()),
    );
    // Re-read: the await let other calls in.
    const state = readBackupState(this.sql);
    if (
      state.restoredFrom === null ||
      state.restoredLsn === null ||
      state.restoreChanged ||
      this.restoring
    ) {
      return invalid(
        `shard ${this.shardName()} is no longer an unchanged, finished restored copy`,
      );
    }
    if (promotion !== null) {
      return invalid(
        `shard ${this.shardName()} is being promoted (promotion ${promotion}); it cannot be advanced while a promotion is in progress`,
      );
    }
    if (lsn < state.restoredLsn) {
      return invalid(
        `a copy restored to LSN ${state.restoredLsn} cannot go back to ${lsn}`,
      );
    }
    const source = state.restoredFrom;
    this.restoring = true;
    try {
      // Marked unfinished meanwhile: a replay that fails part way leaves
      // the copy at no LSN of its source, so it must be restored again.
      this.sql.exec("UPDATE backup_state SET restore_done = 0");
      const report = await restoreFromBackup(
        this.env.BACKUPS,
        source,
        this.sql,
        (apply) =>
          this.ctx.storage.transactionSync(() => {
            apply();
            this.sql.exec("DELETE FROM changelog");
          }),
        { lsn },
        state.restoredLsn,
      );
      this.sql.exec(
        "UPDATE backup_state SET restored_lsn = ?, restore_done = 1",
        report.restoredLsn,
      );
      const fromLsn: number = state.restoredLsn;
      const toLsn: number = report.restoredLsn;
      const sourceShard: string = source;
      log("info", "restored copy advanced", {
        shard: this.shardName(),
        sourceShard,
        fromLsn,
        toLsn,
      });
      return { ok: true, value: report };
    } catch (error) {
      if (error instanceof DomainError) {
        return {
          ok: false,
          error: { code: error.code, reason: error.message },
        };
      }
      // semguard: -domain-errors-not-thrown-over-rpc -- re-throws an infrastructure error: DomainErrors were returned just above
      throw error;
    } finally {
      this.restoring = false;
    }
  }

  // ---------------------------------------------------------------------
  // Restored copies in a cluster restore (cluster-restore.ts). Each method
  // works only on a finished restored copy, which stays inert: these
  // changes are not logged (promotion snapshots the copy whole).
  // ---------------------------------------------------------------------

  /** Copy: keep only `slots`, as `owned`; drop every other slot's rows. */
  trimRestoredCopy(slots: readonly number[]): Result<void> {
    return this.onRestoredCopy(() => trimCopy(this.sql, slots), true);
  }

  /** Copy: every hold it restored. */
  restoredHolds(): Result<Hold[]> {
    return this.onRestoredCopy(() => listHolds(this.sql));
  }

  /**
   * Copy: for each (account, transfer), the leg it holds as a ledger entry,
   * or null when the transfer is not in the account's ledger.
   */
  restoredEntries(
    keys: readonly { accountId: string; transferId: string }[],
  ): Result<(TransferLeg | null)[]> {
    return this.onRestoredCopy(() =>
      keys.map(({ accountId, transferId }) => {
        const entry = findEntry(this.sql, accountId, transferId);
        return entry === null
          ? null
          : {
              transferId,
              accountId,
              counterparty: entry.counterparty,
              amount: entry.amount,
              attempt: 0,
            };
      }),
    );
  }

  /**
   * Copy: commit or abort restored holds, as decided across the whole
   * restored cluster. Requires a trimmed copy (the slots must be owned).
   */
  settleRestoredHolds(
    decisions: readonly { leg: TransferLeg; commit: boolean }[],
  ): Result<void> {
    return this.onRestoredCopy(() => {
      for (const { leg, commit } of decisions) {
        if (commit) {
          commitLeg(this.sql, leg);
        } else {
          abortLeg(this.sql, leg, null);
        }
      }
    }, true);
  }

  /** Copy: every multi-slot transaction part it restored as prepared. */
  restoredKvParts(): Result<PreparedPart[]> {
    return this.onRestoredCopy(() => listParts(this.sql));
  }

  /**
   * Copy: which of these transactions it has a commit record for. A
   * single-key write may have used the same idempotency key as a
   * multi-slot transaction (its record is kept in its own slot, so the
   * transaction could still prepare elsewhere): a record counts only when
   * its fingerprint is the transaction's, and, when a slot is given, it
   * is in that slot. A bare id (from an older caller) matches by id alone.
   */
  restoredKvCommits(
    txns: readonly (
      string | { txnId: string; fingerprint: string; slot?: number }
    )[],
  ): Result<string[]> {
    return this.onRestoredCopy(() =>
      txns
        .filter((txn) =>
          typeof txn === "string"
            ? this.sql
                .exec(
                  "SELECT 1 FROM kv_commits WHERE idempotency_key = ? LIMIT 1",
                  txn,
                )
                .toArray().length > 0
            : txn.slot === undefined
              ? this.sql
                  .exec(
                    `SELECT 1 FROM kv_commits
                     WHERE idempotency_key = ? AND fingerprint = ? LIMIT 1`,
                    txn.txnId,
                    txn.fingerprint,
                  )
                  .toArray().length > 0
              : this.sql
                  .exec(
                    `SELECT 1 FROM kv_commits WHERE slot = ?
                     AND idempotency_key = ? AND fingerprint = ? LIMIT 1`,
                    txn.slot,
                    txn.txnId,
                    txn.fingerprint,
                  )
                  .toArray().length > 0,
        )
        .map((txn) => (typeof txn === "string" ? txn : txn.txnId)),
    );
  }

  /**
   * Copy: each key's latest item, or null when its slot is not in this
   * copy (the copy has no say about it), for restoring keys into the live
   * cluster (restore-keys.ts).
   */
  restoredItems(keys: readonly string[]): Result<(KvItem | null)[]> {
    return this.onRestoredCopy(() => {
      const held = new Set(
        listSlots(this.sql)
          .filter(
            (record) =>
              record.state === "owned" || record.state === "exporting",
          )
          .map((record) => record.slot),
      );
      const now = Date.now();
      return keys.map((key) =>
        held.has(slotOf(key)) ? latestItem(this.sql, key, now) : null,
      );
    });
  }

  /** Copy: a page of the live keys under a prefix (see kv.scanKeys). */
  restoredScan(scan: {
    prefix: string;
    after: string | null;
    limit: number;
  }): Result<KvScanPage> {
    return this.onRestoredCopy(() =>
      scanKeys(
        this.sql,
        { ...scan, snapshot: null, withValues: true },
        { now: Date.now(), waitForCommits: false, allowExporting: true },
      ),
    );
  }

  /** Copy: commit or abort restored parts, as decided cluster-wide. */
  settleRestoredKvParts(
    decisions: readonly { part: KvPartRef; commit: boolean }[],
  ): Result<void> {
    return this.onRestoredCopy(() => {
      for (const { part, commit } of decisions) {
        if (commit) {
          commitKvPart(this.sql, part, Date.now());
        } else {
          abortKvPart(this.sql, part, null);
        }
      }
    }, true);
  }

  /**
   * Runs `apply` in one transaction on a finished restored copy, keeping
   * the copy's change log empty like the restore itself does.
   */
  private onRestoredCopy<T>(apply: () => T, changes = false): Result<T> {
    const state = readBackupState(this.sql);
    if (
      state.restoredFrom === null ||
      state.restoredLsn === null ||
      this.restoring
    ) {
      return {
        ok: false,
        error: {
          code: "invalid_request",
          reason: `shard ${this.shardName()} is not a finished restored copy`,
        },
      };
    }
    return capture(() =>
      this.ctx.storage.transactionSync(() => {
        const value = apply();
        this.sql.exec("DELETE FROM changelog");
        if (changes) {
          this.sql.exec("UPDATE backup_state SET restore_done = 2");
        }
        return value;
      }),
    );
  }

  /** Fingerprints this shard's data, to compare a rebuilt copy with it. */
  digest(): ShardDigest {
    const { restoredFrom, restoredLsn } = readBackupState(this.sql);
    return {
      lsn: restoredFrom === null ? currentLsn(this.sql) : (restoredLsn ?? 0),
      tables: digestTables(this.sql),
    };
  }

  /** Lists one page of an account's entries. See {@link listEntries}. */
  listEntries(
    accountId: string,
    after: number,
    limit: number,
  ): Result<EntryPage> {
    return capture(() => listEntries(this.sql, accountId, after, limit));
  }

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

  // ---------------------------------------------------------------------
  // Slot ownership and migration. Called only by the Directory, which
  // drives the transitions in the order documented in slots.ts. Every
  // method is idempotent so the Directory can retry after any failure.
  // Each takes the move's id and fence (slot-moves.ts): a call older than
  // the newest the slot accepted is refused, so one that arrives late,
  // after the calls of later steps, changes nothing. `fence` is left out
  // only by a Directory that predates fences (UNFENCED).
  // ---------------------------------------------------------------------

  /** Bootstrap: take ownership of slots this shard has no record of. */
  assignSlots(slots: readonly number[], mapVersion: number): void {
    this.write(() => assignSlots(this.sql, slots, mapVersion));
  }

  /**
   * Source: start recording changes to `slot` so that it can be copied
   * while it still serves (see slot-moves.ts). Idempotent for one move.
   */
  beginSlotTracking(
    slot: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        beginTracking(this.sql, slot, moveId, fence);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /** Source: stop serving `slot` so that the rest can be copied. */
  beginSlotExport(
    slot: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        claimForExport(this.sql, slot, moveId, fence);
        if (!this.slotIs(slot, "exporting")) {
          requireNoParts(this.sql, slot);
        }
        beginExport(this.sql, slot);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /**
   * Source: read one page of the slot, either frozen or, during the live
   * pass, while it serves with tracking on for this move.
   */
  exportSlotPage(
    slot: number,
    cursor: SlotCursor,
    moveId: string,
    fence = UNFENCED,
  ): Result<SlotPage> {
    return capture(() => {
      requireFresh(this.sql, slot, moveId, fence);
      requireMove(this.sql, slot, moveId);
      if (!isTrackedFor(this.sql, slot, moveId)) {
        requireState(this.sql, slot, "exporting", "export a page of");
      }
      return exportSlotPage(this.sql, slot, cursor);
    });
  }

  /** Source: read one page of the frozen pass (rows changed while copying). */
  exportSlotDelta(
    slot: number,
    cursor: SlotCursor,
    moveId: string,
    fence = UNFENCED,
  ): Result<SlotPage> {
    return capture(() => {
      requireFresh(this.sql, slot, moveId, fence);
      requireState(this.sql, slot, "exporting", "export the changes of");
      const record = findSlotMove(this.sql, slot);
      if (record?.moveId !== moveId || !record.tracking) {
        throw new DomainError(
          "slot_state_conflict",
          `slot ${slot} has no changes recorded for move ${moveId}`,
        );
      }
      return exportDeltaPage(this.sql, slot, cursor);
    });
  }

  /**
   * Target: get ready to receive `slot`. Rows left behind by an earlier,
   * unfinished import of the same slot are cleared when the import starts
   * (not when it is retried), so a retry never discards copied pages. A
   * released slot, or one never held, opens only for a move newer than the
   * last that touched it; an import of an older move still open here is a
   * dead one (its move was aborted without this shard) and is replaced.
   */
  beginSlotImport(
    slot: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        const record = findSlotMove(this.sql, slot);
        if (
          this.slotIs(slot, "importing") &&
          (record === null || record.moveId === moveId)
        ) {
          return;
        }
        requireNewerMove(this.sql, slot, moveId, fence);
        beginImport(this.sql, slot);
        purgeSlot(this.sql, slot);
        claimForImport(this.sql, slot, moveId, fence);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /**
   * Target: store one page. Applying the same page twice is harmless. A
   * page of the live pass that arrives after the frozen pass began is
   * refused by its fence: it could put an older row over a newer one.
   */
  importSlotPage(
    slot: number,
    page: SlotPage,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        const before = currentLsn(this.sql);
        requireFresh(this.sql, slot, moveId, fence);
        requireState(this.sql, slot, "importing", "import a page into");
        requireMove(this.sql, slot, moveId);
        importSlotPage(this.sql, slot, page);
        recordFence(this.sql, slot, fence);
        // The page's rows were exported by the shard that committed them:
        // the export passes over them here (export.ts).
        recordImport(this.sql, before);
      }),
    );
  }

  /**
   * Target: the copy is complete and the new map is committed; serve. Holds
   * that arrived with the slot need this shard's alarm to watch them.
   */
  async activateSlot(
    slot: number,
    mapVersion: number,
    moveId: string,
    fence = UNFENCED,
  ): Promise<Result<void>> {
    const result = capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        requireMove(this.sql, slot, moveId);
        activateSlot(this.sql, slot, mapVersion);
        recordFence(this.sql, slot, fence);
      }),
    );
    await this.scheduleAlarm();
    return result;
  }

  /**
   * Source: the target owns the slot now. Marks it released and deletes its
   * rows in one transaction, so the shard never holds data for a slot it
   * has given up without knowing it.
   */
  releaseSlot(
    slot: number,
    mapVersion: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        requireMove(this.sql, slot, moveId);
        if (releaseSlot(this.sql, slot, mapVersion)) {
          // Tracking off first, so the purge is not recorded as changes.
          endTracking(this.sql, slot);
          purgeSlot(this.sql, slot);
        }
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /**
   * Target: an operator aborted the move before it committed. Drops the
   * rows copied so far and forgets the slot, and leaves the move's
   * tombstone (slot-moves.ts) even where nothing had arrived, so a late
   * beginSlotImport of it is refused. An import of an older move still
   * open here is dropped too: the call is fresh, so that move is dead. A
   * slot this shard owns or exports is not its import to abort: a call
   * naming another move changes nothing there. Idempotent.
   */
  abortSlotImport(
    slot: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        const record = findSlotMove(this.sql, slot);
        const ours =
          record === null || record.moveId === moveId || record.fence < fence;
        const state = findSlot(this.sql, slot)?.state;
        if (
          !ours ||
          (record !== null &&
            record.moveId !== moveId &&
            (state === "owned" || state === "exporting"))
        ) {
          return;
        }
        if (abortImport(this.sql, slot)) {
          purgeSlot(this.sql, slot);
        }
        markAborted(this.sql, slot, moveId, "target", fence);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /**
   * Source: an operator aborted the move before it committed. Serves the
   * slot again (if it was frozen), stops recording changes and leaves the
   * move's tombstone, so a late beginSlotTracking or beginSlotExport of it
   * is refused. The Directory aborts the target first, or gives up on a
   * target that keeps failing (abortMove); either way the target can never
   * come to own the slot, since no activateSlot was ever sent for a move
   * that did not commit. Idempotent.
   */
  abortSlotExport(
    slot: number,
    moveId: string,
    fence = UNFENCED,
  ): Result<void> {
    return capture(() =>
      this.write(() => {
        requireFresh(this.sql, slot, moveId, fence);
        const record = findSlotMove(this.sql, slot);
        if (
          record !== null &&
          record.moveId !== moveId &&
          record.fence >= fence
        ) {
          return;
        }
        abortExport(this.sql, slot);
        endTracking(this.sql, slot);
        markAborted(this.sql, slot, moveId, "source", fence);
        recordFence(this.sql, slot, fence);
      }),
    );
  }

  /** Lists this shard's slot records. For audits, operators and tests. */
  listSlots(): SlotRecord[] {
    return listSlots(this.sql);
  }

  // ---------------------------------------------------------------------

  /**
   * Asks the coordinator of one hold for its decision and applies it.
   *
   * The call to the coordinator is an await on another object, so other
   * requests may run meanwhile (including the very commit or abort this is
   * asking about). The decision is therefore applied in a fresh synchronous
   * transaction that re-reads the hold; commit and abort are idempotent.
   */
  private async resolveHold(hold: Hold): Promise<void> {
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
        shard: this.ctx.id.name,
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
  private async resolvePart(part: PreparedPart): Promise<void> {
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
            requireOwned(this.sql, part.slot);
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
        shard: this.ctx.id.name,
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
      requireOwned(this.sql, slotOf(hold.accountId));
      deferHold(this.sql, hold, Date.now() + IN_DOUBT_RETRY_DELAY_MS);
    }
  }

  /**
   * Runs a write in one synchronous SQLite transaction and makes sure the
   * alarm will ship the change records it produced. Every write of this
   * class goes through here, so no change can be left unshipped for lack
   * of an alarm.
   */
  private write<T>(apply: () => T): T {
    const result = this.ctx.storage.transactionSync(() => {
      const before = currentLsn(this.sql);
      const value = apply();
      markTransactionEnd(this.sql, before);
      return value;
    });
    this.armShipping();
    this.wakeWriteWaiters();
    return result;
  }

  /**
   * Resolves at the next write on this shard, or at `deadline`, whichever
   * comes first. Every write wakes every waiter: each reads its own slot
   * again, one indexed query, and waits on if nothing it wants landed. A
   * write that moved the slot away (a release, a freeze) wakes it too, so
   * it answers stale_map or slot_migrating at once and is routed on.
   */
  private nextWrite(deadline: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.writeWaiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
      this.writeWaiters.add(wake);
    });
  }

  private wakeWriteWaiters(): void {
    for (const wake of [...this.writeWaiters]) {
      wake();
    }
  }

  /**
   * Ensures an alarm is pending no later than one shipping delay from now.
   *
   * `alarmAt` is an in-memory note of the pending alarm, kept only to avoid
   * a storage write on every request. Losing it on eviction is harmless:
   * the alarm itself is durable, and the next write simply sets it again.
   */
  private armShipping(): void {
    const now = Date.now();
    const wanted = now + LOG_SHIP_DELAY_MS;
    if (this.alarmAt !== null && this.alarmAt > now && this.alarmAt <= wanted) {
      return;
    }
    this.alarmAt = wanted;
    // A storage write, queued with the transaction that just committed and
    // covered by the same output gate. waitUntil keeps the promise owned.
    this.ctx.waitUntil(
      this.ctx.storage.setAlarm(wanted).catch((error: unknown) => {
        if (this.alarmAt === wanted) {
          this.alarmAt = null;
        }
        log("warn", "arming shipping alarm failed", {
          shard: this.shardName(),
          ...errorFields(error),
        });
      }),
    );
  }

  /**
   * Collects values past their time-to-live in slots no write has visited,
   * and deletes the R2 objects of large values no restore can need any
   * more. A bounded amount per alarm run.
   */
  private async sweepExpired(): Promise<void> {
    const now = Date.now();
    for (const slot of slotsWithExpiredKeys(
      this.sql,
      now,
      EXPIRY_SLOTS_PER_ALARM,
    )) {
      this.write(() => {
        if (this.slotIs(slot, "owned")) {
          collectGarbage(this.sql, slot, now);
        }
      });
    }
    const due = this.sql
      .exec<{ blob: string }>(
        "SELECT blob FROM blob_trash WHERE delete_after <= ? ORDER BY delete_after LIMIT ?",
        now,
        BLOB_DELETES_PER_ALARM,
      )
      .toArray()
      .map((row) => row.blob);
    // An alarm that came for something else (shipping the log, say) does
    // not try the trash again before its wait is over.
    if (due.length > 0 && now >= this.blobRetryAt) {
      // Pushed back now, so that any return or throw below waits; cleared
      // once the pass has gone through.
      this.blobRetryAt = now + this.blobRetryDelay;
      this.blobRetryDelay = Math.min(
        this.blobRetryDelay * 2,
        BLOB_RETRY_MAX_MS,
      );
      // Resolve bucket ownership before liveness checks so we never do
      // cluster-wide RPCs or delete from a bucket owned by another deployment.
      const bucket = await this.ownedBucket();
      const beforeHeirs = this.blobHeirs();
      const directory = directoryStub(this.env);
      const beforeStatus = await withRetry(() => directory.status());
      if (beforeStatus.moves.length > 0 || beforeStatus.promotion !== null) {
        // Slots are changing hands: defer deletion until the map is stable.
        return;
      }
      const self = this.shardName();
      const shardsToCheck = new Set<string>([
        ...slotsByShard(beforeStatus.map).keys(),
        ...beforeHeirs,
      ]);
      shardsToCheck.delete(self);

      const kept = new Set<string>();
      for (const blob of due) {
        const id = blobObjectId(blob);
        if (
          this.sql
            .exec(
              `SELECT 1 FROM kv_versions
               WHERE blob IS NOT NULL AND substr(blob, instr(blob, ':') + 1) = ?
               LIMIT 1`,
              id,
            )
            .toArray().length > 0
        ) {
          kept.add(blob);
        }
      }
      const remaining = due.filter((blob) => !kept.has(blob));
      if (remaining.length > 0 && shardsToCheck.size > 0) {
        const answers = await Promise.all(
          [...shardsToCheck].map((shard) =>
            withRetry(() => shardStub(this.env, shard).blobsInUse(remaining)),
          ),
        );
        answers.flat().forEach((blob) => kept.add(blob));
      }
      // Re-check heirs and the directory fence after awaits so a concurrent
      // fenceForPromotion() or slot move / promotion cannot slip past.
      const beforeHeirSet = new Set(beforeHeirs);
      if (this.blobHeirs().some((heir) => !beforeHeirSet.has(heir))) {
        return;
      }
      const afterStatus = await withRetry(() => directory.status());
      if (
        afterStatus.moves.length > 0 ||
        afterStatus.promotion !== null ||
        afterStatus.map.version !== beforeStatus.map.version
      ) {
        return;
      }
      const doomed = due.filter((blob) => !kept.has(blob));
      if (doomed.length > 0) {
        await bucket.delete(doomed.map(blobObjectKey));
        const bytes: number = doomed.reduce(
          (sum, ref) => sum + blobSize(ref),
          0,
        );
        log("info", "large values deleted from the trash", {
          shard: this.shardName(),
          objects: doomed.length,
          bytes,
        });
      }
      for (const blob of due) {
        this.sql.exec("DELETE FROM blob_trash WHERE blob = ?", blob);
      }
      this.blobRetryAt = 0;
      this.blobRetryDelay = BLOB_RETRY_MIN_MS;
    }
  }

  /**
   * The export binding, when the export is configured; null otherwise.
   * Read through here so that a test can hand the shard a fake one.
   */
  protected exportBinding(): ExportSink | null {
    return this.env.EXPORT ?? null;
  }

  /**
   * The settings the export's residency rule reads (export.ts
   * `exportRefusal`): `JURISDICTION` and `EXPORT_LEAVES_JURISDICTION`.
   * A method so that a test can set them; workerd has no jurisdictions.
   */
  protected exportResidency(): {
    readonly jurisdiction: unknown;
    readonly acknowledged: unknown;
  } {
    return {
      jurisdiction: this.env.JURISDICTION,
      acknowledged: this.env.EXPORT_LEAVES_JURISDICTION,
    };
  }

  /**
   * The export binding when the export may run: configured, and allowed
   * by the residency rule. Logs a refusal once per instance.
   */
  private exportSink(): ExportSink | null {
    const binding = this.exportBinding();
    if (binding === null) {
      return null;
    }
    const { jurisdiction, acknowledged } = this.exportResidency();
    const refusal = exportRefusal(jurisdiction, acknowledged);
    if (refusal !== null) {
      if (!this.exportRefusalLogged) {
        this.exportRefusalLogged = true;
        if (refusal === "misconfigured") {
          log("error", "export refused: the JURISDICTION setting is invalid", {
            shard: this.shardName(),
          });
        } else {
          log(
            "error",
            "export refused: a jurisdiction is set and EXPORT_LEAVES_JURISDICTION does not repeat it",
            { shard: this.shardName() },
          );
        }
      }
      return null;
    }
    return binding;
  }

  /** The export's part of {@link backupStatus}. */
  private exportStatus(): Pick<
    BackupStatus,
    "exportActive" | "exportedLsn" | "exportPendingRecords"
  > {
    const state = readExportState(this.sql);
    return {
      exportActive: state.active,
      exportedLsn: state.exportedLsn,
      exportPendingRecords: state.active ? exportPendingCount(this.sql) : 0,
    };
  }

  /**
   * Turns the export on when the binding is there and off when it is not,
   * so that the log is kept for it only while it runs. Run before the log
   * is shipped, so that turned on, the export starts with the records R2
   * does not have yet.
   */
  private syncExportActive(): void {
    const wanted = this.exportSink() !== null;
    const wasActive = readExportState(this.sql).active;
    if (!wanted) {
      if (wasActive) {
        this.ctx.storage.transactionSync(() => {
          setExportActive(this.sql, false);
          truncateLog(this.sql);
        });
        log("info", "export to the pipeline stream turned off", {
          shard: this.shardName(),
        });
      }
      return;
    }
    if (!wasActive) {
      setExportActive(this.sql, true);
      const fromLsn: number = readExportState(this.sql).exportedLsn + 1;
      log("info", "export to the pipeline stream turned on", {
        shard: this.shardName(),
        fromLsn,
      });
    }
  }

  /**
   * Sends committed changes to the export stream, a bounded number of
   * batches per run (export.ts). A failed send waits before the next try,
   * doubling up to EXPORT_RETRY_MAX_MS; the records stay in the log
   * meanwhile.
   */
  private async exportChanges(): Promise<void> {
    const sink = this.exportSink();
    if (sink === null || !readExportState(this.sql).active) {
      return;
    }
    const skipped = this.ctx.storage.transactionSync(() => {
      const gap = capExportBacklog(this.sql);
      if (gap !== null) {
        truncateLog(this.sql);
      }
      return gap;
    });
    if (skipped !== null) {
      const fromLsn: number = skipped.fromLsn;
      const toLsn: number = skipped.toLsn;
      // The R2 log segments of the range still hold every record.
      log("error", "export backlog too large: change records skipped", {
        shard: this.shardName(),
        fromLsn,
        toLsn,
      });
      recordExport(this.env.METRICS, "skipped", toLsn - fromLsn + 1);
    }
    const now = Date.now();
    if (now < this.exportRetryAt) {
      return;
    }
    for (let batch = 0; batch < EXPORT_BATCHES_PER_ALARM; batch++) {
      let report: ExportBatchReport;
      try {
        report = await exportBatch(this.sql, sink, this.shardName(), (step) =>
          this.ctx.storage.transactionSync(step),
        );
      } catch (error) {
        this.exportRetryAt = Date.now() + this.exportRetryDelay;
        this.exportRetryDelay = Math.min(
          this.exportRetryDelay * 2,
          EXPORT_RETRY_MAX_MS,
        );
        recordExport(this.env.METRICS, "failed", 0);
        throw error;
      }
      if (report.gap !== null) {
        const fromLsn: number = report.gap.fromLsn;
        const toLsn: number = report.gap.toLsn;
        log("error", "export found change records missing from the log", {
          shard: this.shardName(),
          fromLsn,
          toLsn,
        });
      }
      if (report.changes === 0) {
        break;
      }
      if (report.sent > 0) {
        recordExport(this.env.METRICS, "sent", report.sent);
      }
    }
    this.exportRetryAt = 0;
    this.exportRetryDelay = EXPORT_RETRY_MIN_MS;
  }

  /** When the trash is next tried: its first due entry, after any wait. */
  private nextBlobTry(): number | null {
    const at = nextBlobDelete(this.sql);
    return at === null ? null : Math.max(at, this.blobRetryAt);
  }

  /**
   * Points the alarm at whichever work is due first: the earliest hold
   * check, or shipping when records are waiting. Leaves it unset when
   * there is nothing to do. The minimum delay keeps a hold that cannot be
   * resolved right now from spinning the alarm.
   */
  private async scheduleAlarm(): Promise<void> {
    const now = Date.now();
    const holdCheck = nextHoldCheck(this.sql);
    const partCheck = nextPartCheck(this.sql);
    const candidates = [
      ...(holdCheck === null
        ? []
        : [Math.max(holdCheck, now + IN_DOUBT_RETRY_DELAY_MS)]),
      ...(partCheck === null
        ? []
        : [Math.max(partCheck, now + IN_DOUBT_RETRY_DELAY_MS)]),
      ...(unshippedCount(this.sql) > 0 ? [now + LOG_SHIP_DELAY_MS] : []),
      ...(readExportState(this.sql).active && hasExportPending(this.sql)
        ? [Math.max(this.exportRetryAt, now + LOG_SHIP_DELAY_MS)]
        : []),
      ...[
        nextExpirySweep(this.sql),
        this.nextBlobTry(),
        nextLostLegExpiry(this.sql),
      ]
        .filter((at): at is number => at !== null)
        .map((at) => Math.max(at, now + LOG_SHIP_DELAY_MS)),
      // An unfinished snapshot carries on in the next run.
      ...(snapshotInProgress(this.sql) &&
      readBackupState(this.sql).restoredFrom === null
        ? [now + LOG_SHIP_DELAY_MS]
        : []),
    ];
    if (candidates.length === 0) {
      return;
    }
    this.alarmAt = Math.min(...candidates);
    await this.ctx.storage.setAlarm(this.alarmAt);
  }

  /**
   * The name this shard was addressed by; its prefix in the backup bucket.
   * Shards are always reached by name, so the fallback to the id is only
   * for completeness.
   */
  private shardName(): string {
    return this.ctx.id.name ?? this.ctx.id.toString();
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
      shard: this.ctx.id.name,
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
      shard: this.ctx.id.name,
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
      },
      "precondition_failed",
      now,
    );
  }

  private slotIs(slot: number, state: SlotRecord["state"]): boolean {
    return findSlot(this.sql, slot)?.state === state;
  }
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
