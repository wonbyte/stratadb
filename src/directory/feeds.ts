/**
 * The feed settings (src/backup/feeds.ts): the Directory keeps the one
 * authoritative copy and hands it to every shard that holds or is about
 * to hold data. One class of the Directory's chain (see directory.ts).
 *
 * Who gets them, and when
 *  A change is handed at once to every shard of the map, every target of
 *  a slot move and every copy of a promotion, as far as they answer: a
 *  shard that does not is tried again from the Directory's alarm, about a
 *  minute later, until it has them (`syncFeeds`, which never throws).
 *  The alarm does so after its move and promotion steps, one try per
 *  shard with no retry, all within FEED_SYNC_DEADLINE_MS. Before a move or
 *  a promotion takes its next step, its target or its copies must have
 *  them (`requireFeedsAt`, which throws like any failed step, and is
 *  backed off like one): so a shard indexes and pushes the changes to a
 *  slot from the moment it serves it. A shard that cannot be reached holds
 *  up nothing but its own move (or the promotion it is a copy of).
 *
 * Off by default
 *  Until an operator sets a feed (the version is 0) this reads one row and
 *  calls nobody: rebalancing and promotions run exactly as before.
 */

import {
  NO_FEEDS,
  parseFeeds,
  withFeedPrefix,
  type FeedsConfig,
  type PushPrefix,
  type SearchPrefix,
} from "../backup/feeds";
import {
  INITIAL_SHARD_COUNT,
  initialShardMap,
  allShards,
} from "../cluster/shard-map";
import { unwrap } from "../core/errors";
import { errorFields, log } from "../core/log";
import { DirectoryPlacements } from "./placements";

/** How long before shards that missed the settings are tried again. */
export const FEED_SYNC_RETRY_MS = 60_000;
/** How long the alarm waits for the shards it hands the settings to. */
export const FEED_SYNC_DEADLINE_MS = 5_000;

/** What {@link DirectoryFeeds.syncFeeds} did. */
export interface FeedSync {
  /** Shards that hold, or are about to hold, data (0 while no feed is set). */
  readonly shards: number;
  /** Shards given the settings by this call. */
  readonly synced: number;
  /** Shards that should have them and did not answer: tried again later. */
  readonly pending: number;
}

export abstract class DirectoryFeeds extends DirectoryPlacements {
  /** The feed settings (version 0 and nothing enabled until set). */
  getFeeds(): FeedsConfig {
    return this.readFeeds();
  }

  /**
   * Sets one prefix of one feed (`settings`), or removes it (null), and
   * hands the result to every shard that answers; the others are tried
   * again from the alarm.
   */
  async setFeedPrefix(
    change:
      | {
          readonly feed: "search";
          readonly prefix: string;
          readonly settings: SearchPrefix | null;
        }
      | {
          readonly feed: "push";
          readonly prefix: string;
          readonly settings: PushPrefix | null;
        },
  ): Promise<{ readonly config: FeedsConfig; readonly sync: FeedSync }> {
    const next = withFeedPrefix(this.readFeeds(), change);
    this.sql.exec(
      "UPDATE feeds SET config = ? WHERE id = 1",
      JSON.stringify(next),
    );
    // Published before the operator is answered, so that a Worker that
    // reads it after the answer sees the change (as far as KV is
    // consistent: src/worker/search-coverage.ts).
    if (change.feed === "search") {
      await this.publishSearchPrefixes(next);
    }
    return { config: next, sync: await this.syncFeeds() };
  }

  /**
   * Gives the settings to every shard that has not had this version and
   * answers: the shards of the map, the targets of moves, the copies of a
   * promotion. Never throws: a shard that does not answer is logged, and
   * the alarm is set to try again. Until a feed is set, reads one row.
   * `fromAlarm`: one try per shard, no retry, within FEED_SYNC_DEADLINE_MS,
   * and the alarm sets itself again (the caller, from `pending`).
   */
  async syncFeeds(fromAlarm = false): Promise<FeedSync> {
    const config = this.readFeeds();
    if (config.version === 0) {
      return { shards: 0, synced: 0, pending: 0 };
    }
    // Before the first data request the map does not exist yet: the
    // shards it will be made of get the settings now, as they would after.
    const map =
      this.sql.exec("SELECT 1 FROM shard_map").toArray().length === 0
        ? initialShardMap(INITIAL_SHARD_COUNT)
        : this.readMap();
    const shards = new Set<string>(allShards(map));
    for (const move of this.readMoves()) {
      shards.add(move.to);
    }
    for (const part of this.readPromotion()?.copies ?? []) {
      shards.add(part.shard);
    }
    const behind = [...shards].filter(
      (shard) => this.feedVersionAt(shard) < config.version,
    );
    const handed = await Promise.all(
      behind.map((shard) =>
        (fromAlarm
          ? this.handFeedsOnce(shard, config)
          : this.handFeeds(shard, config)
        )
          .then(() => true)
          .catch((error: unknown) => {
            log(
              "warn",
              "feed settings not handed to a shard",
              errorFields(error),
            );
            return false;
          }),
      ),
    );
    const pending: number = handed.filter((ok) => !ok).length;
    if (pending > 0) {
      log("warn", "feed settings not handed to every shard; retrying", {
        pending,
      });
      if (!fromAlarm && (await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(Date.now() + FEED_SYNC_RETRY_MS);
      }
    }
    return {
      shards: shards.size,
      synced: behind.length - pending,
      pending,
    };
  }

  /**
   * Makes sure `shards` have the settings before a step that makes them
   * serve: a move's target, a promotion's copies.
   * @throws when one cannot be reached, as the step itself would.
   */
  protected override async requireFeedsAt(
    shards: readonly string[],
    ask = false,
  ): Promise<void> {
    const config = this.readFeeds();
    if (config.version === 0) {
      return;
    }
    // `ask`: a promotion's copies, whose storage may have been wiped since
    // they were handed the settings (a discarded copy restored again):
    // handed them again whatever was noted (`applyFeeds` is idempotent).
    await Promise.all(
      shards
        .filter((shard) => ask || this.feedVersionAt(shard) < config.version)
        .map((shard) => this.handFeeds(shard, config)),
    );
  }

  private feedVersionAt(shard: string): number {
    return (
      this.sql
        .exec<{
          version: number;
        }>("SELECT version FROM feed_synced WHERE shard = ?", shard)
        .toArray()[0]?.version ?? 0
    );
  }

  private async handFeeds(shard: string, config: FeedsConfig): Promise<void> {
    await this.callShard(shard, (stub) => stub.applyFeeds(config));
    this.noteFeedsAt(shard, config);
  }

  /** One try, no retry, given up after FEED_SYNC_DEADLINE_MS. */
  private async handFeedsOnce(
    shard: string,
    config: FeedsConfig,
  ): Promise<void> {
    let timer: number | null = null;
    try {
      unwrap(
        await Promise.race([
          this.shard(shard).applyFeeds(config),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("feed settings: no answer in time")),
              this.feedSyncDeadlineMs(),
            );
          }),
        ]),
      );
    } finally {
      clearTimeout(timer);
    }
    this.noteFeedsAt(shard, config);
  }

  /** The alarm's wait for a shard (a method, so that a test can shorten it). */
  protected feedSyncDeadlineMs(): number {
    return FEED_SYNC_DEADLINE_MS;
  }

  private noteFeedsAt(shard: string, config: FeedsConfig): void {
    this.sql.exec(
      `INSERT INTO feed_synced (shard, version) VALUES (?, ?)
       ON CONFLICT (shard) DO UPDATE
         SET version = MAX(version, excluded.version)`,
      shard,
      config.version,
    );
  }

  protected readFeeds(): FeedsConfig {
    const row = this.sql
      .exec<{ config: string }>("SELECT config FROM feeds WHERE id = 1")
      .toArray()[0];
    if (row === undefined) {
      return NO_FEEDS;
    }
    try {
      return parseFeeds(JSON.parse(row.config));
    } catch {
      return NO_FEEDS;
    }
  }
}
