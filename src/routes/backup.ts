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
import { validateId } from "../core/validation";

/** Names the shard map gives its shards (see shardName in shard-map.ts). */
const SHARD_NAME_PATTERN = /^shard-\d+$/;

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
