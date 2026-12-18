/**
 * Rebalancing: planning slot moves and the state machine that carries
 * each one out. The module comment of directory.ts describes the states,
 * the fences and the rules every step follows.
 */

import { capture, DomainError, type Result } from "../core/errors";
import { log } from "../core/log";
import {
  MAX_SHARD_COUNT,
  planRebalance,
  shardNames,
} from "../cluster/shard-map";
import {
  FIRST_DELTA_CURSOR,
  FIRST_SLOT_CURSOR,
  type SlotCursor,
} from "../shard/slot-data";
import { DirectoryStore, type Move, type MoveState } from "./store";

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

/**
 * Attempts in a row that may fail to reach the target of aborting moves
 * before their aborts go on without it. Each attempt is a few calls
 * (withRetry), and the alarm waits ALARM_RETRY_DELAY_MS between attempts:
 * over a minute in all, long enough to ride out a restart or a deploy.
 */
export const ABORT_TARGET_MAX_FAILURES = 30;

/** A fence higher than every one handed out before. */
export function nextFence(sql: SqlStorage): number {
  return sql
    .exec<{
      last: number;
    }>("UPDATE move_fence SET last = last + 1 RETURNING last")
    .one().last;
}

/**
 * Committed and activated moves are past the point of no return and finish
 * ahead of other states so they are never starved behind a blocked slot.
 */
function movePriority(state: MoveState): number {
  return state === "committed" || state === "activated" ? 0 : 1;
}

/**
 * The table a move's state machine runs in: `moves` for a whole slot's
 * moves (this file), `placement_moves` for a placement's carves
 * (placements.ts). The two run the same steps with the same fences.
 */
export type MoveTable = "moves" | "placement_moves";

/**
 * A step's compare-and-set: moves `move` from state `from` to `to` with a
 * new fence (and, for `frozen`, the first cursor of its pass), only if it
 * is still in `from` with the fence the step read.
 */
export function moveOn(
  sql: SqlStorage,
  table: MoveTable,
  move: Move,
  from: MoveState,
  to: MoveState,
  cursor?: SlotCursor,
): void {
  const current = sql
    .exec<{ cursor: string }>(
      table === "moves"
        ? "SELECT cursor FROM moves WHERE slot = ? AND move_id = ? AND state = ? AND fence = ?"
        : "SELECT cursor FROM placement_moves WHERE slot = ? AND move_id = ? AND state = ? AND fence = ?",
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
    table === "moves"
      ? "UPDATE moves SET state = ?, fence = ?, cursor = ? WHERE slot = ? AND move_id = ? AND fence = ?"
      : "UPDATE placement_moves SET state = ?, fence = ?, cursor = ? WHERE slot = ? AND move_id = ? AND fence = ?",
    to,
    nextFence(sql),
    cursor === undefined ? current.cursor : JSON.stringify(cursor),
    move.slot,
    move.id,
    move.fence,
  );
}

/**
 * Whether a page copied for `move` in `pass` may advance it: read again
 * after the awaits (`current`), the move is still in that pass, with the
 * same id and fence, at the exact cursor the page was read at, so that an
 * overlapping run can neither skip nor repeat work.
 */
export function pageStillCurrent(
  current: Move | undefined,
  move: Move,
  pass: MoveState,
): boolean {
  return (
    current?.state === pass &&
    current.id === move.id &&
    current.fence === move.fence &&
    JSON.stringify(current.cursor) === JSON.stringify(move.cursor)
  );
}

/** A committed move's map version. */
export function requireCommitVersion(move: Move): number {
  if (move.commitVersion === null) {
    throw new Error(`move of slot ${move.slot} has no commit version`);
  }
  return move.commitVersion;
}

/**
 * Rebalancing and slot moves, one class in the chain that makes up the
 * Directory (see DirectoryStore): the chain keeps one RPC surface while
 * splitting it by area. Owns the `moves` and `rebalance` tables, the
 * per-move backoff and the serialisation of move steps.
 */
export abstract class DirectoryMoves extends DirectoryStore {
  /**
   * The tail of the move steps under way: overlapping calls and alarms wait
   * for the current step to finish before starting the next. In memory only.
   */
  private moveSteps: Promise<unknown> = Promise.resolve();

  /**
   * Per-slot retry backoff for failing moves so one blocked slot does not
   * starve unrelated ready slots. In memory only.
   */
  protected readonly moveBackoffs = new Map<
    number,
    { failures: number; retryAfter: number }
  >();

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
   * When the next pending move may be stepped: `now` if one is not backed
   * off, the earliest retry time if all are, null if there are none.
   */
  protected nextMoveRetry(now: number): number | null {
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

  protected serialiseStepMoves<T>(step: () => Promise<T>): Promise<T> {
    const run = this.moveSteps.then(step, step);
    this.moveSteps = run.catch(() => undefined);
    return run;
  }

  protected selectNextMove(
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

  protected clearTargetBackoffs(toShard: string): void {
    for (const { slot } of this.sql
      .exec<{ slot: number }>(
        // A placement's moves (placement_moves, placements.ts) too.
        `SELECT slot FROM moves WHERE state = 'aborting' AND to_shard = ?
         UNION ALL
         SELECT slot FROM placement_moves
         WHERE state = 'aborting' AND to_shard = ?`,
        toShard,
        toShard,
      )
      .toArray()) {
      this.moveBackoffs.delete(slot);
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
    if (this.readMoves().some((move) => move.placement !== undefined)) {
      throw new DomainError(
        "rebalance_in_progress",
        "a placement's keys are being moved; rebalance once that is done",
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

  protected async advance(move: Move): Promise<void> {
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
    moveOn(this.sql, "moves", move, "pending", "live");
  }

  /** freezing -> frozen: the source stops serving the slot. */
  private async freeze(move: Move): Promise<void> {
    await this.callShard(move.from, (shard) =>
      shard.beginSlotExport(move.slot, move.id, move.fence),
    );
    moveOn(this.sql, "moves", move, "freezing", "frozen", FIRST_DELTA_CURSOR);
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
      if (!pageStillCurrent(this.readMove(move.slot), move, pass)) {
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
        moveOn(this.sql, "moves", move, "live", "freezing");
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
    const version = requireCommitVersion(move);
    await this.callShard(move.to, (shard) =>
      shard.activateSlot(move.slot, version, move.id, move.fence),
    );
    moveOn(this.sql, "moves", move, "committed", "activated");
  }

  /**
   * activated -> done: publish the new map, then let the source delete its
   * copy. Publishing first shortens the time Workers spend being bounced
   * off the old owner.
   */
  private async release(move: Move): Promise<void> {
    const version = requireCommitVersion(move);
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
}
