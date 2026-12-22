/**
 * Promotion of restored copies into service, the Directory's side of it
 * (src/shard/promotion.ts has the shard's). See `promote`.
 */

import {
  capture,
  DomainError,
  isMissingMethod,
  unwrap,
  type Result,
} from "../core/errors";
import { errorFields, log } from "../core/log";
import { SLOT_COUNT } from "../slots/partition";
import {
  COPY_PROMOTABLE_MS,
  COPY_TAKEOVER_MS,
  matchesPlan,
  requireSlotsPresent,
  staleCopyRefusal,
} from "../shard/promotion";
import type { SlotRecord } from "../slots/ownership";
import { withRetry } from "../core/retry";
import { slotsByShard } from "../cluster/shard-map";
import { DirectoryMoves } from "./moves";
import {
  ALARM_RETRY_DELAY_MS,
  type Promotion,
  type PromotionPart,
  type PromotionState,
} from "./store";

/** What the Directory reads of a copy's backup status. */
type RestoredState = {
  readonly restoredFrom: string | null;
  readonly restoredLsn: number | null;
  /** Absent from a shard on code from before it (see staleCopyRefusal). */
  readonly restoredReplacedAt?: number | null;
};

/** What promoteCluster learns about each copy before planning. */
interface CopyFacts {
  readonly copy: string;
  readonly backup: RestoredState;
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
  /**
   * Live branches (kv/branches.ts) the sources' purges dropped: a copy
   * restored from R2 has none. Counted by this Directory instance; one
   * reset during the purge counts only the slots it purged after (each
   * purge also logs its count, "live branches dropped by a promotion").
   */
  readonly branchesDropped: number;
}

/** Maximum concurrent purgeAfterPromotion calls during a promotion's purging stage. */
const PURGE_CONCURRENCY = 8;
/** Cap on in-memory terminal promotion outcomes retained for concurrent callers. */
const MAX_RECORDED_PROMOTION_OUTCOMES = 64;

type PromotionOutcome =
  "committed" | "abandoned" | "fence_timed_out" | "in_progress";

/**
 * How long a promotion may take to fence its sources, in milliseconds,
 * before the Directory abandons it and the sources serve again. A fence
 * is refused while a slot holds a multi-slot transaction's part being
 * decided (requireNoParts), and a source may be out of reach: without a
 * deadline the sources already fenced would stay unavailable until every
 * other one gave way, perhaps for good. Normally fencing takes well under
 * a second; the operator sends a promotion that timed out again.
 */
export const PROMOTION_FENCE_DEADLINE_MS = 60_000;

/**
 * What a source tells its export stream when it gives up its slots in a
 * committed promotion (Shard.purgeAfterPromotion): the copy restored from
 * it and the restore point, past which its records are discarded history.
 * For one copy taking over from one source, slot by slot (the source's
 * records of slots it handed on by a move after the restore point are
 * not discarded: the shard they moved to has them); for a cluster, every
 * slot (the whole cluster goes back). Null when no copy was restored from
 * `source`, or the plan predates the restore facts.
 */
export function supersededBy(
  promotion: Pick<Promotion, "copies" | "sources">,
  source: string,
): { copy: string; restoredLsn: number; everySlot: boolean } | null {
  const copy = promotion.copies.find((part) => part.restoredFrom === source);
  if (copy?.restoredLsn === undefined) {
    return null;
  }
  return {
    copy: copy.shard,
    restoredLsn: copy.restoredLsn,
    everySlot: promotion.copies.length > 1 || promotion.sources.length > 1,
  };
}

/**
 * Promotion of restored copies, one class in the chain that makes up the
 * Directory (see DirectoryStore): the chain keeps one RPC surface while
 * splitting it by area. Owns the `promotion` table and the serialisation
 * of promotion steps.
 */
export abstract class DirectoryPromotions extends DirectoryMoves {
  /**
   * Hands the feed settings to `shards` that lack them (feeds.ts).
   * @throws when one cannot be reached.
   */
  protected abstract requireFeedsAt(
    shards: readonly string[],
    ask?: boolean,
  ): Promise<void>;

  /**
   * Hands the clients' suspensions to `shards` that lack them
   * (suspensions.ts). @throws when one cannot be reached.
   */
  protected abstract requireSuspensionsAt(
    shards: readonly string[],
    ask?: boolean,
  ): Promise<void>;

  /** Promotions whose copies this instance asked what they hold. */
  private readonly copiesAsked = new Set<string>();

  /**
   * Hands a promotion's copies the feed settings and the clients'
   * suspensions before its step. The first time in this instance, each
   * copy is asked what it holds rather than trusted from what was noted:
   * a copy discarded and restored again since starts with nothing, and a
   * copy cannot be discarded while its promotion runs, so once is enough.
   * @throws when a copy cannot be reached, as the step itself would.
   */
  protected async prepareCopies(promotion: {
    readonly id: string;
    readonly copies: readonly { readonly shard: string }[];
  }): Promise<void> {
    const ask = !this.copiesAsked.has(promotion.id);
    const copies = promotion.copies.map((part) => part.shard);
    await this.requireFeedsAt(copies, ask);
    await this.requireSuspensionsAt(copies, ask);
    this.copiesAsked.add(promotion.id);
  }

  /**
   * The tail of the promotion steps under way: every step of a promotion
   * (a caller's run and the alarm's) waits for the one before it, so two
   * runs never act on the same promotion at once. In memory only: after an
   * eviction no step is under way.
   */
  private promotionSteps: Promise<unknown> = Promise.resolve();

  /**
   * Terminal outcomes of recently finished or abandoned promotions, so
   * concurrent callers waiting on `serialisePromotion` learn the exact outcome.
   */
  private readonly promotionOutcomes = new Map<
    string,
    "committed" | "abandoned" | "fence_timed_out"
  >();

  /**
   * Slots already purged during a promotion's `purging` stage, keyed by
   * promotion id, so a mid-way failure does not re-purge them from scratch.
   */
  private readonly purgedPromotionSlots = new Map<string, Set<string>>();

  /**
   * Live branches the purges of a promotion dropped, keyed by promotion
   * id: counted while it purges, answered with its report.
   */
  private readonly promotionBranchesDropped = new Map<string, number>();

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
   * runs. A promotion whose sources are not all fenced within
   * PROMOTION_FENCE_DEADLINE_MS is abandoned (abandonFencing): the
   * sources serve again, and it may be sent again. The plan is persisted before any shard is called and every step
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
    // The alarm first: this instance may be reset mid-step (a deploy, an
    // eviction), and then nothing else would finish the promotion, with
    // the source's slots fenced until an operator sent the request again.
    await this.armPromotionAlarm();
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
            // The copies have the feed settings before they serve, as in
            // the alarm's steps (directory.ts stepMoves, feeds.ts); no
            // call until a feed is set. A copy that cannot be reached
            // fails the step: the alarm carries on.
            // And the clients' suspensions (suspensions.ts), as the alarm.
            // semguard: -typescript/no-await-in-loop -- promotion steps run in order: each reads the row the previous one stored
            await this.prepareCopies(step);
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
    if (outcome === "fence_timed_out") {
      return {
        ok: false,
        error: {
          code: "promotion_refused",
          reason: `the sources could not all be fenced within ${PROMOTION_FENCE_DEADLINE_MS / 1000} s (a multi-slot transaction being decided on one, or a source out of reach); the promotion was abandoned and ${promotion.source} serves its slots again: send it again`,
        },
      };
    }
    if (outcome === "abandoned") {
      // Abandoned: its copy is gone (see abandonPromotion).
      return {
        ok: false,
        error: {
          code: "promotion_refused",
          reason: `${promotion.copy} is no longer a restored copy that can take over (discarded, restored again, or too old: see GET /admin/shards/<copy>/backup); the promotion was abandoned and ${promotion.source} serves its slots again`,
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
        branchesDropped: this.promotionBranchesDropped.get(promotion.id) ?? 0,
      },
    };
  }

  /**
   * Runs `step` once every promotion step queued before it has finished,
   * whether that one succeeded or failed.
   */
  protected serialisePromotion<T>(step: () => Promise<T>): Promise<T> {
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
    if (this.hasPlacedSlots()) {
      // A copy restored from a backup has no placement restrictions
      // (they are not data): it would serve keys a placement holds.
      return refuse(
        "tenant placements hold keys: promoting restored copies is not supported with placements yet",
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
      const stale = staleCopyRefusal(
        copy,
        backup,
        Date.now(),
        COPY_PROMOTABLE_MS,
      );
      if (stale !== null) {
        return refuse(stale);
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

  /**
   * Sets the alarm, unless one is due sooner, so that it carries on with
   * a promotion under way. Once the promotion ends, the alarm finds
   * nothing to do.
   */
  private async armPromotionAlarm(): Promise<void> {
    const at = Date.now() + ALARM_RETRY_DELAY_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) {
      await this.ctx.storage.setAlarm(at);
    }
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
      fencingSince: Date.now(),
    };
    this.sql.exec(
      `INSERT INTO promotion
         (id, promotion_id, copy, source, slots, version, state, copies,
          sources, fencing_since)
       VALUES (1, ?, ?, ?, ?, ?, 'fencing', ?, ?, ?)`,
      promotion.id,
      promotion.copy,
      promotion.source,
      JSON.stringify(promotion.slots),
      version,
      JSON.stringify(copies),
      JSON.stringify(sources),
      promotion.fencingSince,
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
    backup: RestoredState,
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
    if (this.hasPlacedSlots()) {
      // A copy restored from a backup has no placement restrictions
      // (they are not data): it would serve keys a placement holds.
      return refuse(
        "tenant placements hold keys: promoting restored copies is not supported with placements yet",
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
    const stale = staleCopyRefusal(
      copy,
      backup,
      Date.now(),
      COPY_PROMOTABLE_MS,
    );
    if (stale !== null) {
      return refuse(stale);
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
    outcome: "committed" | "abandoned" | "fence_timed_out",
  ): void {
    this.promotionOutcomes.set(promotionId, outcome);
    if (this.promotionOutcomes.size > MAX_RECORDED_PROMOTION_OUTCOMES) {
      const oldest = this.promotionOutcomes.keys().next().value;
      if (oldest !== undefined) {
        this.promotionOutcomes.delete(oldest);
        this.promotionBranchesDropped.delete(oldest);
      }
    }
  }

  protected async advancePromotion(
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
        if (promotion.abandoning || this.fenceTimedOut(promotion)) {
          return await this.abandonFencing(promotion);
        }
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
        // Not once it is being abandoned: its sources may serve again.
        this.sql.exec(
          `UPDATE promotion SET state = 'activating', sequences = ?
           WHERE state = 'fencing' AND promotion_id = ? AND abandoning = 0`,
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
          // Asked again what it holds, just before it serves: a copy
          // discarded and restored as planned while the promotion ran
          // starts with no feed settings and no suspensions.
          // semguard: -typescript/no-await-in-loop -- promotion activation: copies take over one at a time, checking the row is still current after each
          await this.requireFeedsAt([copy.shard], true);
          // semguard: -typescript/no-await-in-loop -- promotion activation: copies take over one at a time, checking the row is still current after each
          await this.requireSuspensionsAt([copy.shard], true);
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
          } else if (
            map.version !== promotion.version ||
            !givesCopiesTheirSlots(map.slots, promotion)
          ) {
            // Unreachable: nothing else changes the map while this runs
            // (moves and placements are refused). Were it to, the step
            // fails here, loudly and again, before any source is purged:
            // a version alone does not say that this commit wrote it.
            throw new Error(
              `shard map is at version ${map.version} without the promotion's copies; the promotion expected ${promotion.version - 1}`,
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
            batch.map(({ shard, slot }) => {
              const superseded = supersededBy(promotion, shard);
              return this.callShard(shard, (stub) =>
                superseded === null
                  ? stub.purgeAfterPromotion(slot, promotion.id)
                  : stub.purgeAfterPromotion(slot, promotion.id, superseded),
              );
            }),
          );
          let firstError: unknown;
          let failed = false;
          for (let index = 0; index < results.length; index++) {
            const result = results[index];
            const item = batch[index];
            if (result?.status === "fulfilled" && item !== undefined) {
              completed.add(item.key);
              // A shard from before branches answers nothing.
              const dropped = (
                result.value as
                  { readonly branchesDropped?: number } | undefined
              )?.branchesDropped;
              if (typeof dropped === "number" && dropped > 0) {
                this.promotionBranchesDropped.set(
                  promotion.id,
                  (this.promotionBranchesDropped.get(promotion.id) ?? 0) +
                    dropped,
                );
              }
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
      } else if (
        !matchesPlan(backup, copy) ||
        // Too old to take over now (see Shard.promoteCopy, which refuses).
        staleCopyRefusal(copy.shard, backup, Date.now(), COPY_TAKEOVER_MS) !==
          null
      ) {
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
   * Whether the promotion has been fencing past its deadline. A row from
   * code before the deadline has no start: it is given one now.
   */
  private fenceTimedOut(promotion: Promotion): boolean {
    const now = Date.now();
    if (promotion.fencingSince === null) {
      this.sql.exec(
        `UPDATE promotion SET fencing_since = ?
         WHERE promotion_id = ? AND fencing_since IS NULL`,
        now,
        promotion.id,
      );
      return false;
    }
    return now - promotion.fencingSince >= PROMOTION_FENCE_DEADLINE_MS;
  }

  /**
   * Abandons a promotion still fencing (its deadline passed): every source
   * serves its slots again, and the row is deleted. No copy was asked to
   * take over yet (only the activating step asks), and the mark keeps the
   * fencing step from going on to it, so the copies need not be told.
   * Each unfence records the promotion as ended on its source, so a fence
   * still in flight finds it over there and does nothing. Every source is
   * asked even if one cannot be reached, so the ones that can serve again
   * at once; the alarm repeats the step for the rest.
   */
  private async abandonFencing(
    promotion: Promotion,
  ): Promise<"fence_timed_out" | "in_progress"> {
    this.sql.exec(
      `UPDATE promotion SET abandoning = 1
       WHERE promotion_id = ? AND state = 'fencing'`,
      promotion.id,
    );
    const copies = promotion.copies.map((part) => part.shard);
    let failure: unknown = null;
    for (const source of promotion.sources) {
      try {
        // semguard: -typescript/no-await-in-loop -- abandoning: sources are unfenced one at a time, each tried even when an earlier one cannot be reached
        await this.callShard(source.shard, (shard) =>
          shard.unfenceAfterPromotion(
            source.slots,
            promotion.version,
            copies,
            promotion.id,
          ),
        );
      } catch (error) {
        failure ??= error;
      }
      if (!this.isCurrent(promotion, "fencing")) {
        return "in_progress";
      }
    }
    if (failure !== null) {
      throw failure;
    }
    this.sql.exec(
      "DELETE FROM promotion WHERE promotion_id = ? AND state = 'fencing'",
      promotion.id,
    );
    this.recordPromotionOutcome(promotion.id, "fence_timed_out");
    log("warn", "promotion abandoned: its sources were not fenced in time", {
      promotionId: promotion.id,
      copy: promotion.copy,
      sourceShard: promotion.source,
    });
    return "fence_timed_out";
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
}

/** Whether the map names each of the promotion's copies for its slots. */
function givesCopiesTheirSlots(
  slots: readonly string[],
  promotion: Promotion,
): boolean {
  for (const copy of promotion.copies) {
    for (const slot of copy.slots) {
      if (slots[slot] !== copy.shard) {
        return false;
      }
    }
  }
  return true;
}
