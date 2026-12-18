/**
 * The Shard's feeds: its search index (src/backup/search-index.ts) and its
 * push of changes to a queue (src/backup/push.ts). One class of its chain
 * (see shard.ts): the RPCs that take the operator's settings and answer
 * searches, and the part of the alarm that keeps both up to date.
 *
 * Both are off until an operator enables a prefix. Off, the alarm's part
 * here reads three one-row tables (`search_state`, `feed_config`,
 * `push_state`) and returns, and scheduling the alarm reads two of them;
 * a write never comes here.
 */

import {
  changesQueue,
  vectorBindings,
  vectorId,
  type VectorBindings,
} from "../backup/feed-bindings";
import {
  parseFeeds,
  readFeedConfig,
  storeFeedConfig,
  type SearchPrefix,
} from "../backup/feeds";
import { currentLsn, readBackupState, truncateLog } from "../backup/changelog";
import {
  capPushBacklog,
  hasPushPending,
  PUSH_BACKLOG_MAX_BYTES,
  PUSH_BACKLOG_MAX_RECORDS,
  PUSH_RECORDS_PER_ALARM,
  pushBacklog,
  pushBatch,
  readPushState,
  setPushActive,
  type PushReport,
  type PushSink,
} from "../backup/push";
import {
  applySearchPrefixes,
  backfillStep,
  capSearchLag,
  checkVectorHits,
  finishVectorWork,
  hasSearchWork,
  hasVectors,
  indexedPrefixes,
  indexLog,
  readSearchState,
  SEARCH_MAX_LAG_RECORDS,
  searchProgress,
  searchProgressIn,
  searchTextIndex,
  servedSlots,
  setVectorsOn,
  syncSearchActive,
  vectorWork,
  type CheckedHit,
  type ScopedProgress,
  type SearchProgress,
  type TextHit,
} from "../backup/search-index";
import { capture, DomainError, type Result } from "../core/errors";
import type { SlotRestriction } from "../slots/ownership";
import { errorNameFields, log } from "../core/log";
import { recordFeed } from "../core/observability";
import { LOG_SHIP_DELAY_MS } from "./base";
import { ShardCoordination } from "./coordination-rpcs";

/** Change-log batches one alarm run indexes at most. */
const SEARCH_LOG_BATCHES_PER_ALARM = 16;
/** Backfill steps one alarm run takes at most. */
const SEARCH_BACKFILL_STEPS_PER_ALARM = 10;
/** Keys per vector round, and rounds per alarm run. */
const VECTOR_BATCH_KEYS = 20;
const VECTOR_ROUNDS_PER_ALARM = 5;
/** Waits after a failed vector round or push, doubling to the maximum. */
export const FEED_RETRY_MIN_MS = 15_000;
export const FEED_RETRY_MAX_MS = 10 * 60_000;
/**
 * Change records the search index or the push may trail the log by
 * before the alarm logs it as an error each run (as for the export and
 * R2 backlogs).
 */
export const FEED_LAG_ALERT_RECORDS = 10_000;

/** A shard's answer to a text search. */
export interface ShardSearchAnswer {
  readonly hits: readonly TextHit[];
  /** The slots this shard serves: the Worker checks every slot answered. */
  readonly servedSlots: readonly number[];
  /**
   * The placement restrictions of those slots, when there are any: the
   * Worker checks that every placement's part of a slot was answered.
   */
  readonly restrictions?: readonly SlotRestriction[];
  /** The prefixes indexed, with what for. */
  readonly indexed: readonly SearchPrefix[];
  /** How far the index trails, for the keys asked about only. */
  readonly progress: ScopedProgress;
}

/**
 * Whether every key under `prefixes` has left every slot this shard
 * serves for a placement (a carve released in each: placement-carve.ts).
 * Such a search is answered without running MATCH here: a Worker whose
 * map predates the placement asks this shard, and its query's time must
 * not depend on the other tenants' keys this shard holds (THREAT-MODEL.md
 * I61, N14). Its answer's restrictions send the Worker to the placement.
 */
function placedElsewhere(
  served: {
    readonly servedSlots: readonly number[];
    readonly restrictions?: readonly SlotRestriction[];
  },
  prefixes: readonly string[],
): boolean {
  const restrictions = served.restrictions ?? [];
  if (restrictions.length === 0 || prefixes.length === 0) {
    return false;
  }
  return prefixes.every((prefix) =>
    served.servedSlots.every((slot) =>
      restrictions.some(
        (restriction) =>
          restriction.slot === slot &&
          restriction.kind === "carved" &&
          restriction.state === "released" &&
          prefix.startsWith(restriction.prefix),
      ),
    ),
  );
}

/** A shard's feed status, for GET /admin/search and /admin/push. */
export interface ShardFeedStatus {
  readonly version: number;
  readonly search: SearchProgress & {
    readonly active: boolean;
    readonly vectors: boolean;
  };
  readonly push: {
    readonly active: boolean;
    readonly pushedLsn: number;
    readonly backlogRecords: number;
    readonly retrying: boolean;
  };
}

/** The most keys one check of vector hits takes. */
const MAX_CHECK_KEYS = 100;

export abstract class ShardFeeds extends ShardCoordination {
  /** Not before when the vectors are tried again after a failure. */
  private vectorRetryAt = 0;
  private vectorRetryDelay = FEED_RETRY_MIN_MS;
  /** The same for the push. */
  private pushRetryAt = 0;
  private pushRetryDelay = FEED_RETRY_MIN_MS;
  /** Whether the last push run stopped at its budget with records left. */
  private pushBehind = false;
  /** Whether the last indexing run stopped at its budget with work left. */
  private searchBehind = false;

  /**
   * Takes the operator's feed settings (feeds.ts), from the Directory,
   * unless this shard has newer ones, and arms the alarm to act on them.
   * Idempotent.
   */
  applyFeeds(raw: unknown): Result<{ readonly version: number }> {
    return capture(() => {
      const config = parseFeeds(raw);
      const queue = this.feedQueue();
      this.write(() => {
        if (storeFeedConfig(this.sql, config)) {
          applySearchPrefixes(this.sql, config.search);
          // Pushes from the next commit on: a shard about to serve a slot
          // gets its settings before it does (src/directory/feeds.ts).
          if (config.push.length > 0 && queue !== null) {
            setPushActive(this.sql, true, currentLsn(this.sql));
          }
        }
      });
      return { version: readFeedConfig(this.sql).version };
    });
  }

  /**
   * Full-text search of the keys this shard serves under `prefixes` (the
   * request's scope, already narrowed to the token's by the Worker): see
   * search-index.ts `searchTextIndex`. With no query, only the status.
   */
  searchText(request: {
    readonly query: string | null;
    readonly prefixes: readonly string[];
    readonly limit: number;
  }): Result<ShardSearchAnswer> {
    return capture(() => {
      if (
        !Array.isArray(request.prefixes) ||
        !request.prefixes.every((prefix) => typeof prefix === "string") ||
        !Number.isSafeInteger(request.limit)
      ) {
        throw new DomainError("invalid_request", "a malformed search");
      }
      const served = servedSlots(this.sql);
      return {
        hits:
          request.query === null || placedElsewhere(served, request.prefixes)
            ? []
            : searchTextIndex(
                this.sql,
                {
                  query: request.query,
                  prefixes: request.prefixes,
                  limit: request.limit,
                },
                Date.now(),
              ),
        ...served,
        indexed: indexedPrefixes(this.sql),
        progress: searchProgressIn(this.sql, request.prefixes),
      };
    });
  }

  /**
   * Checks hits of the vector index (keys this shard owns, found by the
   * Worker's map) against the data and `prefixes`: search-index.ts
   * `checkVectorHits`.
   */
  searchCheck(request: {
    readonly keys: readonly string[];
    readonly prefixes: readonly string[];
  }): Result<CheckedHit[]> {
    return capture(() => {
      if (
        !Array.isArray(request.keys) ||
        request.keys.length > MAX_CHECK_KEYS ||
        !request.keys.every((key) => typeof key === "string") ||
        !Array.isArray(request.prefixes) ||
        !request.prefixes.every((prefix) => typeof prefix === "string")
      ) {
        throw new DomainError("invalid_request", "a malformed check");
      }
      return checkVectorHits(
        this.sql,
        request.keys,
        request.prefixes,
        Date.now(),
      );
    });
  }

  /** Where this shard's feeds stand. */
  feedStatus(): Result<ShardFeedStatus> {
    return capture(() => {
      const search = readSearchState(this.sql);
      const push = readPushState(this.sql);
      return {
        version: readFeedConfig(this.sql).version,
        search: {
          active: search.active,
          vectors: search.vectors,
          ...searchProgress(this.sql),
        },
        push: {
          active: push.active,
          pushedLsn: push.pushedLsn,
          backlogRecords: push.active ? pushBacklog(this.sql).records : 0,
          retrying: this.pushRetryAt > 0,
        },
      };
    });
  }

  /** The vector bindings (a method, so that a test can replace them). */
  protected feedVectors(): VectorBindings | null {
    return vectorBindings(this.env);
  }

  /** The queue producer (a method, so that a test can replace it). */
  protected feedQueue(): PushSink | null {
    return changesQueue(this.env);
  }

  /**
   * The alarm's part: the search index, then the push. Never throws: each
   * part logs its own failure.
   */
  protected async runFeeds(): Promise<void> {
    try {
      await this.runSearch();
    } catch (error) {
      log("error", "search indexing failed", {
        shard: this.shardName(),
        ...errorNameFields(error),
      });
    }
    try {
      await this.runPush();
    } catch (error) {
      log("error", "push to the changes queue failed", {
        shard: this.shardName(),
        ...errorNameFields(error),
      });
    }
  }

  /** When the feeds next need the alarm, if they do (see base.ts). */
  protected override feedWakeAt(now: number): number | null {
    const at: number[] = [];
    const search = readSearchState(this.sql);
    if (search.active) {
      if (hasSearchWork(this.sql)) {
        at.push(this.searchBehind ? now : now + LOG_SHIP_DELAY_MS);
      }
      if (
        search.vectors &&
        this.sql.exec("SELECT 1 FROM search_vector_queue LIMIT 1").toArray()
          .length > 0
      ) {
        at.push(Math.max(this.vectorRetryAt, now + LOG_SHIP_DELAY_MS));
      }
    }
    if (readPushState(this.sql).active && hasPushPending(this.sql)) {
      at.push(
        Math.max(
          this.pushRetryAt,
          this.pushBehind ? now : now + LOG_SHIP_DELAY_MS,
        ),
      );
    }
    return at.length === 0 ? null : Math.min(...at);
  }

  private async runSearch(): Promise<void> {
    this.searchBehind = false;
    if (!readSearchState(this.sql).active) {
      return;
    }
    const vectors = this.feedVectors();
    const config = readFeedConfig(this.sql);
    // Vectors stay on while this shard has some of its own, so that a
    // prefix removed has its vectors deleted (search-index.ts, "Vectors").
    const wantsVectors =
      vectors !== null &&
      (config.search.some((entry) => entry.embed !== null) ||
        hasVectors(this.sql));
    this.ctx.storage.transactionSync(() =>
      setVectorsOn(this.sql, wantsVectors),
    );
    const lagMax = this.searchLagLimit();
    const gaveUp = this.ctx.storage.transactionSync(() => {
      const capped = capSearchLag(this.sql, lagMax);
      if (capped) {
        truncateLog(this.sql);
      }
      return capped;
    });
    if (gaveUp) {
      log(
        "error",
        "search index too far behind the log; rebuilding from the data",
        { shard: this.shardName() },
      );
    }
    let gap = false;
    let caughtUp = false;
    for (let batch = 0; batch < SEARCH_LOG_BATCHES_PER_ALARM; batch++) {
      const report = this.ctx.storage.transactionSync(() => {
        const result = indexLog(this.sql, Date.now());
        truncateLog(this.sql);
        return result;
      });
      gap ||= report.gap;
      if (report.records === 0 && !report.gap) {
        caughtUp = true;
        break;
      }
    }
    if (gap) {
      log(
        "error",
        "search found change records missing from the log; rebuilding",
        {
          shard: this.shardName(),
        },
      );
    }
    let backfilled = 0;
    for (let step = 0; step < SEARCH_BACKFILL_STEPS_PER_ALARM; step++) {
      const keys = this.ctx.storage.transactionSync(() =>
        backfillStep(this.sql, Date.now()),
      );
      if (keys === 0) {
        break;
      }
      backfilled += keys;
    }
    this.searchBehind = !caughtUp || backfilled > 0;
    if (vectors !== null && wantsVectors && Date.now() >= this.vectorRetryAt) {
      await this.runVectors(vectors);
    }
    // Off once no prefix is left and its vectors are deleted.
    this.ctx.storage.transactionSync(() => syncSearchActive(this.sql));
  }

  /** The lag that is alerted on (a method, for tests). */
  protected feedLagAlertRecords(): number {
    return FEED_LAG_ALERT_RECORDS;
  }

  /** The search lag past which it rebuilds (a method, for tests). */
  protected searchLagLimit(): number {
    return SEARCH_MAX_LAG_RECORDS;
  }

  /**
   * Logs the feeds that trail the log by FEED_LAG_ALERT_RECORDS or more,
   * each alarm run (shard.ts, beside the export and R2 backlogs): a
   * search index or a push that keeps up too slowly, though it succeeds.
   * Off, reads two one-row tables.
   */
  protected alertFeedLag(): void {
    const alertAt = this.feedLagAlertRecords();
    const search = readSearchState(this.sql);
    if (search.active) {
      const lagRecords: number = currentLsn(this.sql) - search.indexedLsn;
      if (lagRecords >= alertAt) {
        log("error", "search backlog: the index trails the change log", {
          shard: this.shardName(),
          lagRecords,
        });
      }
    }
    const push = readPushState(this.sql);
    if (push.active) {
      const lagRecords: number = currentLsn(this.sql) - push.pushedLsn;
      if (lagRecords >= alertAt) {
        log("error", "push backlog: changes are not reaching the queue", {
          shard: this.shardName(),
          lagRecords,
        });
      }
    }
  }

  /** Makes, replaces and deletes vectors for queued keys, a few rounds. */
  private async runVectors(vectors: VectorBindings): Promise<void> {
    for (let round = 0; round < VECTOR_ROUNDS_PER_ALARM; round++) {
      const tasks = vectorWork(this.sql, VECTOR_BATCH_KEYS, Date.now());
      if (tasks.length === 0) {
        break;
      }
      try {
        // semguard: -typescript/no-await-in-loop -- rounds go one after another: each takes the queue the previous one left
        const done = await this.vectorRound(vectors, tasks);
        this.ctx.storage.transactionSync(() =>
          finishVectorWork(this.sql, done),
        );
        recordFeed(this.env.METRICS, "search", "sent", done.length);
      } catch (error) {
        this.vectorRetryAt = Date.now() + this.vectorRetryDelay;
        this.vectorRetryDelay = Math.min(
          this.vectorRetryDelay * 2,
          FEED_RETRY_MAX_MS,
        );
        recordFeed(this.env.METRICS, "search", "failed", tasks.length);
        throw error;
      }
    }
    this.vectorRetryAt = 0;
    this.vectorRetryDelay = FEED_RETRY_MIN_MS;
  }

  private async vectorRound(
    vectors: VectorBindings,
    tasks: ReturnType<typeof vectorWork>,
  ): Promise<{ key: string; gen: number; textSum: string | null }[]> {
    const ids = new Map(
      await Promise.all(
        tasks.map(
          async (task) =>
            [task.key, await vectorId(this.shardName(), task.key)] as const,
        ),
      ),
    );
    const idOf = (key: string): string => ids.get(key) ?? "";
    const upserts = tasks.flatMap((task) =>
      task.action === "upsert" ? [task] : [],
    );
    // A vector of this shard's the index has already (a rebuild) is not
    // embedded again.
    const existing = new Map(
      (
        await vectors.index.metadataOf(upserts.map((task) => idOf(task.key)))
      ).map((vector) => [vector.id, vector.metadata.h ?? null]),
    );
    const fresh = upserts.filter(
      (task) => existing.get(idOf(task.key)) !== task.textSum,
    );
    if (fresh.length > 0) {
      const embeddings = await vectors.embedder.embed(
        fresh.map((task) => task.text),
      );
      await vectors.index.upsert(
        fresh.map((task, index) => ({
          id: idOf(task.key),
          values: embeddings[index] ?? [],
          metadata: { key: task.key, slot: task.slot, h: task.textSum },
        })),
      );
    }
    const deletes = tasks.flatMap((task) =>
      task.action === "delete" ? [task] : [],
    );
    if (deletes.length > 0) {
      await vectors.index.deleteByIds(deletes.map((task) => idOf(task.key)));
    }
    return tasks.map((task) => ({
      key: task.key,
      gen: task.gen,
      textSum: task.action === "upsert" ? task.textSum : null,
    }));
  }

  /**
   * Turns the push on when it has prefixes and a queue, off otherwise,
   * then sends what is pending, up to a budget per run. A failed send
   * waits before the next try, doubling to FEED_RETRY_MAX_MS; only while
   * sends fail is the backlog capped (with a `gap` message).
   */
  private async runPush(): Promise<void> {
    this.pushBehind = false;
    const sink = this.feedQueue();
    const config = readFeedConfig(this.sql);
    const wanted = sink !== null && config.push.length > 0;
    const { active } = readPushState(this.sql);
    if (!wanted) {
      if (active) {
        this.ctx.storage.transactionSync(() => {
          setPushActive(this.sql, false);
          truncateLog(this.sql);
        });
        log("info", "push to the changes queue turned off", {
          shard: this.shardName(),
        });
      }
      return;
    }
    if (!active) {
      this.ctx.storage.transactionSync(() =>
        setPushActive(this.sql, true, readBackupState(this.sql).shippedLsn),
      );
      log("info", "push to the changes queue turned on", {
        shard: this.shardName(),
      });
    }
    if (Date.now() < this.pushRetryAt) {
      return;
    }
    // Only while sends fail, and once per try: measuring the backlog
    // reads all of it.
    if (this.pushRetryAt > 0) {
      const skipped = this.ctx.storage.transactionSync(() => {
        const gap = this.capPushBacklog();
        if (gap !== null) {
          truncateLog(this.sql);
        }
        return gap;
      });
      if (skipped !== null) {
        const fromLsn: number = skipped.fromLsn;
        const toLsn: number = skipped.toLsn;
        const slots: number = skipped.slots.length;
        log("error", "push backlog too large: changes skipped, gap sent", {
          shard: this.shardName(),
          fromLsn,
          toLsn,
          slots,
        });
        recordFeed(this.env.METRICS, "push", "skipped", toLsn - fromLsn + 1);
      }
    }
    let records = 0;
    let caughtUp = false;
    while (records < PUSH_RECORDS_PER_ALARM) {
      let report: PushReport;
      try {
        // semguard: -typescript/no-await-in-loop -- push batches go in order: each starts at the cursor the previous one stored
        report = await pushBatch(
          this.sql,
          sink,
          this.shardName(),
          config.push,
          Date.now(),
          (step) => {
            this.ctx.storage.transactionSync(() => {
              step();
              truncateLog(this.sql);
            });
          },
        );
      } catch (error) {
        this.pushRetryAt = Date.now() + this.pushRetryDelay;
        this.pushRetryDelay = Math.min(
          this.pushRetryDelay * 2,
          FEED_RETRY_MAX_MS,
        );
        recordFeed(this.env.METRICS, "push", "failed", 0);
        throw error;
      }
      if (report.gap !== null) {
        const fromLsn: number = report.gap.fromLsn;
        const toLsn: number = report.gap.toLsn;
        log(
          "error",
          "push found change records missing from the log; gap sent",
          {
            shard: this.shardName(),
            fromLsn,
            toLsn,
          },
        );
      }
      if (report.sent > 0) {
        recordFeed(this.env.METRICS, "push", "sent", report.sent);
      }
      if (report.records === 0 && report.sent === 0) {
        caughtUp = true;
        break;
      }
      records += Math.max(report.records, 1);
    }
    this.pushRetryAt = 0;
    this.pushRetryDelay = FEED_RETRY_MIN_MS;
    this.pushBehind = !caughtUp && hasPushPending(this.sql);
  }

  /** Caps the push backlog (a method, so that a test can count calls). */
  protected capPushBacklog(): ReturnType<typeof capPushBacklog> {
    return capPushBacklog(this.sql, Date.now(), this.pushLimits());
  }

  /** The push backlog's bounds (a method, so that a test can shrink them). */
  protected pushLimits(): { readonly records: number; readonly bytes: number } {
    return { records: PUSH_BACKLOG_MAX_RECORDS, bytes: PUSH_BACKLOG_MAX_BYTES };
  }
}
