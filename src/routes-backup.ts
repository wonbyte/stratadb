/**
 * Operator routes for one shard's backups, below /admin/shards/<name>/.
 *
 *   GET  .../backup     how far logging and shipping got, and a data digest
 *   POST .../snapshot   write a snapshot to R2 now
 *   POST .../restore    rebuild THIS (empty) shard from another's backup:
 *                       { "from": "<shard>", "lsn"?: n, "time"?: ms }
 *   GET  .../bookmark   the platform's point-in-time recovery bookmark
 *   POST .../recover    rewind this shard with platform recovery:
 *                       { "bookmark"?: "...", "time"?: ms }
 *
 * `restore` never touches the shard it reads from, and refuses a target
 * that already holds data. `recover` rewinds a live shard in place and is
 * the last resort.
 */

import type { RestoreReport, RestoreTarget } from "./backup";
import { DomainError, unwrap, type Result } from "./errors";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "./http";
import { log } from "./log";
import { withRetry } from "./retry";
import type { Shard } from "./shard";
import { validateId } from "./validation";

function shard(ctx: RequestContext, name: string): DurableObjectStub<Shard> {
  // A fresh stub per call: a stub may be broken after an exception.
  return ctx.env.SHARD.getByName(name);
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

/** Read-only: retried like any other read. */
async function getBackup(ctx: RequestContext, name: string): Promise<Response> {
  const [status, digest] = await Promise.all([
    withRetry(() => shard(ctx, name).backupStatus()),
    withRetry(() => shard(ctx, name).digest()),
  ]);
  return jsonResponse(200, { status, digest });
}

/** Idempotent: a repeated snapshot is just another, newer snapshot. */
async function postSnapshot(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const manifest = await withRetry(() => shard(ctx, name).takeSnapshot());
  return jsonResponse(201, manifest);
}

/**
 * NOT retried automatically: a restore that failed half-way has already
 * written into the target, and the target then refuses a second attempt.
 * The operator restores into a fresh shard name instead.
 */
async function postRestore(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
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

async function getBookmark(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const bookmark = unwrap(
    await (async (): Promise<Result<string>> =>
      await shard(ctx, name).platformBookmark())(),
  );
  return jsonResponse(200, { bookmark });
}

/**
 * Stages the rewind, then restarts the shard so it takes effect. The
 * restart surfaces as a failed call, which is expected and ignored. The
 * response carries the bookmark that undoes the rewind: keep it.
 */
async function postRecover(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  const bookmark = body["bookmark"];
  if (bookmark !== undefined && typeof bookmark !== "string") {
    throw new DomainError("invalid_request", "bookmark must be a string");
  }
  const time = optionalNumber(body, "time");
  if ((bookmark === undefined) === (time === undefined)) {
    throw new DomainError(
      "invalid_request",
      "give exactly one of bookmark and time",
    );
  }
  const undoBookmark = unwrap(
    await (async (): Promise<Result<string>> =>
      await shard(ctx, name).stagePlatformRecovery({
        ...(bookmark === undefined ? {} : { bookmark }),
        ...(time === undefined ? {} : { time }),
      }))(),
  );
  log("warn", "platform recovery staged", {
    requestId: ctx.requestId,
    shard: name,
  });
  try {
    await shard(ctx, name).restartForRecovery();
  } catch {
    // The restart aborts the object, which fails this call by design.
  }
  return jsonResponse(200, { undoBookmark });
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
      return dispatch(ctx, { POST: () => postRestore(ctx, name) });
    case "bookmark":
      return dispatch(ctx, { GET: () => getBookmark(ctx, name) });
    case "recover":
      return dispatch(ctx, { POST: () => postRecover(ctx, name) });
    default:
      return null;
  }
}
