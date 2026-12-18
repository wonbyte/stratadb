/**
 * Operator routes for one shard's backups, below /admin/shards/<name>/.
 *
 *   GET  .../backup     how far logging and shipping got
 *                       (?digest=true adds a fingerprint of all data)
 *   POST .../snapshot   write a snapshot to R2 now
 *   POST .../restore    rebuild THIS (empty) shard from another's backup:
 *                       { "from": "<shard>", "lsn"?: n, "time"?: ms }
 *   DELETE .../restore  delete THIS restored copy (after a drill)
 *   POST .../promote    put THIS restored copy into service in place of
 *                       the shard it was restored from (see
 *                       Directory.promote)
 *
 * `restore` never touches the shard it reads from, refuses a target that
 * already holds data, and refuses target names the shard map uses.
 *
 * There is deliberately no route to rewind a live shard in place with the
 * platform's point-in-time recovery. A rewound shard would reclaim slots
 * that have since moved to another shard (making a key writable on two
 * shards), reuse change-log numbers already in R2, and reuse value versions
 * the read cache trusts. See the runbook for how to use it safely.
 */

import type {
  RestoreReport,
  RestoreTarget,
  SnapshotManifest,
} from "../backup/backup";
import type { PromotionReport } from "../directory/promotions";
import { DomainError, unwrap, type Result } from "../core/errors";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "../worker/http";
import { directoryStub, shardStub } from "../cluster/residency";
import { withRetry } from "../core/retry";
import type { Shard } from "../shard/shard";
import { validateId, validatePrefix } from "../core/validation";
import { changesQueue, vectorBindings } from "../backup/feed-bindings";
import {
  parsePushSettings,
  parseSearchSettings,
  publishedSearchOf,
  type FeedsConfig,
} from "../backup/feeds";
import { rememberPublishedSearch } from "../worker/search-coverage";
import type { FeedSync } from "../directory/feeds";
import type { ShardFeedStatus } from "../shard/feed-rpcs";
import { log } from "../core/log";
import { compareKeys } from "../kv/kv";
import { allShards } from "../cluster/shard-map";

/**
 * Names the shard map gives its shards (shardName in shard-map.ts) and
 * placements give theirs (placementShardName).
 */
const SHARD_NAME_PATTERN = /^(shard-\d+|placement-\d+-shard-\d+)$/;

function shard(ctx: RequestContext, name: string): DurableObjectStub<Shard> {
  // A fresh stub per call: a stub may be broken after an exception.
  return shardStub(ctx.env, name);
}

function optionalNumber(
  body: Record<string, unknown>,
  name: string,
): number | undefined {
  const value = body[name];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new DomainError(
      "invalid_request",
      `${name} must be a non-negative integer`,
    );
  }
  return value;
}

/**
 * Read-only: retried like any other read.
 *
 * The digest is opt-in (`?digest=true`). It hashes every row of every
 * table in one synchronous call, and while it runs the shard serves
 * nothing else; on a large shard it can take seconds, or exceed the CPU
 * limit. Routine status checks must not pay that.
 */
async function getBackup(ctx: RequestContext, name: string): Promise<Response> {
  const status = await withRetry(() => shard(ctx, name).backupStatus());
  const digest =
    ctx.url.searchParams.get("digest") === "true"
      ? await withRetry(() => shard(ctx, name).digest())
      : null;
  return jsonResponse(200, { status, digest });
}

/** Writes a snapshot. Answers 409 while another one is running. */
async function postSnapshot(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  // A misspelled name would otherwise snapshot a new, empty shard into R2.
  const status = await withRetry(() => shard(ctx, name).backupStatus());
  if (status.currentLsn === 0) {
    throw new DomainError(
      "not_found",
      `${name} holds nothing to snapshot; check the name against /admin/shard-map`,
    );
  }
  // Not retried: a retry could overlap the first attempt still running.
  // The shard refuses a second concurrent snapshot anyway.
  const manifest = unwrap(
    await (async (): Promise<Result<SnapshotManifest>> =>
      await shard(ctx, name).takeSnapshot())(),
  );
  return jsonResponse(201, manifest);
}

/**
 * NOT retried automatically: a retry could overlap the first attempt still
 * running (the target refuses that). A restore that failed can be sent
 * again by the operator, into the same target from the same source; it
 * starts over.
 */
async function postRestore(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  if (SHARD_NAME_PATTERN.test(name)) {
    // A copy under a name the shard map uses could be handed slots by a
    // later rebalance, and would then serve restored (old) data as live.
    throw new DomainError(
      "invalid_request",
      `restore into a name outside the shard map's scheme, not ${name}`,
    );
  }
  const body = await readJsonObject(ctx.request);
  const from = body["from"];
  validateId(from, "from");
  const lsn = optionalNumber(body, "lsn");
  const time = optionalNumber(body, "time");
  const target: RestoreTarget = {
    ...(lsn === undefined ? {} : { lsn }),
    ...(time === undefined ? {} : { time }),
  };
  // Awaiting inside an async function with a declared return type collapses
  // the union of promise types the RPC stub produces.
  const report = unwrap(
    await (async (): Promise<Result<RestoreReport>> =>
      await shard(ctx, name).restoreFrom(from, target))(),
  );
  return jsonResponse(200, report);
}

/** Deletes a restored copy. A live shard refuses (see Shard.discardCopy). */
async function deleteRestore(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  if (SHARD_NAME_PATTERN.test(name)) {
    throw new DomainError(
      "invalid_request",
      `${name} is a name the shard map uses; only restored copies can be discarded`,
    );
  }
  unwrap(
    await (async (): Promise<Result<void>> =>
      await shard(ctx, name).discardCopy())(),
  );
  return new Response(null, { status: 204 });
}

/**
 * Promotes a restored copy. Retried: a repeated promotion of the same copy
 * resumes it rather than starting another.
 */
async function postPromote(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const report = unwrap(
    await withRetry(
      async (): Promise<Result<PromotionReport>> =>
        await directoryStub(ctx.env).promote(name),
    ),
  );
  return jsonResponse(200, report);
}

/**
 * Routes /admin/shards/<name>/<action>. Returns null when nothing matches.
 */
export function handleShardAdmin(
  ctx: RequestContext,
  name: string,
  action: string,
): Promise<Response> | Response | null {
  validateId(name, "shard name");
  switch (action) {
    case "backup":
      return dispatch(ctx, { GET: () => getBackup(ctx, name) });
    case "snapshot":
      return dispatch(ctx, { POST: () => postSnapshot(ctx, name) });
    case "restore":
      return dispatch(ctx, {
        POST: () => postRestore(ctx, name),
        DELETE: () => deleteRestore(ctx, name),
      });
    case "promote":
      return dispatch(ctx, { POST: () => postPromote(ctx, name) });
    default:
      return null;
  }
}

/**
 * Each shard's feed status (feed-rpcs.ts `feedStatus`), for the shards of
 * the map; a shard that does not answer is listed with its error code.
 */
async function feedStatuses(
  ctx: RequestContext,
): Promise<Record<string, unknown>[]> {
  const map = await withRetry(() => directoryStub(ctx.env).getMap());
  const names = allShards(map).sort(compareKeys);
  return Promise.all(
    names.map(async (name) => {
      try {
        const status = unwrap<ShardFeedStatus>(
          await withRetry<Result<ShardFeedStatus>>(() =>
            shard(ctx, name).feedStatus(),
          ),
        );
        return { shard: name, ...status };
      } catch (error) {
        return {
          shard: name,
          error: error instanceof DomainError ? error.code : "unavailable",
        };
      }
    }),
  );
}

/**
 * GET /admin/search, /admin/push: the feed's prefixes, whether its
 * bindings are there, and each shard's progress.
 */
async function getFeed(
  ctx: RequestContext,
  feed: "search" | "push",
): Promise<Response> {
  const config = await withRetry(() => directoryStub(ctx.env).getFeeds());
  const shards = await feedStatuses(ctx);
  return jsonResponse(200, {
    version: config.version,
    prefixes: feed === "search" ? config.search : config.push,
    ...(feed === "search"
      ? { vectors: vectorBindings(ctx.env) !== null }
      : { queue: changesQueue(ctx.env) !== null }),
    shards: shards.map((status) => ({
      shard: status.shard,
      ...(status.error !== undefined
        ? { error: status.error }
        : {
            version: status.version,
            ...(feed === "search"
              ? { search: status.search }
              : { push: status.push }),
          }),
    })),
  });
}

/**
 * PUT /admin/search/<prefix> (`{text?, embed?}`) and /admin/push/<prefix>
 * (`{values?}`): enables the prefix, or changes what it does, and hands
 * the settings to every shard. DELETE turns it off. The answer says
 * whether the bindings the feed needs are there: without them the
 * setting is kept, and acts once they are added.
 */
async function putFeedPrefix(
  ctx: RequestContext,
  feed: "search" | "push",
  prefix: string,
): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  const result = await withRetry(() =>
    directoryStub(ctx.env).setFeedPrefix(
      feed === "search"
        ? {
            feed,
            prefix,
            settings: parseSearchSettings(prefix, body),
          }
        : { feed, prefix, settings: parsePushSettings(prefix, body) },
    ),
  );
  if (feed === "search") {
    // This isolate sees the change at once (search-coverage.ts).
    rememberPublishedSearch(publishedSearchOf(result.config));
  }
  const count: number = (
    feed === "search" ? result.config.search : result.config.push
  ).length;
  log("info", `${feed} prefix set`, { requestId: ctx.requestId, count });
  return jsonResponse(200, feedAnswer(ctx, feed, result));
}

async function deleteFeedPrefix(
  ctx: RequestContext,
  feed: "search" | "push",
  prefix: string,
): Promise<Response> {
  validatePrefix(prefix);
  const result = await withRetry(() =>
    directoryStub(ctx.env).setFeedPrefix(
      feed === "search"
        ? { feed, prefix, settings: null }
        : { feed, prefix, settings: null },
    ),
  );
  if (feed === "search") {
    // This isolate sees the change at once (search-coverage.ts).
    rememberPublishedSearch(publishedSearchOf(result.config));
  }
  const count: number = (
    feed === "search" ? result.config.search : result.config.push
  ).length;
  log("info", `${feed} prefix removed`, { requestId: ctx.requestId, count });
  return jsonResponse(200, feedAnswer(ctx, feed, result));
}

function feedAnswer(
  ctx: RequestContext,
  feed: "search" | "push",
  result: { readonly config: FeedsConfig; readonly sync: FeedSync },
): Record<string, unknown> {
  return {
    version: result.config.version,
    prefixes: feed === "search" ? result.config.search : result.config.push,
    ...(feed === "search"
      ? { vectors: vectorBindings(ctx.env) !== null }
      : { queue: changesQueue(ctx.env) !== null }),
    shards: result.sync.shards,
    synced: result.sync.synced,
    pending: result.sync.pending,
  };
}

/**
 * Routes /admin/search[/<prefix>] and /admin/push[/<prefix>]: `rest` is
 * what follows the feed's name (a prefix may hold slashes). Null when no
 * route matches.
 */
export function handleFeedAdmin(
  ctx: RequestContext,
  feed: string,
  rest: readonly string[],
): Promise<Response> | Response | null {
  const path = validateFeedPath(feed, rest);
  if (path === null) {
    return null;
  }
  const { name, prefix } = path;
  if (prefix === null) {
    return dispatch(ctx, { GET: () => getFeed(ctx, name) });
  }
  return dispatch(ctx, {
    PUT: () => putFeedPrefix(ctx, name, prefix),
    DELETE: () => deleteFeedPrefix(ctx, name, prefix),
  });
}

/**
 * The feed a path names, and the prefix after it (null when none). The
 * prefix is validated by each method's own parser (validatePrefix), with
 * the body it comes with. Null when `feed` names no feed.
 */
function validateFeedPath(
  feed: string,
  rest: readonly string[],
): { name: "search" | "push"; prefix: string | null } | null {
  if (feed !== "search" && feed !== "push") {
    return null;
  }
  return { name: feed, prefix: rest.length === 0 ? null : rest.join("/") };
}
