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
 * So the slot is unavailable only while the rows that changed during the
 * live copy are sent, not while all of it is. A move planned before the
 * live copy existed may still be in state `copying`, which copies the
 * whole slot frozen and then commits, as all moves once did.
 *
 * Every move has an id, sent with every shard call, so a shard can refuse
 * a call that belongs to some other move of the same slot.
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
import { capture, DomainError, unwrap, type Result } from "./errors";
import { errorFields, log } from "./log";
import { runMigrations, type Migration } from "./migrations";
import { SLOT_COUNT } from "./partition";
import { withRetry } from "./retry";
import type { Shard } from "./shard";
import {
  INITIAL_SHARD_COUNT,
  initialShardMap,
  MAX_SHARD_COUNT,
  planRebalance,
  SHARD_MAP_KV_KEY,
  shardNames,
  slotsByShard,
  type ShardMap,
} from "./shard-map";
import {
  FIRST_DELTA_CURSOR,
  FIRST_SLOT_CURSOR,
  type SlotCursor,
} from "./slot-data";

/** The name of the one Directory instance. */
export const DIRECTORY_NAME = "directory";

/** The stages of one slot move. See the module comment. */
export type MoveState =
  | "pending"
  | "live"
  | "freezing"
  | "frozen"
  | "copying"
  | "committed"
  | "activated";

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
}

/** What the Directory knows, for operators and tests. */
export interface DirectoryStatus {
  readonly map: ShardMap;
  /** The map version last written to KV. */
  readonly publishedVersion: number;
  readonly moves: readonly Move[];
}

/** Result of asking for a rebalance. */
export interface RebalancePlan {
  /** The map version at the time of planning. */
  readonly version: number;
  /** How many slots will move. Zero when already balanced. */
  readonly plannedMoves: number;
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
};

const MOVE_STATES: readonly MoveState[] = [
  "pending",
  "live",
  "freezing",
  "frozen",
  "copying",
  "committed",
  "activated",
];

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
   * initial slots is idempotent (see `assignSlots` in slots.ts).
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
    };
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
   * Performs exactly one unit of pending work: one state transition of the
   * lowest-numbered moving slot, or one KV publish. The alarm calls this in
   * a loop; tests call it directly to stop between any two steps.
   *
   * @throws when a shard call fails. The step can simply be repeated.
   */
  async stepMoves(): Promise<StepOutcome> {
    const move = this.readMoves()[0];
    if (move !== undefined) {
      await this.advance(move);
      return "advanced";
    }
    if (await this.publishIfBehind()) {
      return "published";
    }
    return "idle";
  }

  /**
   * Works through pending moves. Never throws: an alarm that throws is
   * retried by the platform only 6 times and then dropped, which would
   * strand a half-finished move. Errors are logged and the alarm is set
   * again.
   */
  override async alarm(): Promise<void> {
    let retryDelayMs = 0;
    try {
      for (let step = 0; step < MAX_STEPS_PER_ALARM; step++) {
        if ((await this.stepMoves()) === "idle") {
          return;
        }
      }
    } catch (error) {
      log("error", "rebalance step failed", errorFields(error));
      retryDelayMs = ALARM_RETRY_DELAY_MS;
    }
    await this.ctx.storage.setAlarm(Date.now() + retryDelayMs);
  }

  // ---------------------------------------------------------------------
  // Bootstrap
  // ---------------------------------------------------------------------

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

  // ---------------------------------------------------------------------
  // Planning
  // ---------------------------------------------------------------------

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
        `INSERT INTO moves (slot, move_id, from_shard, to_shard, state, cursor)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
        move.slot,
        crypto.randomUUID(),
        move.from,
        move.to,
        JSON.stringify(FIRST_SLOT_CURSOR),
      );
    }
    return { version: map.version, plannedMoves: moves.length };
  }

  // ---------------------------------------------------------------------
  // The move state machine
  // ---------------------------------------------------------------------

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
    }
  }

  /** pending -> live: open the target, then start tracking on the source. */
  private async startCopy(move: Move): Promise<void> {
    // Target first. Opening it changes nothing anyone can see, and if it
    // refuses (it already holds the slot in some other state) nothing has
    // happened on the source. Tracking must be on before the first page is
    // read, so that every change the live copy could miss is recorded.
    await this.callShard(move.to, (shard) =>
      shard.beginSlotImport(move.slot, move.id),
    );
    await this.callShard(move.from, (shard) =>
      shard.beginSlotTracking(move.slot, move.id),
    );
    this.sql.exec(
      "UPDATE moves SET state = 'live' WHERE slot = ? AND state = 'pending'",
      move.slot,
    );
  }

  /** freezing -> frozen: the source stops serving the slot. */
  private async freeze(move: Move): Promise<void> {
    await this.callShard(move.from, (shard) =>
      shard.beginSlotExport(move.slot, move.id),
    );
    this.sql.exec(
      `UPDATE moves SET state = 'frozen', cursor = ?
       WHERE slot = ? AND state = 'freezing'`,
      JSON.stringify(FIRST_DELTA_CURSOR),
      move.slot,
    );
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
        ? shard.exportSlotDelta(move.slot, move.cursor, move.id)
        : shard.exportSlotPage(move.slot, move.cursor, move.id),
    );
    await this.callShard(move.to, (shard) =>
      shard.importSlotPage(move.slot, page, move.id),
    );

    this.ctx.storage.transactionSync(() => {
      // Re-check after the awaits: only advance from the exact cursor this
      // page was read at, so an overlapping run cannot skip or repeat work.
      const current = this.readMove(move.slot);
      if (
        current?.state !== pass ||
        JSON.stringify(current.cursor) !== JSON.stringify(move.cursor)
      ) {
        return;
      }
      if (page.next !== null) {
        this.sql.exec(
          "UPDATE moves SET cursor = ? WHERE slot = ?",
          JSON.stringify(page.next),
          move.slot,
        );
        return;
      }
      if (pass === "live") {
        this.sql.exec(
          "UPDATE moves SET state = 'freezing' WHERE slot = ?",
          move.slot,
        );
        return;
      }
      const map = this.readMap();
      const slots = [...map.slots];
      slots[move.slot] = move.to;
      const version = map.version + 1;
      this.sql.exec(
        "UPDATE shard_map SET version = ?, slots = ?",
        version,
        JSON.stringify(slots),
      );
      this.sql.exec(
        "UPDATE moves SET state = 'committed', commit_version = ? WHERE slot = ?",
        version,
        move.slot,
      );
      log("info", "slot move committed", { ...move, version });
    });
  }

  /** committed -> activated: the target starts serving the slot. */
  private async activate(move: Move): Promise<void> {
    const version = this.requireCommitVersion(move);
    await this.callShard(move.to, (shard) =>
      shard.activateSlot(move.slot, version, move.id),
    );
    this.sql.exec(
      "UPDATE moves SET state = 'activated' WHERE slot = ? AND state = 'committed'",
      move.slot,
    );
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
      shard.releaseSlot(move.slot, version, move.id),
    );
    this.sql.exec(
      "DELETE FROM moves WHERE slot = ? AND state = 'activated'",
      move.slot,
    );
  }

  private requireCommitVersion(move: Move): number {
    if (move.commitVersion === null) {
      throw new Error(`move of slot ${move.slot} has no commit version`);
    }
    return move.commitVersion;
  }

  // ---------------------------------------------------------------------
  // KV publishing
  // ---------------------------------------------------------------------

  /**
   * Writes the map to KV if KV has an older version. KV is a routing hint
   * only (it is eventually consistent), so this never gates correctness.
   * @returns whether a write happened.
   */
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

  // ---------------------------------------------------------------------
  // Storage and RPC helpers
  // ---------------------------------------------------------------------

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
                commit_version
         FROM moves ORDER BY slot`,
      )
      .toArray()
      .map(toMove);
  }

  private readMove(slot: number): Move | undefined {
    return this.readMoves().find((move) => move.slot === slot);
  }

  /** A fresh stub per call: a stub may be broken after an exception. */
  private shard(name: string): DurableObjectStub<Shard> {
    return this.env.SHARD.getByName(name);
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
