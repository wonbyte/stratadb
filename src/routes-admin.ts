/**
 * Operator routes.
 *
 *   GET  /admin/shard-map    the authoritative map and moves in progress
 *   POST /admin/rebalance    spread slots evenly over { "shardCount": n }
 */

import {
  DIRECTORY_NAME,
  type Directory,
  type RebalancePlan,
} from "./directory";
import { unwrap, type Result } from "./errors";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "./http";
import { withRetry } from "./retry";

function directory(env: Cloudflare.Env): DurableObjectStub<Directory> {
  return env.DIRECTORY.getByName(DIRECTORY_NAME);
}

/** Read-only, so it goes through the retry policy. */
async function getShardMap(ctx: RequestContext): Promise<Response> {
  const status = await withRetry(() => directory(ctx.env).status());
  return jsonResponse(200, status);
}

/**
 * Starts a rebalance and answers 202: the move itself runs in the
 * Directory's alarm. Safe to retry: while the first request's moves are in
 * progress a repeat is refused with 409, and once they are done a repeat
 * plans zero moves.
 */
async function postRebalance(ctx: RequestContext): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  // Validated by the Directory, which owns the limits.
  const shardCount = body["shardCount"] as number;
  // The stub types an async method that returns a Result as a union of
  // promises, which TypeScript cannot unify with Promise<Result>. Awaiting
  // inside an async function with a declared return type collapses it.
  const plan = unwrap(
    await withRetry(
      async (): Promise<Result<RebalancePlan>> =>
        await directory(ctx.env).rebalance(shardCount),
    ),
  );
  return jsonResponse(202, plan);
}

/**
 * Routes a path below /admin. Returns null when no admin route matches.
 */
export function handleAdmin(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response | null {
  if (segments.length !== 1) {
    return null;
  }
  if (segments[0] === "shard-map") {
    return dispatch(ctx, { GET: getShardMap });
  }
  if (segments[0] === "rebalance") {
    return dispatch(ctx, { POST: postRebalance });
  }
  return null;
}
