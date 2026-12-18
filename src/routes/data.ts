/**
 * The data routes, behind the guards: everything a data token may reach,
 * and nothing an operator's token alone may.
 *
 * `route` (src/index.ts) authenticates, rate limits and checks read-only
 * mode, then hands a data request here. The MCP endpoint (routes/mcp.ts)
 * hands its tool calls here too, as in-process requests built from the
 * caller's own, already authenticated, request: so an agent goes through
 * the same validation, scope checks and router helpers as any client, and
 * no other path reaches a Durable Object. /admin and /mcp are not routed
 * here: an MCP tool can reach neither (semguard
 * `mcp-reaches-data-routes-only`).
 */

import type { RuntimeConfig } from "../core/config";
import { DomainError } from "../core/errors";
import {
  dispatch,
  jsonResponse,
  STATUS_BY_CODE,
  type RequestContext,
} from "../worker/http";
import { hasBudget, releaseBudget, reserveBudget } from "../worker/budget";
import { handleTokens } from "./tokens";
import { warmShardMap } from "../cluster/router";
import { dryRunOf, isDryRun } from "../worker/dry-run";
import { handleKv, handleKvChanges, handleKvCollection } from "./kv";
import { handleKvUndo } from "./undo";
import { handleBatch } from "./batch";
import { handleLedger } from "./ledger";
import { handleTransactions } from "./transactions";
import { handleWhoami } from "./whoami";
import { handleLeases } from "./leases";
import { handleQueues } from "./queues";
import { handleChangesets } from "./changesets";
import { handleSchemas } from "./schemas";

const KV_PREFIX = "/kv/";
const LEDGER_PREFIX = "/ledger/";
const TRANSACTIONS_PREFIX = "/transactions/";
const BATCH_PREFIX = "/batch/";
const TOKENS_PATH = "/tokens";
const LEASES_PREFIX = "/leases/";
const QUEUES_PREFIX = "/queues/";
const CHANGESETS_PATH = "/changesets";
const SCHEMAS_PATH = "/schemas";

/** The operator routes' prefix: the admin token's, and only its. */
export const ADMIN_PREFIX = "/admin/";

/** The MCP endpoint (routes/mcp.ts). */
export const MCP_PATH = "/mcp";

/**
 * Percent-decodes one piece of a URL path.
 * @throws DomainError `invalid_request` on malformed percent-encoding.
 */
export function decodePath(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new DomainError(
      "invalid_request",
      "the URL path is not valid percent-encoding",
    );
  }
}

export function notFound(): never {
  throw new DomainError("not_found", "no such route");
}

/** Methods that never change data. */
const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** The POST routes that only read. */
const READ_ONLY_POST_PATHS: ReadonlySet<string> = new Set([
  "/transactions/read",
  "/batch/get",
]);

/**
 * Refuses, before any data route, a request that could change data when
 * its caller or the deployment may only read:
 *
 *  - a read-only client (`scope.readOnly`, clients.ts) is refused with
 *    403 `forbidden`, whatever route it names: it may only read
 *    (THREAT-MODEL.md, I5);
 *  - while the operator's maintenance switch (config.ts) is on, every
 *    such request is refused with 503 `read_only`.
 *
 * Admin routes are not data writes and stay usable (the admin token is
 * never read-only), otherwise the switch could not be turned off again. /mcp is
 * let through here because what an MCP request does depends on the tool
 * it calls: routes/mcp.ts checks each tool call's own request with this
 * same function before it reaches a data route, so a write tool is
 * refused and a read tool answered.
 *
 * A dry run (worker/dry-run.ts) of a route that has one writes nothing
 * and is let through: a read-only client and a deployment in maintenance
 * may rehearse a write. Its route calls only the Shard's `dryRun*` RPCs,
 * which roll back whatever they did; a request asking for a dry run of a
 * route without one is refused here (400), for every token and path, so
 * that no route ever runs for real a request meant as a rehearsal.
 */
export function refuseWritesWhenReadOnly(
  ctx: RequestContext,
  config: RuntimeConfig,
): void {
  const path = ctx.url.pathname;
  if (dryRunOf(ctx.request.method, path, ctx.request)) {
    return;
  }
  if (path.startsWith(ADMIN_PREFIX) || path === MCP_PATH || !writes(ctx)) {
    return;
  }
  if (ctx.scope.readOnly) {
    throw new DomainError(
      "forbidden",
      "this token is read-only: it may only read",
    );
  }
  if (config.readOnly) {
    throw new DomainError(
      "read_only",
      "the service is in read-only mode for maintenance; retry later",
    );
  }
}

/** Whether a data request could change data: not a read. */
function writes(ctx: RequestContext): boolean {
  if (READ_METHODS.has(ctx.request.method)) {
    return false;
  }
  return !(
    ctx.request.method === "POST" &&
    READ_ONLY_POST_PATHS.has(decodePath(ctx.url.pathname))
  );
}

/**
 * Counts a write against the client's write budget (`writesPerHour`,
 * worker/budget.ts), before it is routed: over budget, 429
 * `budget_exceeded` and nothing done. A write refused (any 4xx) did
 * nothing and is given back; one that succeeded, or whose outcome is
 * unknown (5xx), stays counted. A client without a write budget does not
 * come here. Through `handleData`, so an MCP tool call is counted too.
 */
async function countedWrite(
  ctx: RequestContext,
  route: () => Promise<Response> | Response,
): Promise<Response> {
  const held = await reserveBudget(ctx, "write", 1);
  let response: Response;
  try {
    response = await route();
  } catch (error) {
    if (error instanceof DomainError) {
      const status = STATUS_BY_CODE[error.code];
      if (status >= 400 && status < 500) {
        await releaseBudget(ctx, held);
      }
    }
    throw error;
  }
  if (response.status >= 400 && response.status < 500) {
    await releaseBudget(ctx, held);
  }
  return response;
}

/**
 * Routes an authenticated data request: the key-value, batch, ledger,
 * transaction, lease, queue and token routes. Never /admin, never /mcp.
 * A write of a client with a write budget (every request that is not a
 * read: leases, queues and /kv-undo included) is counted first
 * (`countedWrite`); a dry run writes nothing and is not counted.
 */
export function handleData(ctx: RequestContext): Promise<Response> | Response {
  if (writes(ctx) && !isDryRun(ctx.request) && hasBudget(ctx, "write")) {
    return countedWrite(ctx, () => routeData(ctx));
  }
  return routeData(ctx);
}

function routeData(ctx: RequestContext): Promise<Response> | Response {
  const path = ctx.url.pathname;
  // Fetches the shard map hint (if this isolate's copy has expired) while
  // the rest of the request is prepared, instead of after it.
  if (
    path.startsWith(KV_PREFIX) ||
    path === "/kv" ||
    path === "/kv-changes" ||
    path === "/kv-undo" ||
    path.startsWith(TRANSACTIONS_PREFIX) ||
    path.startsWith(BATCH_PREFIX) ||
    path.startsWith(LEASES_PREFIX) ||
    path.startsWith(QUEUES_PREFIX) ||
    path === CHANGESETS_PATH
  ) {
    warmShardMap(ctx.env, ctx.waitUntil);
  }
  if (path === "/") {
    return dispatch(ctx, {
      GET: () => jsonResponse(200, { service: "stratadb" }),
    });
  }
  if (path === "/whoami") {
    return handleWhoami(ctx);
  }
  if (path === TOKENS_PATH || path.startsWith(`${TOKENS_PATH}/`)) {
    const segments = path.slice(TOKENS_PATH.length + 1).split("/");
    return (
      handleTokens(ctx, path === TOKENS_PATH ? [] : segments.map(decodePath)) ??
      notFound()
    );
  }
  if (path === "/kv") {
    return handleKvCollection(ctx);
  }
  if (path === CHANGESETS_PATH || path.startsWith(`${CHANGESETS_PATH}/`)) {
    const rest = path.slice(CHANGESETS_PATH.length + 1);
    return (
      handleChangesets(
        ctx,
        path === CHANGESETS_PATH ? [] : rest.split("/").map(decodePath),
      ) ?? notFound()
    );
  }
  if (path === SCHEMAS_PATH) {
    return handleSchemas(ctx, []);
  }
  if (path === "/kv-changes") {
    return handleKvChanges(ctx);
  }
  if (path === "/kv-undo") {
    return handleKvUndo(ctx);
  }
  if (path.startsWith(BATCH_PREFIX)) {
    const segments = path.slice(BATCH_PREFIX.length).split("/");
    return handleBatch(ctx, segments.map(decodePath)) ?? notFound();
  }
  if (path.startsWith(KV_PREFIX)) {
    // Everything after the prefix is the key, so keys may contain slashes.
    return handleKv(ctx, decodePath(path.slice(KV_PREFIX.length)));
  }
  if (path.startsWith(LEDGER_PREFIX)) {
    const segments = path.slice(LEDGER_PREFIX.length).split("/");
    return handleLedger(ctx, segments.map(decodePath)) ?? notFound();
  }
  if (path.startsWith(TRANSACTIONS_PREFIX)) {
    const segments = path.slice(TRANSACTIONS_PREFIX.length).split("/");
    return handleTransactions(ctx, segments.map(decodePath)) ?? notFound();
  }
  if (path.startsWith(LEASES_PREFIX)) {
    const segments = path.slice(LEASES_PREFIX.length).split("/");
    return handleLeases(ctx, segments.map(decodePath)) ?? notFound();
  }
  if (path.startsWith(QUEUES_PREFIX)) {
    const segments = path.slice(QUEUES_PREFIX.length).split("/");
    return handleQueues(ctx, segments.map(decodePath)) ?? notFound();
  }
  return notFound();
}
