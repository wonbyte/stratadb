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
 *
 * The code is one class chain, one file per area, so that the object keeps
 * one RPC surface: DirectoryStore (store.ts: tables, the map, KV publish,
 * shard calls) -> DirectoryMoves (moves.ts: rebalancing, the move state
 * machine) -> DirectoryPromotions (promotions.ts) -> DirectoryPlacements
 * (placements.ts: tenant placements, their carves) -> DirectoryFeeds
 * (feeds.ts: the feed settings) -> DirectorySuspensions (suspensions.ts:
 * the clients' suspensions on the shards) -> Directory (this file:
 * the alarm and the orphan sweep).
 */

import { ownedBucket } from "../core/bucket-owner";
import { loadConfig } from "../core/config";
import { errorFields, log } from "../core/log";
import {
  busyRun,
  orphanSweepStatus,
  runOrphanSweep,
  type OrphanSweepRun,
  type OrphanSweepStatus,
  type SweepCluster,
  type SweepLimits,
} from "./orphan-sweep";
import { slotOf } from "../slots/partition";
import { holdIfStranded } from "../cluster/residency";
import { withRetry } from "../core/retry";
import { allShards, ownerOfSlot } from "../cluster/shard-map";
import { ABORT_TARGET_MAX_FAILURES } from "./moves";
import { FEED_SYNC_RETRY_MS } from "./feeds";
import { DirectorySuspensions, SUSPENSION_SYNC_RETRY_MS } from "./suspensions";
import { ALARM_RETRY_DELAY_MS } from "./store";

/** What one call to {@link Directory.stepMoves} did. */
export type StepOutcome = "advanced" | "published" | "idle";

/** Steps one alarm run performs before yielding to a fresh alarm. */
const MAX_STEPS_PER_ALARM = 64;
/** Maximum exponential backoff delay for alarm and per-move retries, in ms. */
const MAX_ALARM_RETRY_DELAY_MS = 60_000;

/**
 * The shard-map authority. See the module comment. The last class in the
 * chain that makes up the Directory (see DirectoryStore), which keeps one
 * RPC surface while splitting it by area: this one runs the alarm, which
 * steps moves and promotions, and the orphan sweep.
 */
export class Directory extends DirectorySuspensions {
  /**
   * Whether this instance is running the orphan sweep. In memory only:
   * after an eviction no run is under way.
   */
  private sweeping = false;

  /** Consecutive failed alarm runs, for capped exponential backoff. */
  private alarmFailures = 0;

  /** Whether the map gives `shard` a slot, a placement's included. */
  private holdsSlots(shard: string): boolean {
    return allShards(this.readMap()).includes(shard);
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
            // The copies have the feed settings before they serve
            // (feeds.ts); no call until a feed is set.
            // And the clients' suspensions (suspensions.ts): a restored
            // copy starts with none (promotions.ts prepareCopies).
            await this.prepareCopies(promotion);
            await this.advancePromotion(promotion);
          }
        });
        return "advanced";
      }
      const moves = this.readMoves();
      const move = this.selectNextMove(moves, Date.now());
      if (move !== undefined) {
        try {
          // The target has the feed settings before it imports, so that
          // it indexes and pushes the slot from its first change there
          // (feeds.ts); no call until a feed is set.
          // A target that holds no slot yet is asked what it has, whatever
          // was noted: its name may have been a restored copy's, handed
          // the settings and then discarded with its storage (review).
          const ask = !this.holdsSlots(move.to);
          await this.requireFeedsAt([move.to], ask);
          // And the clients' suspensions (suspensions.ts): the target, a
          // carve's placement shard included, refuses a suspended
          // client's writes from its first. No call until one is set.
          await this.requireSuspensionsAt([move.to], ask);
          await this.advance(move);
          this.moveBackoffs.delete(move.slot);
        } catch (error) {
          // If an aborting move just reached ABORT_TARGET_MAX_FAILURES,
          // clear backoffs for that target so moves immediately proceed to
          // unfreeze their sources instead of staying backed off.
          const updated =
            move.state === "aborting" &&
            move.abortFailures < ABORT_TARGET_MAX_FAILURES
              ? move.placement === undefined
                ? this.readMove(move.slot)
                : this.readPlacementMove(move.slot)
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
    const stepsAt = await this.runSteps();
    // Then shards that missed the feed settings (feeds.ts): after the
    // steps, one bounded try each, so that one unreachable shard holds up
    // no move or promotion. Never throws; calls nobody until a feed is set.
    const sync = await this.syncFeeds(true);
    // And shards that missed a client's suspension (suspensions.ts), the
    // same way; calls nobody until a client is suspended.
    const suspensions = await this.syncSuspensions(true);
    const at = [
      stepsAt,
      sync.pending > 0 ? Date.now() + FEED_SYNC_RETRY_MS : null,
      suspensions.pending > 0 ? Date.now() + SUSPENSION_SYNC_RETRY_MS : null,
    ].filter((time): time is number => time !== null);
    // With what a call set meanwhile (a move planned during the syncs
    // above wants its alarm now): never later than that.
    const pending = await this.ctx.storage.getAlarm();
    if (pending !== null) {
      at.push(pending);
    }
    if (at.length > 0) {
      await this.ctx.storage.setAlarm(Math.min(...at));
    }
  }

  /**
   * The alarm's move and promotion steps. A failed move step backs off
   * that move alone (moveBackoffs) and the run goes on with the moves that
   * are ready, so one unreachable shard cannot hold up moves that do not
   * touch it. Once only backed-off moves are left, the next alarm is for
   * the first of them. Returns when the alarm should run again (null:
   * nothing left to do).
   */
  private async runSteps(): Promise<number | null> {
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
          return null;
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
    return alarmAt;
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
          // Placements' shards too: their versions refer to objects.
          shards: allShards(map),
          trashOf: (id) => ownerOfSlot(map, slotOf(id)),
        };
      },
      objectsInUse: (shard, ids) =>
        withRetry(() => this.shard(shard).objectsInUse([...ids])),
      trashOrphans: (shard, refs) =>
        this.callShard(shard, (stub) => stub.trashOrphans([...refs])),
    };
  }
}
