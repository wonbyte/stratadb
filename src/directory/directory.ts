/**
 * Directory: the single Durable Object that owns the authoritative shard
 * map and drives rebalancing.
 *
 * Why one object: changing who owns a slot must be decided in exactly one
 * place, in a total order. A singleton Durable Object gives that for free.
 * It is NOT on the request path: Workers route with the copy of the map in
 * KV (a hint) and only call the Directory when a shard tells them the hint
 * was wrong, or when KV has no map yet.
 *
 * Moving a slot from shard A to shard B is a small state machine, one row
 * per moving slot in the `moves` table:
 *
 *   pending    B.beginSlotImport, A.beginSlotTracking        -> live
 *   live       A.exportSlotPage -> B.importSlotPage, repeat  -> freezing
 *              (A still serves the slot and records what changes)
 *   freezing   A.beginSlotExport (A stops serving)           -> frozen
 *   frozen     A.exportSlotDelta -> B.importSlotPage, repeat -> committed
 *              (only the rows that changed during the live copy; the
 *               transition that follows the last page also writes the new
 *               map version, in the same transaction: the decision)
 *   committed  B.activateSlot                                -> activated
 *   activated  publish the map to KV, A.releaseSlot          -> (row deleted)
 *
 * An operator abort (see `abortMoves`) turns every move before `committed`
 * into:
 *
 *   aborting   B.abortSlotImport (drops the copy), then
 *              A.abortSlotExport (serves again)              -> (row deleted)
 *
 * If B keeps failing (ABORT_TARGET_MAX_FAILURES attempts in a row that
 * could not reach it), the abort stops waiting for it and lets A serve
 * again: a target that is gone for good must not keep the slot frozen. B
 * never serves the slot, as nothing ever told it to activate; see
 * `abortMove`.
 *
 * So the slot is unavailable only while the rows that changed during the
 * live copy are sent, not while all of it is. A move planned before the
 * live copy existed may still be in state `copying`, which copies the
 * whole slot frozen and then commits, as all moves once did.
 *
 * Every move has an id, sent with every shard call, so a shard can refuse
 * a call that belongs to some other move of the same slot.
 *
 * And every move has a fence, also sent with every shard call: a number
 * from one counter (`move_fence`) that only grows, taken anew by every
 * state change of the move, in the same write as the change (the step's
 * compare-and-set, or the abort). A call carries the fence of the state
 * its step started from. A shard keeps the highest fence it accepted per
 * slot and refuses lower ones (slot-moves.ts). That orders what nothing
 * else does: a call that a crashed or evicted step left in flight may land
 * after the calls of the steps that followed, even after the move was
 * aborted and forgotten, and it is then refused instead of freezing a
 * slot nobody will unfreeze, opening an import nobody will close, putting
 * a live page over the frozen pass, or reopening a released slot.
 * specs/slot-moves.spock checks this with such late calls.
 *
 * The Directory also drives the promotion of a restored copy into service
 * (one row in the `promotion` table; see `promote`), by the same rules,
 * and runs the sweep for R2 objects of large values that nothing
 * references (`sweepOrphans`, orphan-sweep.ts), which needs to know that no
 * slot changes hands while it asks the shards.
 *
 * The rules this follows
 *  - Persist before you act. Each state is in SQLite before the calls that
 *    belong to the next one are sent. After a crash or eviction the alarm
 *    picks the row up and repeats the step.
 *  - Every shard call made here is idempotent, so repeating a step is safe.
 *  - This object awaits other objects, so its own requests can interleave.
 *    Every state change therefore happens in a synchronous transaction that
 *    first RE-READS the row and only proceeds if it is still in the state
 *    the step started from (a compare-and-set). Two overlapping runs of the
 *    same step cannot both advance it.
 *  - One alarm per object: pending work lives in tables, and the alarm
 *    handler works through it, catches its own errors and reschedules
 *    itself (the platform gives up on a throwing alarm after 6 retries).
 */

import { DurableObject } from "cloudflare:workers";
import { ownedBucket } from "../core/bucket-owner";
import { loadConfig } from "../core/config";
import { capture, DomainError, unwrap, type Result } from "../core/errors";
import { errorFields, log } from "../core/log";
import { runMigrations, type Migration } from "../core/migrations";
import {
  busyRun,
  ORPHAN_SWEEP_MIGRATION_STATEMENTS,
  orphanSweepStatus,
  runOrphanSweep,
  type OrphanSweepRun,
  type OrphanSweepStatus,
  type SweepCluster,
  type SweepLimits,
} from "./orphan-sweep";
import { slotOf, SLOT_COUNT } from "../slots/partition";
import { matchesPlan, requireSlotsPresent } from "../shard/promotion";
import type { SlotRecord } from "../slots/ownership";
import { holdIfStranded, shardStub } from "../cluster/residency";
import { withRetry } from "../core/retry";
import type { Shard } from "../shard/shard";
import {
  INITIAL_SHARD_COUNT,
  initialShardMap,
  MAX_SHARD_COUNT,
  ownerOfSlot,
  planRebalance,
  SHARD_MAP_KV_KEY,
  shardNames,
  slotsByShard,
  type ShardMap,
} from "../cluster/shard-map";
import {
  FIRST_DELTA_CURSOR,
  FIRST_SLOT_CURSOR,
  type SlotCursor,
} from "../shard/slot-data";

// The name of the one Directory instance, DIRECTORY_NAME, is in shard-map.ts.

/** The stages of one slot move. See the module comment. */
export type MoveState =
  | "pending"
  | "live"
  | "freezing"
  | "frozen"
  | "copying"
  | "committed"
  | "activated"
  | "aborting";

/** One slot move in progress. */
export interface Move {
  readonly slot: number;
  /** Sent with every shard call of this move. */
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly state: MoveState;
  /** Where the copy stands, while `live`, `frozen` or `copying`. */
  readonly cursor: SlotCursor;
  /** The map version that assigns the slot to `to`. Set once committed. */
  readonly commitVersion: number | null;
  /**
   * The fence of the move's current state, sent with every shard call of
   * the step that state starts. See the module comment.
   */
  readonly fence: number;
  /**
   * While aborting: attempts in a row that could not reach the target, by
   * this move or any other aborting move to the same shard.
   */
  readonly abortFailures: number;
}

/** What the Directory knows, for operators and tests. */
export interface DirectoryStatus {
  readonly map: ShardMap;
  /** The map version last written to KV. */
  readonly publishedVersion: number;
  readonly moves: readonly Move[];
  /** The promotion in progress, if any. */
  readonly promotion: Promotion | null;
}

/** The stages of a promotion. See {@link Directory.promote}. */
export type PromotionState =
  "fencing" | "activating" | "committing" | "purging";

/** One side of a promotion: a shard and the slots it gives or takes. */
export interface PromotionPart {
  readonly shard: string;
  readonly slots: readonly number[];
  /**
   * For a copy: the restore it was planned from, checked again before it
   * takes over. Absent from a plan stored before this was recorded.
   */
  readonly restoredFrom?: string;
  readonly restoredLsn?: number;
}

/**
 * Restored copies being put into service in place of the shards they were
 * restored from: one copy for one source (`promote`), or a whole restored
 * cluster at once (`promoteCluster`).
 */
export interface Promotion {
  readonly id: string;
  /** The copy, or for a cluster the copies joined with ", ". */
  readonly copy: string;
  /** The source, or for a cluster the sources joined with ", ". */
  readonly source: string;
  /** Every slot that changes hands. */
  readonly slots: readonly number[];
  /** The copies and the slots each takes over. */
  readonly copies: readonly PromotionPart[];
  /** The live shards and the slots each gives up. */
  readonly sources: readonly PromotionPart[];
  /** The map version that hands the slots to the copy. */
  readonly version: number;
  readonly state: PromotionState;
  /** Per slot, the highest commit sequence of any source once fenced. */
  readonly sequences: Readonly<Record<number, number>> | null;
  /** Being abandoned: no copy may take over in it any more. */
  readonly abandoning: boolean;
}

/** What promoteCluster learns about each copy before planning. */
interface CopyFacts {
  readonly copy: string;
  readonly backup: { restoredFrom: string | null; restoredLsn: number | null };
  readonly records: readonly SlotRecord[];
  readonly pendingHolds: number;
}

/** What a finished promotion did. */
export interface PromotionReport {
  readonly copy: string;
  readonly source: string;
  /** How many slots the copy took over. */
  readonly slots: number;
  /** The map version that handed them over. */
  readonly mapVersion: number;
}

/** Result of asking for a rebalance. */
export interface RebalancePlan {
  /** The map version at the time of planning. */
  readonly version: number;
  /** How many slots will move. Zero when already balanced. */
  readonly plannedMoves: number;
}

/** Result of {@link Directory.abortMoves}. */
export interface AbortReport {
  /** Moves this call marked for abort. */
  readonly newlyAborted: number;
  /** Moves being undone, including ones marked by an earlier call. */
  readonly aborting: number;
  /** Committed moves, which finish instead. */
  readonly finishing: number;
}

/** What one call to {@link Directory.stepMoves} did. */
export type StepOutcome = "advanced" | "published" | "idle";

/**
 * Least time between two KV writes of the map during a rebalance, in
 * milliseconds. Workers KV accepts about one write per second to one key.
 */
const MIN_PUBLISH_INTERVAL_MS = 1_100;

/** Steps one alarm run performs before yielding to a fresh alarm. */
const MAX_STEPS_PER_ALARM = 64;
/** Delay before the alarm retries after a failed step, in milliseconds. */
const ALARM_RETRY_DELAY_MS = 2_000;
/** Maximum exponential backoff delay for alarm and per-move retries, in ms. */
const MAX_ALARM_RETRY_DELAY_MS = 60_000;
/** Maximum concurrent purgeAfterPromotion calls during a promotion's purging stage. */
const PURGE_CONCURRENCY = 8;
/** Cap on in-memory terminal promotion outcomes retained for concurrent callers. */
const MAX_RECORDED_PROMOTION_OUTCOMES = 64;
/**
 * Attempts in a row that may fail to reach the target of aborting moves
 * before their aborts go on without it. Each attempt is a few calls
 * (withRetry), and the alarm waits ALARM_RETRY_DELAY_MS between attempts:
 * over a minute in all, long enough to ride out a restart or a deploy.
 */
export const ABORT_TARGET_MAX_FAILURES = 30;

const DIRECTORY_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "shard map and moves",
    statements: [
      // Exactly one row. `state` is 'assigning' until every shard has been
      // told which slots it owns at bootstrap.
      `CREATE TABLE shard_map (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         version INTEGER NOT NULL,
         slots TEXT NOT NULL,
         state TEXT NOT NULL CHECK (state IN ('assigning', 'ready')),
         published_version INTEGER NOT NULL
       )`,
      `CREATE TABLE moves (
         slot INTEGER PRIMARY KEY,
         from_shard TEXT NOT NULL,
         to_shard TEXT NOT NULL,
         state TEXT NOT NULL
           CHECK (state IN ('pending', 'copying', 'committed', 'activated')),
         cursor TEXT NOT NULL,
         commit_version INTEGER
       )`,
    ],
  },
  {
    version: 2,
    name: "rebalance request",
    statements: [
      // Exactly one row: the most recent rebalance request and the plan it
      // got, so that a retry of the same request gets the same answer.
      `CREATE TABLE rebalance (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         shard_count INTEGER NOT NULL,
         version INTEGER NOT NULL,
         planned_moves INTEGER NOT NULL
       )`,
    ],
  },
  {
    version: 3,
    name: "move ids and the live copy",
    statements: [
      // SQLite cannot change a CHECK constraint in place: rebuild the
      // table. Moves already under way keep their state and get an id
      // derived from their slot; shards with no record of a move id accept
      // it. A pending move has not touched a shard yet, so it takes the
      // live-copy path; a later one finishes the old, fully frozen way.
      `CREATE TABLE moves_v3 (
         slot INTEGER PRIMARY KEY,
         move_id TEXT NOT NULL,
         from_shard TEXT NOT NULL,
         to_shard TEXT NOT NULL,
         state TEXT NOT NULL
           CHECK (state IN ('pending', 'live', 'freezing', 'frozen',
                            'copying', 'committed', 'activated')),
         cursor TEXT NOT NULL,
         commit_version INTEGER
       )`,
      `INSERT INTO moves_v3
         (slot, move_id, from_shard, to_shard, state, cursor, commit_version)
       SELECT slot, 'legacy-' || slot, from_shard, to_shard, state, cursor,
              commit_version
       FROM moves`,
      "DROP TABLE moves",
      "ALTER TABLE moves_v3 RENAME TO moves",
    ],
  },
  {
    version: 4,
    name: "promotion of a restored copy",
    statements: [
      // At most one row: the promotion in progress (see promote()).
      `CREATE TABLE promotion (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         promotion_id TEXT NOT NULL,
         copy TEXT NOT NULL,
         source TEXT NOT NULL,
         slots TEXT NOT NULL,
         version INTEGER NOT NULL,
         state TEXT NOT NULL
           CHECK (state IN ('fencing', 'activating', 'committing', 'purging')),
         sequences TEXT
       )`,
    ],
  },
  {
    version: 5,
    name: "aborting a move",
    statements: [
      // Rebuild to admit the 'aborting' state (see abortMoves()).
      `CREATE TABLE moves_v5 (
         slot INTEGER PRIMARY KEY,
         move_id TEXT NOT NULL,
         from_shard TEXT NOT NULL,
         to_shard TEXT NOT NULL,
         state TEXT NOT NULL
           CHECK (state IN ('pending', 'live', 'freezing', 'frozen',
                            'copying', 'committed', 'activated', 'aborting')),
         cursor TEXT NOT NULL,
         commit_version INTEGER
       )`,
      `INSERT INTO moves_v5
         (slot, move_id, from_shard, to_shard, state, cursor, commit_version)
       SELECT slot, move_id, from_shard, to_shard, state, cursor,
              commit_version
       FROM moves`,
      "DROP TABLE moves",
      "ALTER TABLE moves_v5 RENAME TO moves",
    ],
  },
  {
    version: 6,
    name: "promoting several copies at once",
    statements: [
      // JSON lists of PromotionPart. Null in a row written before this
      // migration, which promoted exactly `copy` in place of `source`.
      "ALTER TABLE promotion ADD COLUMN copies TEXT",
      "ALTER TABLE promotion ADD COLUMN sources TEXT",
    ],
  },
  {
    version: 7,
    name: "where the orphan sweep stands",
    statements: ORPHAN_SWEEP_MIGRATION_STATEMENTS,
  },
  {
    version: 8,
    name: "fences of slot moves",
    statements: [
      // Exactly one row: the last fence handed out (see the module
      // comment). Moves already under way take fence 1: every shard's
      // record starts at 0 (shard migration 18), so their next calls are
      // accepted, and every later state change takes 2 or more. A call a
      // Directory of the previous version left in flight carries no fence
      // and counts as 0, below all of these.
      `CREATE TABLE move_fence (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         last INTEGER NOT NULL
       )`,
      "INSERT INTO move_fence (id, last) VALUES (1, 1)",
      "ALTER TABLE moves ADD COLUMN fence INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE moves ADD COLUMN abort_failures INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    version: 9,
    name: "abandoning a promotion",
    statements: [
      // 1 once the promotion is being abandoned (see abandonPromotion):
      // no copy may take over in it any more.
      "ALTER TABLE promotion ADD COLUMN abandoning INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    version: 10,
    name: "rounds of abandoning a promotion",
    statements: [
      // Raised each time abandoning goes from 0 to 1. The copies' ends and
      // reopens carry it, so a late end of a round that was called off is
      // ignored (see abandonPromotion).
      "ALTER TABLE promotion ADD COLUMN abandon_round INTEGER NOT NULL DEFAULT 0",
    ],
  },
];

type MapRow = {
  version: number;
  slots: string;
  state: string;
  published_version: number;
};

type MoveRow = {
  slot: number;
  move_id: string;
  from_shard: string;
  to_shard: string;
  state: string;
  cursor: string;
  commit_version: number | null;
  fence: number;
  abort_failures: number;
};

const MOVE_STATES: readonly MoveState[] = [
  "pending",
  "live",
  "freezing",
  "frozen",
  "copying",
  "committed",
  "activated",
  "aborting",
];

/**
 * Whether a Durable Object call failed because the object runs code that
 * lacks the method: an older version, during a rolling deploy.
 */
export function isMissingMethod(error: unknown): boolean {
  return (
    error instanceof Error &&
    /RPC receiver does not implement/.test(error.message)
  );
}

/** A fence higher than every one handed out before. */
function nextFence(sql: SqlStorage): number {
  return sql
    .exec<{
      last: number;
    }>("UPDATE move_fence SET last = last + 1 RETURNING last")
    .one().last;
}

/**
 * A step's compare-and-set: moves `move` from state `from` to `to` with a
 * new fence (and, for `frozen`, the first cursor of its pass), only if it
 * is still in `from` with the fence the step read.
 */
type PromotionOutcome = "committed" | "abandoned" | "in_progress";

/**
 * Committed and activated moves are past the point of no return and finish
 * ahead of other states so they are never starved behind a blocked slot.
 */
function movePriority(state: MoveState): number {
  return state === "committed" || state === "activated" ? 0 : 1;
}

function moveOn(
  sql: SqlStorage,
  move: Move,
  from: MoveState,
  to: MoveState,
  cursor?: SlotCursor,
): void {
  const current = sql
    .exec<{ cursor: string }>(
      "SELECT cursor FROM moves WHERE slot = ? AND move_id = ? AND state = ? AND fence = ?",
      move.slot,
      move.id,
      from,
      move.fence,
    )
    .toArray()[0];
  if (current === undefined) {
    return;
  }
  sql.exec(
    "UPDATE moves SET state = ?, fence = ?, cursor = ? WHERE slot = ? AND move_id = ? AND fence = ?",
    to,
    nextFence(sql),
    cursor === undefined ? current.cursor : JSON.stringify(cursor),
    move.slot,
    move.id,
    move.fence,
  );
}

function toMove(row: MoveRow): Move {
  const state = MOVE_STATES.find((candidate) => candidate === row.state);
  if (state === undefined) {
    // Unreachable: the CHECK constraint only admits these states.
    throw new Error(`move of slot ${row.slot} has unknown state ${row.state}`);
  }
  return {
    slot: row.slot,
    id: row.move_id,
    from: row.from_shard,
    to: row.to_shard,
    state,
    // Written only by this class, always from a SlotCursor.
    cursor: JSON.parse(row.cursor) as SlotCursor,
    commitVersion: row.commit_version,
    fence: row.fence,
    abortFailures: row.abort_failures,
  };
}

/** The shard-map authority. See the module comment. */
export class Directory extends DurableObject<Cloudflare.Env> {
  private readonly sql: SqlStorage;

  /**
   * When this instance last wrote the map to KV. In memory only, for
   * throttling: losing it on eviction just allows one early write.
   */
  private lastPublishAt = 0;

  /**
   * Whether this instance is running the orphan sweep. In memory only:
   * after an eviction no run is under way.
   */
  private sweeping = false;

  /**
   * The tail of the promotion steps under way: every step of a promotion
   * (a caller's run and the alarm's) waits for the one before it, so two
   * runs never act on the same promotion at once. In memory only: after an
   * eviction no step is under way.
   */
  private promotionSteps: Promise<unknown> = Promise.resolve();

  /**
   * The tail of the move steps under way: overlapping calls and alarms wait
   * for the current step to finish before starting the next. In memory only.
   */
  private moveSteps: Promise<unknown> = Promise.resolve();

  /**
   * Per-slot retry backoff for failing moves so one blocked slot does not
   * starve unrelated ready slots. In memory only.
   */
  private readonly moveBackoffs = new Map<
    number,
    { failures: number; retryAfter: number }
  >();

  /** Consecutive failed alarm runs, for capped exponential backoff. */
  private alarmFailures = 0;

  /**
   * Terminal outcomes of recently finished or abandoned promotions, so
   * concurrent callers waiting on `serialisePromotion` learn the exact outcome.
   */
  private readonly promotionOutcomes = new Map<
    string,
    "committed" | "abandoned"
  >();

  /**
   * Slots already purged during a promotion's `purging` stage, keyed by
   * promotion id, so a mid-way failure does not re-purge them from scratch.
   */
  private readonly purgedPromotionSlots = new Map<string, Set<string>>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    runMigrations(ctx.storage, DIRECTORY_MIGRATIONS);
  }

  /**
   * Returns the authoritative shard map, creating and distributing version
   * 1 on the very first call.
   *
   * Bootstrap is safe to run more than once and concurrently: the map row
   * is created by a synchronous check-then-insert, and telling a shard its
   * initial slots is idempotent (see `assignSlots` in slots/ownership.ts).
   */
  async getMap(): Promise<ShardMap> {
    if (this.sql.exec("SELECT 1 FROM shard_map").toArray().length === 0) {
      // Check and insert are synchronous, so only one caller creates it.
      this.sql.exec(
        `INSERT INTO shard_map (id, version, slots, state, published_version)
         VALUES (1, 1, ?, 'assigning', 0)`,
        JSON.stringify(initialShardMap(INITIAL_SHARD_COUNT).slots),
      );
    }
    if (this.readMapRow().state === "assigning") {
      await this.assignInitialSlots();
    }
    return this.readMap();
  }

  /** Reports the map, the published version and all moves in progress. */
  async status(): Promise<DirectoryStatus> {
    const map = await this.getMap();
    return {
      map,
      publishedVersion: this.readMapRow().published_version,
      moves: this.readMoves(),
      promotion: this.readPromotion(),
    };
  }

  /**
   * The id of the promotion in progress if it names `shard` as a copy, or
   * null. A copy refuses to be discarded while one does (Shard.discardCopy),
   * and takes over only in this one (Shard.promoteCopy): not in one being
   * abandoned, which still keeps it from being discarded.
   */
  promotionOf(
    shard: string,
    purpose: "discard" | "take over" = "discard",
  ): string | null {
    const promotion = this.readPromotion();
    if (
      promotion === null ||
      !promotion.copies.some((part) => part.shard === shard) ||
      (purpose === "take over" && promotion.abandoning)
    ) {
      return null;
    }
    return promotion.id;
  }

  /**
   * Plans an even spread of all slots over the first `shardCount` shards
   * and starts moving. Returns at once; the alarm does the work.
   *
   * Refused while moves are in progress: planning against a map that is
   * still changing would move slots twice.
   */
  async rebalance(shardCount: number): Promise<Result<RebalancePlan>> {
    // Bootstrap first: it awaits, so it must come before the synchronous
    // plan-and-persist block below (no await between read and write).
    await this.getMap();
    const result = capture(() =>
      this.ctx.storage.transactionSync(() => this.planMoves(shardCount)),
    );
    if (result.ok && result.value.plannedMoves > 0) {
      await this.ctx.storage.setAlarm(Date.now());
    }
    return result;
  }

  /**
   * Aborts the rebalance in progress. Every move that has not committed is
   * marked `aborting` and undone by the alarm: its target drops the rows
   * copied so far and its source, if frozen, serves again. Moves that have
   * committed are past the point of no return and finish normally. The
   * remembered plan is forgotten, so any rebalance may be asked for once
   * the remaining moves are gone. Idempotent.
   */
  async abortMoves(): Promise<AbortReport> {
    const report = this.ctx.storage.transactionSync(() => {
      const uncommitted =
        "state IN ('pending', 'live', 'freezing', 'frozen', 'copying')";
      const slots = this.sql
        .exec<{ slot: number }>(`SELECT slot FROM moves WHERE ${uncommitted}`)
        .toArray();
      const aborting = slots.length;
      // A new fence each: the abort's calls must outrank every call the
      // move made before, so that none of those can undo the abort.
      for (const { slot } of slots) {
        this.sql.exec(
          `UPDATE moves SET state = 'aborting', fence = ?, abort_failures = 0
           WHERE slot = ?`,
          nextFence(this.sql),
          slot,
        );
      }
      this.sql.exec("DELETE FROM rebalance");
      const counts = this.sql
        .exec<{ state: string; n: number }>(
          "SELECT state, COUNT(*) AS n FROM moves GROUP BY state",
        )
        .toArray();
      const count = (match: (state: string) => boolean): number =>
        counts.filter((row) => match(row.state)).reduce((a, r) => a + r.n, 0);
      return {
        newlyAborted: aborting,
        aborting: count((state) => state === "aborting"),
        finishing: count((state) => state !== "aborting"),
      };
    });
    if (report.aborting + report.finishing > 0) {
      await this.ctx.storage.setAlarm(Date.now());
    }
    return report;
  }

  /**
   * Performs exactly one unit of pending work: one state transition of the
   * lowest-numbered moving slot, or one KV publish. The alarm calls this in
   * a loop; tests call it directly to stop between any two steps.
   *
   * @throws when a shard call fails. The step can simply be repeated.
   */
  async stepMoves(): Promise<StepOutcome> {
    return this.serialiseStepMoves(async () => {
      if (this.readPromotion() !== null) {
        await this.serialisePromotion(async () => {
          // Re-read inside: a run that held the lock may have moved it on.
          const promotion = this.readPromotion();
          if (promotion !== null) {
            await this.advancePromotion(promotion);
          }
        });
        return "advanced";
      }
      const moves = this.readMoves();
      const move = this.selectNextMove(moves, Date.now());
      if (move !== undefined) {
        try {
          await this.advance(move);
          this.moveBackoffs.delete(move.slot);
        } catch (error) {
          // If an aborting move just reached ABORT_TARGET_MAX_FAILURES,
          // clear backoffs for that target so moves immediately proceed to
          // unfreeze their sources instead of staying backed off.
          const updated =
            move.state === "aborting" &&
            move.abortFailures < ABORT_TARGET_MAX_FAILURES
              ? this.readMove(move.slot)
              : undefined;
          if (
            updated !== undefined &&
            updated.abortFailures >= ABORT_TARGET_MAX_FAILURES
          ) {
            this.clearTargetBackoffs(move.to);
          } else {
            const prev = this.moveBackoffs.get(move.slot);
            const failures = (prev?.failures ?? 0) + 1;
            const delay = Math.min(
              ALARM_RETRY_DELAY_MS * 2 ** (failures - 1),
              MAX_ALARM_RETRY_DELAY_MS,
            );
            this.moveBackoffs.set(move.slot, {
              failures,
              retryAfter: Date.now() + delay,
            });
          }
          throw error;
        }
        return "advanced";
      }
      if (await this.publishIfBehind()) {
        return "published";
      }
      return "idle";
    });
  }

  /**
   * Works through pending moves. Never throws: an alarm that throws is
   * retried by the platform only 6 times and then dropped, which would
   * strand a half-finished move. Errors are logged and the alarm is set
   * again with capped exponential backoff.
   */
  override async alarm(): Promise<void> {
    // An object of the deployment's earlier jurisdiction (residency.ts)
    // takes no step: its shards are not the ones it would call.
    if (
      (await holdIfStranded(this.ctx, this.env, this.env.DIRECTORY)) !== null
    ) {
      return;
    }
    // A failed move step backs off that move alone (moveBackoffs) and the
    // run goes on with the moves that are ready, so one unreachable shard
    // cannot hold up moves that do not touch it. Once only backed-off
    // moves are left, the alarm is set for the first of them.
    let alarmAt = Date.now();
    for (let step = 0; step < MAX_STEPS_PER_ALARM; step++) {
      const now = Date.now();
      const nextMove = this.nextMoveRetry(now);
      if (
        this.readPromotion() === null &&
        nextMove !== null &&
        nextMove > now
      ) {
        alarmAt = nextMove;
        break;
      }
      try {
        // semguard: -typescript/no-await-in-loop -- slot-move steps run in order: each reads the state the previous one stored
        if ((await this.stepMoves()) === "idle") {
          this.alarmFailures = 0;
          return;
        }
        this.alarmFailures = 0;
      } catch (error) {
        log("error", "rebalance step failed", errorFields(error));
        if (this.readPromotion() === null && this.readMoves().length > 0) {
          // The move is backed off now; the next round picks another.
          continue;
        }
        // A promotion or a publish failed: back off the whole run.
        this.alarmFailures += 1;
        alarmAt =
          Date.now() +
          Math.min(
            ALARM_RETRY_DELAY_MS * 2 ** (this.alarmFailures - 1),
            MAX_ALARM_RETRY_DELAY_MS,
          );
        break;
      }
    }
    await this.ctx.storage.setAlarm(alarmAt);
  }

  /**
   * When the next pending move may be stepped: `now` if one is not backed
   * off, the earliest retry time if all are, null if there are none.
   */
  private nextMoveRetry(now: number): number | null {
    let earliest: number | null = null;
    for (const move of this.readMoves()) {
      const retryAfter = this.moveBackoffs.get(move.slot)?.retryAfter ?? 0;
      if (retryAfter <= now) {
        return now;
      }
      earliest =
        earliest === null ? retryAfter : Math.min(earliest, retryAfter);
    }
    return earliest;
  }

  private serialiseStepMoves<T>(step: () => Promise<T>): Promise<T> {
    const run = this.moveSteps.then(step, step);
    this.moveSteps = run.catch(() => undefined);
    return run;
  }

  private selectNextMove(
    moves: readonly Move[],
    now: number,
  ): Move | undefined {
    if (moves.length === 0) {
      this.moveBackoffs.clear();
      return undefined;
    }
    const ready = moves.filter(
      (move) => (this.moveBackoffs.get(move.slot)?.retryAfter ?? 0) <= now,
    );
    const pool = ready.length > 0 ? ready : [...moves];
    pool.sort((a, b) => {
      const byPriority = movePriority(a.state) - movePriority(b.state);
      if (byPriority !== 0) {
        return byPriority;
      }
      if (ready.length === 0) {
        const byRetry =
          (this.moveBackoffs.get(a.slot)?.retryAfter ?? 0) -
          (this.moveBackoffs.get(b.slot)?.retryAfter ?? 0);
        if (byRetry !== 0) {
          return byRetry;
        }
      }
      return a.slot - b.slot;
    });
    return pool[0];
  }

  private clearTargetBackoffs(toShard: string): void {
    for (const { slot } of this.sql
      .exec<{ slot: number }>(
        "SELECT slot FROM moves WHERE state = 'aborting' AND to_shard = ?",
        toShard,
      )
      .toArray()) {
      this.moveBackoffs.delete(slot);
    }
  }

  /**
   * Runs the orphan sweep (orphan-sweep.ts) for a bounded time: carries on
   * with the pass under way, or starts one when it is due (`force`: now).
   * Does nothing in read-only mode or with `orphanSweepEnabled` off; a
   * failed step is logged and reported in `outcome`, not thrown. Called by
   * the Worker's Cron Trigger and by POST /admin/orphan-sweep; tests ask
   * for smaller `limits` to see a pass span several runs.
   */
  async sweepOrphans(
    force = false,
    limits: Partial<SweepLimits> = {},
  ): Promise<OrphanSweepRun> {
    if (this.sweeping) {
      return busyRun(Date.now());
    }
    this.sweeping = true;
    try {
      await this.getMap();
      const bucket = await ownedBucket(this.env.BACKUPS, this.env.DEPLOYMENT);
      return await runOrphanSweep(
        this.sql,
        bucket,
        this.sweepCluster(),
        await loadConfig(this.env),
        force,
        limits,
      );
    } finally {
      this.sweeping = false;
    }
  }

  /** Where the orphan sweep stands. */
  orphanSweepStatus(): OrphanSweepStatus {
    return orphanSweepStatus(this.sql);
  }

  private sweepCluster(): SweepCluster {
    return {
      fence: () => {
        const map = this.readMap();
        return {
          version: map.version,
          changing:
            this.readMoves().length > 0 || this.readPromotion() !== null,
          shards: [...slotsByShard(map).keys()],
          trashOf: (id) => ownerOfSlot(map, slotOf(id)),
        };
      },
      objectsInUse: (shard, ids) =>
        withRetry(() => this.shard(shard).objectsInUse([...ids])),
      trashOrphans: (shard, refs) =>
        this.callShard(shard, (stub) => stub.trashOrphans([...refs])),
    };
  }

  // Bootstrap

  private async assignInitialSlots(): Promise<void> {
    const map = this.readMap();
    await Promise.all(
      [...slotsByShard(map)].map(([shard, slots]) =>
        withRetry(() => this.shard(shard).assignSlots(slots, map.version)),
      ),
    );
    // Compare-and-set: harmless if a concurrent bootstrap got here first.
    this.sql.exec(
      "UPDATE shard_map SET state = 'ready' WHERE state = 'assigning'",
    );
    // Best effort. If KV is unavailable the alarm publishes later; until
    // then Workers simply ask the Directory.
    try {
      await this.publishIfBehind();
    } catch (error) {
      log("warn", "initial shard map publish failed", errorFields(error));
      await this.ctx.storage.setAlarm(Date.now() + ALARM_RETRY_DELAY_MS);
    }
  }

  // Planning

  /** Synchronous: reads the map and writes the plan with no await between. */
  private planMoves(shardCount: number): RebalancePlan {
    if (
      !Number.isSafeInteger(shardCount) ||
      shardCount < 1 ||
      shardCount > MAX_SHARD_COUNT
    ) {
      throw new DomainError(
        "invalid_request",
        `shardCount must be an integer between 1 and ${MAX_SHARD_COUNT}`,
      );
    }
    if (this.readPromotion() !== null) {
      throw new DomainError(
        "rebalance_in_progress",
        "a promotion of a restored copy is in progress",
      );
    }
    if (this.readMoves().length > 0) {
      // The same request again (its reply was lost and it was retried) is
      // answered with the plan already in progress. Only a DIFFERENT target
      // is refused, because planning against a map that is still changing
      // would move slots twice.
      const current = this.sql
        .exec<{ shard_count: number; version: number; planned_moves: number }>(
          "SELECT shard_count, version, planned_moves FROM rebalance",
        )
        .toArray()[0];
      if (current?.shard_count === shardCount) {
        return {
          version: current.version,
          plannedMoves: current.planned_moves,
        };
      }
      throw new DomainError(
        "rebalance_in_progress",
        "a rebalance to a different shard count is already in progress",
      );
    }
    const map = this.readMap();
    const moves = planRebalance(map, shardNames(shardCount));
    this.sql.exec(
      `INSERT OR REPLACE INTO rebalance (id, shard_count, version, planned_moves)
       VALUES (1, ?, ?, ?)`,
      shardCount,
      map.version,
      moves.length,
    );
    for (const move of moves) {
      this.sql.exec(
        `INSERT INTO moves
           (slot, move_id, from_shard, to_shard, state, cursor, fence)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
        move.slot,
        crypto.randomUUID(),
        move.from,
        move.to,
        JSON.stringify(FIRST_SLOT_CURSOR),
        nextFence(this.sql),
      );
    }
    return { version: map.version, plannedMoves: moves.length };
  }

  // The move state machine

  private async advance(move: Move): Promise<void> {
    switch (move.state) {
      case "pending":
        return this.startCopy(move);
      case "live":
        return this.copyPage(move, "live");
      case "freezing":
        return this.freeze(move);
      case "frozen":
        return this.copyPage(move, "frozen");
      case "copying":
        return this.copyPage(move, "copying");
      case "committed":
        return this.activate(move);
      case "activated":
        return this.release(move);
      case "aborting":
        return this.abortMove(move);
    }
  }

  /** pending -> live: open the target, then start tracking on the source. */
  private async startCopy(move: Move): Promise<void> {
    // Target first. Opening it changes nothing anyone can see, and if it
    // refuses (it already holds the slot in some other state) nothing has
    // happened on the source. Tracking must be on before the first page is
    // read, so that every change the live copy could miss is recorded.
    await this.callShard(move.to, (shard) =>
      shard.beginSlotImport(move.slot, move.id, move.fence),
    );
    await this.callShard(move.from, (shard) =>
      shard.beginSlotTracking(move.slot, move.id, move.fence),
    );
    moveOn(this.sql, move, "pending", "live");
  }

  /** freezing -> frozen: the source stops serving the slot. */
  private async freeze(move: Move): Promise<void> {
    await this.callShard(move.from, (shard) =>
      shard.beginSlotExport(move.slot, move.id, move.fence),
    );
    moveOn(this.sql, move, "freezing", "frozen", FIRST_DELTA_CURSOR);
  }

  /**
   * Copies one page. After the last page of the live copy, moves on to
   * freezing. After the last page of a frozen copy, commits: the new map
   * version and the move's `committed` state are written in one
   * transaction. That write is the point of no return, and it happens
   * before the target is told to serve.
   */
  private async copyPage(
    move: Move,
    pass: "live" | "frozen" | "copying",
  ): Promise<void> {
    const page = await this.callShard(move.from, (shard) =>
      pass === "frozen"
        ? shard.exportSlotDelta(move.slot, move.cursor, move.id, move.fence)
        : shard.exportSlotPage(move.slot, move.cursor, move.id, move.fence),
    );
    await this.callShard(move.to, (shard) =>
      shard.importSlotPage(move.slot, page, move.id, move.fence),
    );

    this.ctx.storage.transactionSync(() => {
      // Re-check after the awaits: only advance from the exact cursor this
      // page was read at, so an overlapping run cannot skip or repeat work.
      const current = this.readMove(move.slot);
      if (
        current?.state !== pass ||
        current.id !== move.id ||
        current.fence !== move.fence ||
        JSON.stringify(current.cursor) !== JSON.stringify(move.cursor)
      ) {
        return;
      }
      if (page.next !== null) {
        // The same pass goes on: same state, same fence.
        this.sql.exec(
          "UPDATE moves SET cursor = ? WHERE slot = ?",
          JSON.stringify(page.next),
          move.slot,
        );
        return;
      }
      if (pass === "live") {
        moveOn(this.sql, move, "live", "freezing");
        return;
      }
      const map = this.readMap();
      const slots = [...map.slots];
      slots[move.slot] = move.to;
      const version: number = map.version + 1;
      this.sql.exec(
        "UPDATE shard_map SET version = ?, slots = ?",
        version,
        JSON.stringify(slots),
      );
      this.sql.exec(
        `UPDATE moves SET state = 'committed', commit_version = ?, fence = ?
         WHERE slot = ?`,
        version,
        nextFence(this.sql),
        move.slot,
      );
      // Never the move's cursor: a key, an account id, an idempotency key
      // or a transfer id (THREAT-MODEL.md G1).
      log("info", "slot move committed", {
        slot: move.slot,
        moveId: move.id,
        fromShard: move.from,
        toShard: move.to,
        state: move.state,
        fence: move.fence,
        commitVersion: move.commitVersion,
        version,
      });
    });
  }

  /** committed -> activated: the target starts serving the slot. */
  private async activate(move: Move): Promise<void> {
    const version = this.requireCommitVersion(move);
    await this.callShard(move.to, (shard) =>
      shard.activateSlot(move.slot, version, move.id, move.fence),
    );
    moveOn(this.sql, move, "committed", "activated");
  }

  /**
   * activated -> done: publish the new map, then let the source delete its
   * copy. Publishing first shortens the time Workers spend being bounced
   * off the old owner.
   */
  private async release(move: Move): Promise<void> {
    const version = this.requireCommitVersion(move);
    await this.publishOpportunistically();
    await this.callShard(move.from, (shard) =>
      shard.releaseSlot(move.slot, version, move.id, move.fence),
    );
    this.sql.exec(
      "DELETE FROM moves WHERE slot = ? AND state = 'activated' AND move_id = ? AND fence = ?",
      move.slot,
      move.id,
      move.fence,
    );
  }

  /**
   * aborting -> done: the target drops what it copied, then the source
   * serves again. Target first, as a second line of defence: the target
   * cannot activate anyway, since activateSlot is only ever sent for a
   * committed move, and a committed move is never aborted.
   *
   * That is also why the target need not answer. A target that is gone
   * for good would otherwise keep the source frozen for ever. So after
   * ABORT_TARGET_MAX_FAILURES attempts in a row that could not reach it,
   * counted per target shard (a refusal from a target that answers does
   * not count: that is a bug to see in the logs, and it is retried like
   * any other), the abort goes on without it. Whatever the target holds
   * stays an import that never serves; a late call of this move that
   * reaches it finds the abort's tombstone if the abort got there after
   * all, or leaves a copy that the next import of the slot to that shard
   * replaces (beginSlotImport) and that no read or write ever sees. The map
   * never changed, so Workers kept routing the slot to the source
   * throughout.
   */
  private async abortMove(move: Move): Promise<void> {
    if (move.abortFailures < ABORT_TARGET_MAX_FAILURES) {
      try {
        await this.callShard(move.to, (shard) =>
          shard.abortSlotImport(move.slot, move.id, move.fence),
        );
      } catch (error) {
        if (!(error instanceof DomainError)) {
          // Counted for every aborting move to that shard: the attempts
          // tell whether the shard is gone, not this move, so the other
          // slots of a dead target need not wait out the bound each. A
          // refusal is not counted: the target answered, and going on
          // without it could leave two shards that own the slot. The
          // move's own backoff keeps it from holding up the others.
          this.sql.exec(
            `UPDATE moves SET abort_failures = abort_failures + 1
             WHERE state = 'aborting' AND to_shard = ?`,
            move.to,
          );
        }
        throw error;
      }
      this.sql.exec(
        "UPDATE moves SET abort_failures = 0 WHERE state = 'aborting' AND to_shard = ?",
        move.to,
      );
    } else {
      log("warn", "slot move aborted without its target", {
        slot: move.slot,
        moveId: move.id,
        fromShard: move.from,
        toShard: move.to,
        state: move.state,
        fence: move.fence,
        commitVersion: move.commitVersion,
      });
    }
    await this.callShard(move.from, (shard) =>
      shard.abortSlotExport(move.slot, move.id, move.fence),
    );
    this.sql.exec(
      "DELETE FROM moves WHERE slot = ? AND state = 'aborting' AND move_id = ? AND fence = ?",
      move.slot,
      move.id,
      move.fence,
    );
    log("info", "slot move aborted", {
      slot: move.slot,
      moveId: move.id,
      fromShard: move.from,
      toShard: move.to,
      state: move.state,
      fence: move.fence,
      commitVersion: move.commitVersion,
    });
  }

  private requireCommitVersion(move: Move): number {
    if (move.commitVersion === null) {
      throw new Error(`move of slot ${move.slot} has no commit version`);
    }
    return move.commitVersion;
  }

  // Promotion of a restored copy (see promotion.ts for the shard side)

  /**
   * Puts the restored copy `copy` into service in place of the shard it
   * was restored from, which must still be in the map: the copy takes over
   * every slot the source owns, and the source is left owning nothing and
   * holding no rows. Whatever the source took in after the restore point
   * is not in the copy (it is still in the source's backup in R2).
   *
   *   fencing     source.fenceForPromotion: stops serving, keeps its rows,
   *               reports its commit sequences             -> activating
   *   activating  copy.promoteCopy                          -> committing
   *   committing  a new map hands the slots to the copy     -> purging
   *   purging     source.purgeAfterPromotion, slot by slot  -> (row deleted)
   *
   * Refused while slots are moving, and rebalancing is refused while this
   * runs. The plan is persisted before any shard is called and every step
   * is idempotent, so a failed step is repeated by the alarm, and calling
   * this again for the same copy resumes it. The source's slots are
   * unavailable from the fence until the new map is committed, normally
   * well under a second.
   *
   * Runs every step before answering, so a reply means it is done.
   * @throws when a shard call fails; the alarm carries on from there.
   */
  async promote(copy: string): Promise<Result<PromotionReport>> {
    await this.getMap();
    let promotion = this.readPromotion();
    if (
      promotion !== null &&
      (promotion.copies.length !== 1 || promotion.copy !== copy)
    ) {
      return {
        ok: false,
        error: {
          code: "rebalance_in_progress",
          reason: `a promotion of ${promotion.copy} is already in progress`,
        },
      };
    }
    if (promotion === null) {
      // Ask the copy first: these awaits must come before the synchronous
      // check-and-insert, which re-reads the map and the moves itself.
      const [backup, records] = await Promise.all([
        withRetry(() => this.shard(copy).backupStatus()),
        withRetry(() => this.shard(copy).listSlots()),
      ]);
      const planned = capture(() =>
        this.ctx.storage.transactionSync(() =>
          this.planPromotion(copy, backup, records),
        ),
      );
      if (!planned.ok) {
        return planned;
      }
      promotion = planned.value;
    }
    return this.runPromotion(promotion);
  }

  /**
   * Puts a whole restored cluster into service at once (see
   * cluster-restore.ts): `copies` together take over every slot, each the
   * slots it holds, and every shard in the map today gives up all of its
   * own. Same steps as {@link promote}, over all of them, with one new map
   * version: every source is fenced before any copy serves, so no write
   * lands on the old cluster once the restored one has started.
   *
   * Each copy must be a finished restored copy that holds only `owned`
   * slots and no holds (cluster-restore.ts trims and settles them), and
   * between them the copies must hold every slot exactly once.
   */
  async promoteCluster(
    copies: readonly string[],
  ): Promise<Result<PromotionReport>> {
    await this.getMap();
    // semguard: -keys-compared-in-sqlite-order -- shard names are ASCII, and only compared for equality
    const wanted = [...new Set(copies)].sort();
    let promotion = this.readPromotion();
    if (promotion !== null) {
      // semguard: -keys-compared-in-sqlite-order -- shard names are ASCII, and only compared for equality
      const current = promotion.copies.map((part) => part.shard).sort();
      if (JSON.stringify(current) !== JSON.stringify(wanted)) {
        return {
          ok: false,
          error: {
            code: "rebalance_in_progress",
            reason: `a promotion of ${promotion.copy} is already in progress`,
          },
        };
      }
    } else {
      const facts = await Promise.all(
        wanted.map(async (copy) => {
          const [backup, records, audit] = await Promise.all([
            withRetry(() => this.shard(copy).backupStatus()),
            withRetry(() => this.shard(copy).listSlots()),
            withRetry(() => this.shard(copy).auditLedger()),
          ]);
          return {
            copy,
            backup,
            records,
            pendingHolds: audit.pendingHolds,
          } satisfies CopyFacts;
        }),
      );
      const planned = capture(() =>
        this.ctx.storage.transactionSync(() =>
          this.planClusterPromotion(facts),
        ),
      );
      if (!planned.ok) {
        return planned;
      }
      promotion = planned.value;
    }
    return this.runPromotion(promotion);
  }

  /**
   * Runs a planned promotion to the end. When a step fails (a shard cannot
   * be reached, or a slot is waiting for a transaction to be decided), the
   * alarm carries on and the caller is told to send the request again.
   */
  private async runPromotion(
    promotion: Promotion,
  ): Promise<Result<PromotionReport>> {
    let outcome: PromotionOutcome;
    try {
      outcome = await this.serialisePromotion(
        async (): Promise<PromotionOutcome> => {
          let terminal: PromotionOutcome = "in_progress";
          // Always from the stored row, never from what was read before the
          // lock: another run may have advanced or abandoned it meanwhile.
          for (
            let step = this.readPromotion();
            step !== null && step.id === promotion.id;
            step = this.readPromotion()
          ) {
            // semguard: -typescript/no-await-in-loop -- promotion steps run in order: each reads the row the previous one stored
            terminal = await this.advancePromotion(step);
          }
          if (terminal !== "in_progress") {
            return terminal;
          }
          const recorded = this.promotionOutcomes.get(promotion.id);
          if (recorded !== undefined) {
            return recorded;
          }
          if (this.readPromotion()?.id === promotion.id) {
            return "in_progress";
          }
          return this.readMap().version >= promotion.version
            ? "committed"
            : "abandoned";
        },
      );
    } catch (error) {
      await this.ctx.storage.setAlarm(Date.now() + ALARM_RETRY_DELAY_MS);
      log("warn", "promotion step failed; the alarm carries on", {
        promotionId: promotion.id,
        ...errorFields(error),
      });
      return {
        ok: false,
        error: {
          code: "unavailable",
          reason:
            "the promotion is under way but a step failed (logged); the Directory keeps trying, and sending the request again resumes it",
        },
      };
    }
    if (outcome === "abandoned") {
      // Abandoned: its copy is gone (see abandonPromotion).
      return {
        ok: false,
        error: {
          code: "promotion_refused",
          reason: `${promotion.copy} is no longer a restored copy; the promotion was abandoned and ${promotion.source} serves its slots again`,
        },
      };
    }
    if (outcome !== "committed") {
      return {
        ok: false,
        error: {
          code: "unavailable",
          reason:
            "the promotion is still in progress; sending the request again resumes it",
        },
      };
    }
    // Best effort, like every publish: Workers also learn the new map from
    // the sources' stale_map answers.
    await this.publishOpportunistically();
    return {
      ok: true,
      value: {
        copy: promotion.copy,
        source: promotion.source,
        slots: promotion.slots.length,
        mapVersion: promotion.version,
      },
    };
  }

  /**
   * Runs `step` once every promotion step queued before it has finished,
   * whether that one succeeded or failed.
   */
  private serialisePromotion<T>(step: () => Promise<T>): Promise<T> {
    const run = this.promotionSteps.then(step, step);
    this.promotionSteps = run.catch(() => undefined);
    return run;
  }

  /** Refuses a plan while another promotion is stored. */
  private requireNoPromotion(): void {
    const promotion = this.readPromotion();
    if (promotion !== null) {
      throw new DomainError(
        "rebalance_in_progress",
        `a promotion of ${promotion.copy} is already in progress`,
      );
    }
  }

  /** Synchronous: checks a cluster promotion and persists the plan. */
  private planClusterPromotion(facts: readonly CopyFacts[]): Promotion {
    const refuse = (reason: string): never => {
      throw new DomainError("promotion_refused", reason);
    };
    this.requireNoPromotion();
    if (this.readMoves().length > 0) {
      throw new DomainError(
        "rebalance_in_progress",
        "slots are being moved; promote once the rebalance is done",
      );
    }
    if (facts.length === 0) {
      return refuse("no copies named");
    }
    const map = this.readMap();
    const holder = new Array<string | undefined>(SLOT_COUNT);
    const copies: PromotionPart[] = [];
    for (const { copy, backup, records, pendingHolds } of facts) {
      if (backup.restoredFrom === null || backup.restoredLsn === null) {
        return refuse(`${copy} is not a finished restored copy`);
      }
      if (map.slots.includes(copy)) {
        return refuse(`${copy} is already in the shard map`);
      }
      if (pendingHolds > 0) {
        return refuse(`${copy} still has ${pendingHolds} unsettled holds`);
      }
      const slots: number[] = [];
      for (const record of records) {
        if (record.state !== "owned") {
          return refuse(
            `${copy} has slot ${record.slot} in state ${record.state}; only trimmed copies can be promoted together`,
          );
        }
        const other = holder[record.slot];
        if (other !== undefined) {
          return refuse(`slot ${record.slot} is in both ${other} and ${copy}`);
        }
        holder[record.slot] = copy;
        slots.push(record.slot);
      }
      copies.push({
        shard: copy,
        slots,
        restoredFrom: backup.restoredFrom,
        restoredLsn: backup.restoredLsn,
      });
    }
    const missing = map.slots.flatMap((_, slot) =>
      holder[slot] === undefined ? [slot] : [],
    );
    if (missing.length > 0) {
      return refuse(
        `no copy holds slots ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ", ..." : ""}`,
      );
    }
    const sources = [...slotsByShard(map)].map(([shard, slots]) => ({
      shard,
      slots,
    }));
    return this.insertPromotion(copies, sources, map.version + 1);
  }

  /** Persists a new promotion plan, state `fencing`. */
  private insertPromotion(
    copies: readonly PromotionPart[],
    sources: readonly PromotionPart[],
    version: number,
  ): Promotion {
    const promotion: Promotion = {
      id: crypto.randomUUID(),
      copy: copies.map((part) => part.shard).join(", "),
      source: sources.map((part) => part.shard).join(", "),
      slots: copies.flatMap((part) => part.slots).sort((a, b) => a - b),
      copies,
      sources,
      version,
      state: "fencing",
      sequences: null,
      abandoning: false,
    };
    this.sql.exec(
      `INSERT INTO promotion
         (id, promotion_id, copy, source, slots, version, state, copies,
          sources)
       VALUES (1, ?, ?, ?, ?, ?, 'fencing', ?, ?)`,
      promotion.id,
      promotion.copy,
      promotion.source,
      JSON.stringify(promotion.slots),
      version,
      JSON.stringify(copies),
      JSON.stringify(sources),
    );
    log("info", "promotion planned", {
      promotionId: promotion.id,
      copy: promotion.copy,
      sourceShard: promotion.source,
      slots: promotion.slots.length,
    });
    return promotion;
  }

  /** Synchronous: checks the preconditions and persists the plan. */
  private planPromotion(
    copy: string,
    backup: { restoredFrom: string | null; restoredLsn: number | null },
    records: readonly SlotRecord[],
  ): Promotion {
    const refuse = (reason: string): never => {
      throw new DomainError("promotion_refused", reason);
    };
    this.requireNoPromotion();
    if (this.readMoves().length > 0) {
      throw new DomainError(
        "rebalance_in_progress",
        "slots are being moved; promote once the rebalance is done",
      );
    }
    const map = this.readMap();
    const source = backup.restoredFrom;
    if (source === null) {
      return refuse(`${copy} is not a restored copy`);
    }
    if (backup.restoredLsn === null) {
      return refuse(`the restore into ${copy} has not finished`);
    }
    if (map.slots.includes(copy)) {
      return refuse(`${copy} is already in the shard map`);
    }
    const slots = map.slots.flatMap((owner, slot) =>
      owner === source ? [slot] : [],
    );
    if (slots.length === 0) {
      return refuse(
        `${source}, which ${copy} was restored from, owns no slots in the shard map`,
      );
    }
    requireSlotsPresent(records, slots);
    return this.insertPromotion(
      [
        {
          shard: copy,
          slots,
          restoredFrom: source,
          restoredLsn: backup.restoredLsn,
        },
      ],
      [{ shard: source, slots }],
      map.version + 1,
    );
  }

  /** Whether `promotion` is still the stored one, in state `state`. */
  private isCurrent(promotion: Promotion, state: PromotionState): boolean {
    const stored = this.readPromotion();
    return stored?.id === promotion.id && stored.state === state;
  }

  private recordPromotionOutcome(
    promotionId: string,
    outcome: "committed" | "abandoned",
  ): void {
    this.promotionOutcomes.set(promotionId, outcome);
    if (this.promotionOutcomes.size > MAX_RECORDED_PROMOTION_OUTCOMES) {
      const oldest = this.promotionOutcomes.keys().next().value;
      if (oldest !== undefined) {
        this.promotionOutcomes.delete(oldest);
      }
    }
  }

  private async advancePromotion(
    promotion: Promotion,
  ): Promise<PromotionOutcome> {
    // Every step acts only on the stored row as it is now, checked again
    // after each await: a caller may hold a promotion read earlier, since
    // advanced or abandoned (and another planned in its place).
    if (!this.isCurrent(promotion, promotion.state)) {
      return "in_progress";
    }
    switch (promotion.state) {
      case "fencing": {
        // Every source, before any copy serves. Each fence is idempotent,
        // so a step that stops part way is simply repeated. The fence
        // names the promotion: a source that saw it abandoned refuses it.
        const sequences: Record<number, number> = {};
        for (const source of promotion.sources) {
          // semguard: -typescript/no-await-in-loop -- promotion fencing: sources are fenced one at a time, and a step that stops part way is repeated
          const fenced = await withRetry(
            async (): Promise<Result<Record<number, number>>> =>
              await this.shard(source.shard).fenceForPromotion(
                source.slots,
                promotion.version,
                promotion.copies.map((copy) => copy.shard),
                promotion.id,
              ),
          );
          if (!this.isCurrent(promotion, "fencing")) {
            return "in_progress";
          }
          for (const [slot, seq] of Object.entries(unwrap(fenced))) {
            const key = Number(slot);
            sequences[key] = Math.max(sequences[key] ?? 0, seq);
          }
        }
        this.sql.exec(
          `UPDATE promotion SET state = 'activating', sequences = ?
           WHERE state = 'fencing' AND promotion_id = ?`,
          JSON.stringify(sequences),
          promotion.id,
        );
        return "in_progress";
      }
      case "activating": {
        if (promotion.abandoning) {
          // A run stopped part way through abandoning it: go on.
          return await this.abandonPromotion(promotion);
        }
        const sequences = promotion.sequences;
        if (sequences === null) {
          throw new Error("promotion has no commit sequences");
        }
        // Before any copy takes over, every copy must still be the restore
        // it was planned from; once one has, there is no going back.
        const copies = await this.checkCopies(promotion);
        if (!this.isCurrent(promotion, "activating")) {
          return "in_progress";
        }
        if (copies === "abandon") {
          return await this.abandonPromotion(promotion);
        }
        for (const copy of promotion.copies) {
          // semguard: -typescript/no-await-in-loop -- promotion activation: copies take over one at a time, checking the row is still current after each
          const promoted = await withRetry(
            async (): Promise<Result<void>> =>
              await this.shard(copy.shard).promoteCopy({
                promotionId: promotion.id,
                slots: copy.slots,
                sequences,
                mapVersion: promotion.version,
                ...(copy.restoredFrom === undefined
                  ? {}
                  : { restoredFrom: copy.restoredFrom }),
                ...(copy.restoredLsn === undefined
                  ? {}
                  : { restoredLsn: copy.restoredLsn }),
              }),
          );
          if (!this.isCurrent(promotion, "activating")) {
            return "in_progress";
          }
          if (
            !promoted.ok &&
            promoted.error.code === "promotion_refused" &&
            // semguard: -typescript/no-await-in-loop -- a refused takeover checks the copies before the next copy is asked
            (await this.checkCopies(promotion)) === "abandon" &&
            this.isCurrent(promotion, "activating")
          ) {
            // No copy has taken over: abandon it.
            // semguard: -typescript/no-await-in-loop -- abandoning ends the loop: no further copy is asked to take over
            return await this.abandonPromotion(promotion);
          }
          unwrap(promoted);
        }
        this.sql.exec(
          `UPDATE promotion SET state = 'committing'
           WHERE state = 'activating' AND promotion_id = ?`,
          promotion.id,
        );
        return "in_progress";
      }
      case "committing":
        this.ctx.storage.transactionSync(() => {
          const map = this.readMap();
          if (map.version === promotion.version - 1) {
            const slots = [...map.slots];
            for (const copy of promotion.copies) {
              for (const slot of copy.slots) {
                slots[slot] = copy.shard;
              }
            }
            this.sql.exec(
              "UPDATE shard_map SET version = ?, slots = ?",
              promotion.version,
              JSON.stringify(slots),
            );
          } else if (map.version !== promotion.version) {
            // Unreachable: nothing else changes the map while this runs.
            throw new Error(
              `shard map is at version ${map.version}, the promotion expected ${promotion.version - 1}`,
            );
          }
          this.sql.exec(
            `UPDATE promotion SET state = 'purging'
             WHERE state = 'committing' AND promotion_id = ?`,
            promotion.id,
          );
        });
        log("info", "promotion committed", {
          promotionId: promotion.id,
          copy: promotion.copy,
          sourceShard: promotion.source,
          mapVersion: promotion.version,
        });
        await this.publishOpportunistically();
        return "in_progress";
      case "purging": {
        let completed = this.purgedPromotionSlots.get(promotion.id);
        if (completed === undefined) {
          completed = new Set<string>();
          this.purgedPromotionSlots.set(promotion.id, completed);
        }
        const pending: { shard: string; slot: number; key: string }[] = [];
        for (const source of promotion.sources) {
          for (const slot of source.slots) {
            const key = `${source.shard}:${slot}`;
            if (!completed.has(key)) {
              pending.push({ shard: source.shard, slot, key });
            }
          }
        }
        for (
          let offset = 0;
          offset < pending.length;
          offset += PURGE_CONCURRENCY
        ) {
          const batch = pending.slice(offset, offset + PURGE_CONCURRENCY);
          // semguard: -typescript/no-await-in-loop -- purges at most PURGE_CONCURRENCY slots at once; the next batch waits for this one
          const results = await Promise.allSettled(
            batch.map(({ shard, slot }) =>
              this.callShard(shard, (stub) =>
                stub.purgeAfterPromotion(slot, promotion.id),
              ),
            ),
          );
          let firstError: unknown;
          let failed = false;
          for (let index = 0; index < results.length; index++) {
            const result = results[index];
            const item = batch[index];
            if (result?.status === "fulfilled" && item !== undefined) {
              completed.add(item.key);
            } else if (result?.status === "rejected" && !failed) {
              firstError = result.reason;
              failed = true;
            }
          }
          if (failed) {
            throw firstError;
          }
        }
        this.purgedPromotionSlots.delete(promotion.id);
        this.sql.exec(
          "DELETE FROM promotion WHERE promotion_id = ?",
          promotion.id,
        );
        this.recordPromotionOutcome(promotion.id, "committed");
        log("info", "promotion finished", {
          promotionId: promotion.id,
          copy: promotion.copy,
          sourceShard: promotion.source,
        });
        return "committed";
      }
    }
  }

  /**
   * Whether the copies of a promotion can still take over: "ready" when
   * every copy that has not taken over is still the restore the plan was
   * made from, "abandon" when one is not (discarded, never finished, or
   * restored again from elsewhere) and none has taken over yet. One that
   * has taken over refuses nothing, and the promotion cannot be undone
   * after that: "stuck" then, until an operator restores the missing copy
   * as planned.
   */
  private async checkCopies(
    promotion: Promotion,
  ): Promise<"ready" | "abandon" | "stuck"> {
    let tookOver = false;
    let unfit: string | null = null;
    for (const copy of promotion.copies) {
      // semguard: -typescript/no-await-in-loop -- copies are checked one at a time, with the promotion row checked current after each
      const [backup, done] = await this.promotionStep(
        promotion,
        "hasPromotion",
        () =>
          Promise.all([
            withRetry(() => this.shard(copy.shard).backupStatus()),
            withRetry(() => this.shard(copy.shard).hasPromotion(promotion.id)),
          ]),
      );
      if (done) {
        tookOver = true;
      } else if (!matchesPlan(backup, copy)) {
        unfit ??= copy.shard;
      }
    }
    if (unfit === null) {
      return "ready";
    }
    if (!tookOver) {
      return "abandon";
    }
    const copy: string = unfit;
    log("error", "promotion stuck: a copy is gone after another took over", {
      promotionId: promotion.id,
      copy,
    });
    return "stuck";
  }

  /**
   * Gives up a promotion none of whose copies took over: every source
   * serves the slots it fenced again, and the map stays as it is. Repeated
   * by the alarm if a shard cannot be reached.
   *
   * First the row is marked, so that no copy is told it may take over any
   * more (promotionOf), then every copy records the promotion as ended,
   * which closes the gap for a takeover already past that question (see
   * Shard.endPromotion). Only then do the sources serve again. A copy that
   * took over all the same (it got there first) makes the promotion go on
   * instead.
   */
  private async abandonPromotion(
    promotion: Promotion,
  ): Promise<"abandoned" | "in_progress"> {
    // A new round, unless a run stopped part way through this one. The
    // ends and reopens carry it: endPromotion is retried, and a retry
    // whose first attempt also landed may arrive after the reopen below;
    // the copy ignores an end of a round no later than one it reopened.
    this.sql.exec(
      `UPDATE promotion
       SET abandon_round = abandon_round + 1 - abandoning, abandoning = 1
       WHERE promotion_id = ? AND state = 'activating'`,
      promotion.id,
    );
    const round = this.abandonRound(promotion.id);
    let tookOver = false;
    for (const copy of promotion.copies) {
      // semguard: -typescript/no-await-in-loop -- abandoning: copies are told one at a time, with the row checked current after each
      const took = await this.promotionStep(promotion, "endPromotion", () =>
        withRetry(() =>
          this.shard(copy.shard).endPromotion(promotion.id, round),
        ),
      );
      if (!this.isCurrent(promotion, "activating")) {
        return "in_progress";
      }
      tookOver ||= took;
    }
    if (tookOver) {
      // It cannot be undone: carry on, and wait for the missing copy. The
      // copies that recorded it as ended forget that first, or they would
      // refuse to take over for good; only then may any be asked to (the
      // row still says abandoning, so promotionOf refuses until then). A
      // run stopped part way repeats all of this.
      for (const copy of promotion.copies) {
        // semguard: -typescript/no-await-in-loop -- reopening: copies are told one at a time, after every end and before any takeover
        await this.promotionStep(promotion, "reopenPromotion", () =>
          withRetry(() =>
            this.shard(copy.shard).reopenPromotion(promotion.id, round),
          ),
        );
        if (!this.isCurrent(promotion, "activating")) {
          return "in_progress";
        }
      }
      this.sql.exec(
        `UPDATE promotion SET abandoning = 0
         WHERE promotion_id = ? AND state = 'activating'`,
        promotion.id,
      );
      log("error", "promotion not abandoned: a copy took over meanwhile", {
        promotionId: promotion.id,
        copy: promotion.copy,
      });
      return "in_progress";
    }
    const copies = promotion.copies.map((part) => part.shard);
    for (const source of promotion.sources) {
      // semguard: -typescript/no-await-in-loop -- abandoning: sources are unfenced one at a time, and the alarm repeats the step if one cannot be reached
      await this.callShard(source.shard, (shard) =>
        shard.unfenceAfterPromotion(
          source.slots,
          promotion.version,
          copies,
          promotion.id,
        ),
      );
      if (!this.isCurrent(promotion, "activating")) {
        return "in_progress";
      }
    }
    this.sql.exec(
      "DELETE FROM promotion WHERE promotion_id = ? AND state = 'activating'",
      promotion.id,
    );
    this.recordPromotionOutcome(promotion.id, "abandoned");
    log("warn", "promotion abandoned: a copy is gone", {
      promotionId: promotion.id,
      copy: promotion.copy,
      sourceShard: promotion.source,
    });
    return "abandoned";
  }

  /**
   * Runs one call of a promotion step on the shards. During a rolling
   * deploy a shard may still run code without the method the step needs:
   * that is logged as such, so the operator knows to finish the deploy
   * (the alarm repeats the step), rather than as an unexplained failure.
   */
  private async promotionStep<T>(
    promotion: Promotion,
    method: string,
    step: () => Promise<T>,
  ): Promise<T> {
    try {
      return await step();
    } catch (error) {
      if (isMissingMethod(error)) {
        log("error", "promotion waits for shards not yet upgraded", {
          promotionId: promotion.id,
          method,
          ...errorFields(error),
        });
      }
      throw error;
    }
  }

  /** The abandonment round of the stored promotion (0 when none). */
  private abandonRound(promotionId: string): number {
    return (
      this.sql
        .exec<{ abandon_round: number }>(
          "SELECT abandon_round FROM promotion WHERE promotion_id = ?",
          promotionId,
        )
        .toArray()[0]?.abandon_round ?? 0
    );
  }

  private readPromotion(): Promotion | null {
    const row = this.sql
      .exec<{
        promotion_id: string;
        copy: string;
        source: string;
        slots: string;
        version: number;
        state: PromotionState;
        sequences: string | null;
        copies: string | null;
        sources: string | null;
        abandoning: number;
      }>(
        `SELECT promotion_id, copy, source, slots, version, state, sequences,
                copies, sources, abandoning
         FROM promotion`,
      )
      .toArray()[0];
    if (row === undefined) {
      return null;
    }
    // Written only by this class, from the types below.
    const slots = JSON.parse(row.slots) as number[];
    return {
      id: row.promotion_id,
      copy: row.copy,
      source: row.source,
      slots,
      copies:
        row.copies === null
          ? [{ shard: row.copy, slots }]
          : (JSON.parse(row.copies) as PromotionPart[]),
      sources:
        row.sources === null
          ? [{ shard: row.source, slots }]
          : (JSON.parse(row.sources) as PromotionPart[]),
      version: row.version,
      state: row.state,
      sequences:
        row.sequences === null
          ? null
          : (JSON.parse(row.sequences) as Record<number, number>),
      abandoning: row.abandoning === 1,
    };
  }

  // KV publishing

  /**
   * Publishes during a rebalance, as a courtesy that shortens the time
   * Workers spend being bounced off old owners. It must never hold the
   * rebalance up: KV allows about one write per second to a key, small
   * slot moves finish faster than that, and KV may be unavailable. So it is
   * throttled, and a failure is logged and ignored. The idle step publishes
   * the final map in any case.
   */
  private async publishOpportunistically(): Promise<void> {
    // Date.now() is used for throttling only, never for ordering.
    if (Date.now() - this.lastPublishAt < MIN_PUBLISH_INTERVAL_MS) {
      return;
    }
    try {
      await this.publishIfBehind();
    } catch (error) {
      log("warn", "shard map publish failed; will retry", errorFields(error));
    }
  }

  /**
   * Writes the map to KV if KV has an older version. KV is a routing hint
   * only (it is eventually consistent), so this never gates correctness.
   * @returns whether a write happened.
   */
  private async publishIfBehind(): Promise<boolean> {
    const map = this.readMap();
    if (this.readMapRow().published_version >= map.version) {
      return false;
    }
    this.lastPublishAt = Date.now();
    await this.env.SHARD_MAP.put(SHARD_MAP_KV_KEY, JSON.stringify(map));
    // MAX guards against an older publish finishing after a newer one.
    this.sql.exec(
      "UPDATE shard_map SET published_version = MAX(published_version, ?)",
      map.version,
    );
    return true;
  }

  // Storage and RPC helpers

  private readMapRow(): MapRow {
    return this.sql
      .exec<MapRow>(
        "SELECT version, slots, state, published_version FROM shard_map",
      )
      .one();
  }

  private readMap(): ShardMap {
    const row = this.readMapRow();
    // Written only by this class, always as a string array of SLOT_COUNT.
    const slots = JSON.parse(row.slots) as string[];
    if (slots.length !== SLOT_COUNT) {
      throw new Error("stored shard map has the wrong number of slots");
    }
    return { version: row.version, slots };
  }

  private readMoves(): Move[] {
    return this.sql
      .exec<MoveRow>(
        `SELECT slot, move_id, from_shard, to_shard, state, cursor,
                commit_version, fence, abort_failures
         FROM moves ORDER BY slot`,
      )
      .toArray()
      .map(toMove);
  }

  private readMove(slot: number): Move | undefined {
    const row = this.sql
      .exec<MoveRow>(
        `SELECT slot, move_id, from_shard, to_shard, state, cursor,
                commit_version, fence, abort_failures
         FROM moves WHERE slot = ?`,
        slot,
      )
      .toArray()[0];
    return row === undefined ? undefined : toMove(row);
  }

  /** A fresh stub per call: a stub may be broken after an exception. */
  private shard(name: string): DurableObjectStub<Shard> {
    return shardStub(this.env, name);
  }

  /**
   * Calls an idempotent shard method with the shared retry policy and
   * unwraps its Result. A domain failure here means the shard's state does
   * not match the Directory's; it is thrown so the step is retried and the
   * mismatch shows up in the logs.
   */
  private async callShard<T>(
    name: string,
    call: (shard: DurableObjectStub<Shard>) => Promise<Result<T>>,
  ): Promise<T> {
    return unwrap(await withRetry(() => call(this.shard(name))));
  }
}
