/**
 * Tenant placement: the keys under an operator's prefix live on shards of
 * their own (docs/architecture.md, "Tenant placement"). One class of the
 * Directory's chain (see directory.ts).
 *
 * A placement is a prefix, a number of shards (`placement-<id>-shard-<n>`,
 * slot n's keys going to shard n mod the count) and, per slot, the shard
 * that holds the prefix's keys of that slot, or null while they are still
 * with the slot's owner. It is stored with the map (shard_map.placements)
 * and published with it, so Workers route by it as by the map, and every
 * change to it is a new map version.
 *
 * Migrating a placement moves its keys out of every slot, one slot at a
 * time, with the slot-move machinery narrowed to the prefix (a carve,
 * src/shard/placement-carve.ts), as a state machine in `placement_moves`:
 *
 *   pending    T.beginScopedImport, S.beginCarve           -> live
 *   live       S.exportCarvePage -> T.importSlotPage       -> freezing
 *   freezing   S.freezeCarve (the prefix's keys stop)      -> frozen
 *   frozen     S.exportCarveDelta -> T.importSlotPage      -> committed
 *              (the transition after the last page writes the
 *               placement's slot and the new map version: the decision)
 *   committed  T.activateSlot                              -> activated
 *   activated  publish, S.releaseCarve (purges the keys)   -> (deleted)
 *   aborting   T.abortSlotImport, S.abortCarve             -> (deleted)
 *
 * with the same move ids and fences, from the same counter, and the same
 * rules (persist before acting, compare-and-set after every await) as
 * moves of whole slots (moves.ts). A placement's moves and a rebalance's
 * never run together, nor two placements' migrations, nor any with a
 * promotion: a slot has at most one move at a time.
 */

import { capture, DomainError, type Result } from "../core/errors";
import { errorFields, log } from "../core/log";
import {
  MAX_PLACEMENT_SHARDS,
  MAX_PLACEMENTS,
  placementShardName,
  prefixesNest,
  validatePlacementPrefix,
} from "../cluster/shard-map";
import { SLOT_COUNT } from "../slots/partition";
import {
  FIRST_DELTA_CURSOR,
  FIRST_SLOT_CURSOR,
  type SlotCursor,
} from "../shard/slot-data";
import { ABORT_TARGET_MAX_FAILURES, nextFence } from "./moves";
import { DirectoryPromotions } from "./promotions";
import {
  ALARM_RETRY_DELAY_MS,
  type Move,
  type MoveState,
  type StoredPlacement,
} from "./store";

/** Where a placement stands, for operators. */
export interface PlacementStatus {
  readonly id: number;
  readonly prefix: string;
  readonly shardCount: number;
  /** The shards its keys go to. */
  readonly shards: readonly string[];
  /** Slots whose keys under the prefix are on the placement's shards. */
  readonly slotsPlaced: number;
  /**
   * `created`: no slot moved and none moving; `migrating`: moves under
   * way; `aborting`: moves being undone; `partial`: some slots moved, no
   * move under way (an aborted migration); `placed`: every slot moved.
   */
  readonly state: "created" | "migrating" | "aborting" | "partial" | "placed";
  /** Moves under way, by state. */
  readonly moves: Readonly<Partial<Record<MoveState, number>>>;
  /** The map version these figures are of. */
  readonly version: number;
}

/** Result of planning or aborting a migration. */
export interface PlacementMigration {
  readonly id: number;
  /** Moves planned (or, for an abort, newly aborted). */
  readonly moves: number;
  readonly version: number;
}

/** The shard names of a placement. */
function shardsOf(placement: StoredPlacement): string[] {
  return Array.from({ length: placement.shardCount }, (_, index) =>
    placementShardName(placement.id, placement.shardCount, index),
  );
}

/**
 * A step's compare-and-set, as moveOn in moves.ts, on placement_moves.
 */
function moveOnPlacement(
  sql: SqlStorage,
  move: Move,
  from: MoveState,
  to: MoveState,
  cursor?: SlotCursor,
): void {
  const current = sql
    .exec<{ cursor: string }>(
      "SELECT cursor FROM placement_moves WHERE slot = ? AND move_id = ? AND state = ? AND fence = ?",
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
    "UPDATE placement_moves SET state = ?, fence = ?, cursor = ? WHERE slot = ? AND move_id = ? AND fence = ?",
    to,
    nextFence(sql),
    cursor === undefined ? current.cursor : JSON.stringify(cursor),
    move.slot,
    move.id,
    move.fence,
  );
}

/** The placement a move is of. */
function placementOf(move: Move): { id: number; prefix: string } {
  if (move.placement === undefined) {
    throw new Error(`move of slot ${move.slot} is not a placement's`);
  }
  return move.placement;
}

/**
 * Tenant placements and the migration of their keys. See the module
 * comment.
 */
export abstract class DirectoryPlacements extends DirectoryPromotions {
  // Operator calls

  /**
   * Makes a placement of `prefix` over `shardCount` shards of its own.
   * Nothing moves until its migration is asked for. The same prefix and
   * count again answer the placement made (a retried request).
   * @throws DomainError `invalid_request` for a bad prefix or count, a
   *   prefix that nests with another placement's, or too many placements.
   */
  async createPlacement(
    prefix: string,
    shardCount: number,
  ): Promise<Result<PlacementStatus>> {
    await this.getMap();
    const result = capture(() =>
      this.ctx.storage.transactionSync(() => {
        const placed = validatePlacementPrefix(prefix);
        if (
          !Number.isSafeInteger(shardCount) ||
          shardCount < 1 ||
          shardCount > MAX_PLACEMENT_SHARDS
        ) {
          throw new DomainError(
            "invalid_request",
            `shards must be an integer between 1 and ${MAX_PLACEMENT_SHARDS}`,
          );
        }
        const stored = this.readPlacements();
        const same = stored.list.find((entry) => entry.prefix === placed);
        if (same !== undefined && same.shardCount === shardCount) {
          return this.statusOf(same);
        }
        if (stored.list.some((entry) => prefixesNest(entry.prefix, placed))) {
          throw new DomainError(
            "invalid_request",
            "the prefix nests with another placement's: placements may not overlap",
          );
        }
        if (stored.list.length >= MAX_PLACEMENTS) {
          throw new DomainError(
            "invalid_request",
            `at most ${MAX_PLACEMENTS} placements`,
          );
        }
        const placement: StoredPlacement = {
          id: stored.next,
          prefix: placed,
          shardCount,
          slots: new Array<string | null>(SLOT_COUNT).fill(null),
        };
        this.writePlacements({
          next: stored.next + 1,
          list: [...stored.list, placement],
        });
        const placementId: number = placement.id;
        log("info", "placement created", {
          placementId,
          shardCount,
        });
        return this.statusOf(placement);
      }),
    );
    if (result.ok) {
      await this.publishPlacements();
    }
    return result;
  }

  /**
   * Publishes the map at once after a placement is made or removed, so
   * that Workers split one slot's keys into its parts from then on (and
   * refuse a request across them) rather than from the next move's
   * publish. KV is a hint: on a failure the alarm's idle step publishes.
   */
  private async publishPlacements(): Promise<void> {
    try {
      await this.publishIfBehind();
    } catch (error) {
      log("warn", "shard map publish failed; will retry", errorFields(error));
      await this.ctx.storage.setAlarm(Date.now() + ALARM_RETRY_DELAY_MS);
    }
  }

  /** Every placement and where it stands. */
  async listPlacements(): Promise<PlacementStatus[]> {
    await this.getMap();
    return this.readPlacements().list.map((placement) =>
      this.statusOf(placement),
    );
  }

  /** One placement and where it stands. @throws `not_found`. */
  async placementStatus(id: number): Promise<Result<PlacementStatus>> {
    await this.getMap();
    return capture(() => this.statusOf(this.requirePlacement(id)));
  }

  /**
   * Forgets a placement none of whose keys have moved and none are
   * moving. A placement that holds keys stays: moving them back is not
   * supported yet.
   * @throws DomainError `not_found`, `invalid_request` (it holds keys),
   *   `rebalance_in_progress` (its moves are under way).
   */
  async removePlacement(id: number): Promise<Result<{ version: number }>> {
    await this.getMap();
    const result = capture(() =>
      this.ctx.storage.transactionSync(() => {
        const placement = this.requirePlacement(id);
        if (this.readMoves().some((move) => move.placement?.id === id)) {
          throw new DomainError(
            "rebalance_in_progress",
            "the placement's migration is under way: abort it first",
          );
        }
        if (placement.slots.some((owner) => owner !== null)) {
          throw new DomainError(
            "invalid_request",
            "the placement holds keys: a placement whose keys have moved cannot be removed",
          );
        }
        const stored = this.readPlacements();
        const version: number = this.writePlacements({
          next: stored.next,
          list: stored.list.filter((entry) => entry.id !== id),
        });
        log("info", "placement removed", { placementId: id, version });
        return { version };
      }),
    );
    if (result.ok) {
      await this.publishPlacements();
    }
    return result;
  }

  /**
   * Plans the moves of the placement's keys out of every slot not yet
   * moved, and starts. Returns at once; the alarm does the work. The same
   * request while its moves run answers the plan under way.
   * @throws DomainError `not_found`; `rebalance_in_progress` while other
   *   moves, another placement's migration or a promotion are under way.
   */
  async migratePlacement(id: number): Promise<Result<PlacementMigration>> {
    await this.getMap();
    const result = capture(() =>
      this.ctx.storage.transactionSync(() => this.planMigration(id)),
    );
    if (result.ok && result.value.moves > 0) {
      await this.ctx.storage.setAlarm(Date.now());
    }
    return result;
  }

  /**
   * Aborts the placement's migration: every move of it that has not
   * committed is undone (its target drops the copy, its source serves the
   * keys again); committed ones finish. Idempotent.
   * @throws DomainError `not_found`.
   */
  async abortPlacementMigration(
    id: number,
  ): Promise<Result<PlacementMigration>> {
    await this.getMap();
    const result = capture(() =>
      this.ctx.storage.transactionSync(() => {
        this.requirePlacement(id);
        const slots = this.sql
          .exec<{ slot: number }>(
            `SELECT slot FROM placement_moves
             WHERE placement_id = ? AND state IN ('pending', 'live', 'freezing', 'frozen')`,
            id,
          )
          .toArray();
        for (const { slot } of slots) {
          // A new fence each, above every call the move made before.
          this.sql.exec(
            `UPDATE placement_moves
             SET state = 'aborting', fence = ?, abort_failures = 0
             WHERE slot = ?`,
            nextFence(this.sql),
            slot,
          );
        }
        return {
          id,
          moves: slots.length,
          version: this.readMap().version,
        };
      }),
    );
    if (result.ok) {
      await this.ctx.storage.setAlarm(Date.now());
    }
    return result;
  }

  // Planning

  private requirePlacement(id: number): StoredPlacement {
    const placement = this.readPlacements().list.find(
      (entry) => entry.id === id,
    );
    if (placement === undefined) {
      throw new DomainError("not_found", "no such placement");
    }
    return placement;
  }

  private statusOf(placement: StoredPlacement): PlacementStatus {
    const moves: Partial<Record<MoveState, number>> = {};
    for (const move of this.readMoves()) {
      if (move.placement?.id === placement.id) {
        moves[move.state] = (moves[move.state] ?? 0) + 1;
      }
    }
    const slotsPlaced = placement.slots.filter(
      (owner) => owner !== null,
    ).length;
    const moving = Object.values(moves).reduce((sum, n) => sum + n, 0);
    const state: PlacementStatus["state"] =
      (moves.aborting ?? 0) > 0
        ? "aborting"
        : moving > 0
          ? "migrating"
          : slotsPlaced === SLOT_COUNT
            ? "placed"
            : slotsPlaced > 0
              ? "partial"
              : "created";
    return {
      id: placement.id,
      prefix: placement.prefix,
      shardCount: placement.shardCount,
      shards: shardsOf(placement),
      slotsPlaced,
      state,
      moves,
      version: this.readMap().version,
    };
  }

  /** Synchronous: reads the map and writes the plan with no await between. */
  private planMigration(id: number): PlacementMigration {
    const placement = this.requirePlacement(id);
    if (this.readPromotion() !== null) {
      throw new DomainError(
        "rebalance_in_progress",
        "a promotion of a restored copy is in progress",
      );
    }
    const moves = this.readMoves();
    if (moves.length > 0) {
      if (moves.every((move) => move.placement?.id === id)) {
        // The same request again: the plan under way.
        return { id, moves: moves.length, version: this.readMap().version };
      }
      throw new DomainError(
        "rebalance_in_progress",
        "slots are being moved (a rebalance or another placement's migration); migrate once it is done",
      );
    }
    const map = this.readMap();
    let planned = 0;
    for (let slot = 0; slot < SLOT_COUNT; slot++) {
      if (placement.slots[slot] !== null) {
        continue;
      }
      this.sql.exec(
        `INSERT INTO placement_moves
           (slot, placement_id, prefix, move_id, from_shard, to_shard, state,
            cursor, fence)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        slot,
        placement.id,
        placement.prefix,
        crypto.randomUUID(),
        map.slots[slot] ?? "",
        placementShardName(placement.id, placement.shardCount, slot),
        JSON.stringify(FIRST_SLOT_CURSOR),
        nextFence(this.sql),
      );
      planned += 1;
    }
    const plannedMoves: number = planned;
    log("info", "placement migration planned", {
      placementId: id,
      plannedMoves,
    });
    return { id, moves: planned, version: map.version };
  }

  // The state machine

  protected override async advance(move: Move): Promise<void> {
    if (move.placement === undefined) {
      return super.advance(move);
    }
    switch (move.state) {
      case "pending":
        return this.startCarve(move);
      case "live":
        return this.copyCarvePage(move, "live");
      case "freezing":
        return this.freezeCarve(move);
      case "frozen":
        return this.copyCarvePage(move, "frozen");
      case "committed":
        return this.activateCarve(move);
      case "activated":
        return this.releaseCarve(move);
      case "aborting":
        return this.abortCarve(move);
      case "copying":
        // Never stored for a placement's move (the CHECK refuses it).
        throw new Error("a placement's move has no copying state");
    }
  }

  /** pending -> live: open the target, then start tracking the source. */
  private async startCarve(move: Move): Promise<void> {
    const { prefix } = placementOf(move);
    await this.callShard(move.to, (shard) =>
      shard.beginScopedImport(move.slot, prefix, move.id, move.fence),
    );
    await this.callShard(move.from, (shard) =>
      shard.beginCarve(move.slot, prefix, move.id, move.fence),
    );
    moveOnPlacement(this.sql, move, "pending", "live");
  }

  /** freezing -> frozen: the source stops serving the prefix's keys. */
  private async freezeCarve(move: Move): Promise<void> {
    const { prefix } = placementOf(move);
    await this.callShard(move.from, (shard) =>
      shard.freezeCarve(move.slot, prefix, move.id, move.fence),
    );
    moveOnPlacement(this.sql, move, "freezing", "frozen", FIRST_DELTA_CURSOR);
  }

  /**
   * Copies one page. After the last page of the live pass, moves on to
   * freezing; after the last of the frozen pass, commits: the placement's
   * slot, the new map version and the move's `committed` state in one
   * transaction, before the target is told to serve.
   */
  private async copyCarvePage(
    move: Move,
    pass: "live" | "frozen",
  ): Promise<void> {
    const { id, prefix } = placementOf(move);
    const page = await this.callShard(move.from, (shard) =>
      pass === "frozen"
        ? shard.exportCarveDelta(
            move.slot,
            prefix,
            move.cursor,
            move.id,
            move.fence,
          )
        : shard.exportCarvePage(
            move.slot,
            prefix,
            move.cursor,
            move.id,
            move.fence,
          ),
    );
    await this.callShard(move.to, (shard) =>
      shard.importSlotPage(move.slot, page, move.id, move.fence),
    );
    this.ctx.storage.transactionSync(() => {
      const current = this.readPlacementMove(move.slot);
      if (
        current?.state !== pass ||
        current.id !== move.id ||
        current.fence !== move.fence ||
        JSON.stringify(current.cursor) !== JSON.stringify(move.cursor)
      ) {
        return;
      }
      if (page.next !== null) {
        this.sql.exec(
          "UPDATE placement_moves SET cursor = ? WHERE slot = ?",
          JSON.stringify(page.next),
          move.slot,
        );
        return;
      }
      if (pass === "live") {
        moveOnPlacement(this.sql, move, "live", "freezing");
        return;
      }
      const stored = this.readPlacements();
      const version: number = this.writePlacements({
        next: stored.next,
        list: stored.list.map((entry) =>
          entry.id === id
            ? {
                ...entry,
                slots: entry.slots.map((owner, slot) =>
                  slot === move.slot ? move.to : owner,
                ),
              }
            : entry,
        ),
      });
      this.sql.exec(
        `UPDATE placement_moves SET state = 'committed', commit_version = ?, fence = ?
         WHERE slot = ?`,
        version,
        nextFence(this.sql),
        move.slot,
      );
      // Never the prefix: a client's key range (THREAT-MODEL.md G1).
      const placementId: number = id;
      log("info", "placement slot committed", {
        slot: move.slot,
        moveId: move.id,
        placementId,
        fromShard: move.from,
        toShard: move.to,
        version,
      });
    });
  }

  /** committed -> activated: the placement's shard serves the keys. */
  private async activateCarve(move: Move): Promise<void> {
    const version = move.commitVersion;
    if (version === null) {
      throw new Error(`move of slot ${move.slot} has no commit version`);
    }
    await this.callShard(move.to, (shard) =>
      shard.activateSlot(move.slot, version, move.id, move.fence),
    );
    moveOnPlacement(this.sql, move, "committed", "activated");
  }

  /** activated -> done: publish, then the source purges the keys. */
  private async releaseCarve(move: Move): Promise<void> {
    const { prefix } = placementOf(move);
    await this.publishOpportunistically();
    await this.callShard(move.from, (shard) =>
      shard.releaseCarve(move.slot, prefix, move.id, move.fence),
    );
    this.sql.exec(
      "DELETE FROM placement_moves WHERE slot = ? AND state = 'activated' AND move_id = ? AND fence = ?",
      move.slot,
      move.id,
      move.fence,
    );
  }

  /**
   * aborting -> done: the target drops its copy, then the source serves
   * the keys again; after ABORT_TARGET_MAX_FAILURES attempts that could
   * not reach the target, without it, as moves.ts abortMove (the target
   * never activates: no activateSlot is sent for an uncommitted move).
   */
  private async abortCarve(move: Move): Promise<void> {
    const { prefix } = placementOf(move);
    if (move.abortFailures < ABORT_TARGET_MAX_FAILURES) {
      try {
        await this.callShard(move.to, (shard) =>
          shard.abortSlotImport(move.slot, move.id, move.fence),
        );
      } catch (error) {
        if (!(error instanceof DomainError)) {
          this.sql.exec(
            `UPDATE placement_moves SET abort_failures = abort_failures + 1
             WHERE state = 'aborting' AND to_shard = ?`,
            move.to,
          );
        }
        throw error;
      }
      this.sql.exec(
        "UPDATE placement_moves SET abort_failures = 0 WHERE state = 'aborting' AND to_shard = ?",
        move.to,
      );
    } else {
      log("warn", "placement move aborted without its target", {
        slot: move.slot,
        moveId: move.id,
        toShard: move.to,
      });
    }
    await this.callShard(move.from, (shard) =>
      shard.abortCarve(move.slot, prefix, move.id, move.fence),
    );
    this.sql.exec(
      "DELETE FROM placement_moves WHERE slot = ? AND state = 'aborting' AND move_id = ? AND fence = ?",
      move.slot,
      move.id,
      move.fence,
    );
    const placementId: number = placementOf(move).id;
    log("info", "placement move aborted", {
      slot: move.slot,
      moveId: move.id,
      placementId,
    });
  }
}
