/**
 * The stateless Worker in front of the shards.
 *
 * It owns nothing: it validates input, picks a shard, forwards the call with
 * the shared retry policy, and turns results and errors into HTTP. All state
 * and all transactional logic live in the Shard Durable Object.
 */

import { NO_SCOPE } from "./worker/clients";
import { requireBearerToken } from "./worker/auth";
import { loadConfig, type RuntimeConfig } from "./core/config";
import { DomainError } from "./core/errors";
import {
  dispatch,
  jsonResponse,
  REQUEST_ID_HEADER,
  callerOf,
  clientRequestIdOf,
  requestIdFor,
  toErrorResponse,
  type RequestContext,
} from "./worker/http";
import { errorFields, log } from "./core/log";
import {
  recordRequest,
  routeNameOf,
  traceOf,
  TRACEPARENT_HEADER,
  traceparentOf,
  type Trace,
} from "./core/observability";
import {
  enforceRateLimit,
  fromEdge,
  recentlyThrottled,
} from "./worker/rate-limit";
import { jurisdictionOf, type Jurisdiction } from "./core/jurisdiction";
import {
  directoryStub,
  knownResidencyRefusal,
  requireResidency,
} from "./cluster/residency";
import { warmShardMap } from "./cluster/router";
import { handleAdmin } from "./routes/admin";
import { handleKv, handleKvChanges, handleKvCollection } from "./routes/kv";
import { handleBatch } from "./routes/batch";
import { handleLedger } from "./routes/ledger";
import { handleTransactions } from "./routes/transactions";
import { handleWhoami } from "./routes/whoami";

// Durable Object classes must be exported from the Worker's entry module.
export { Coordinator } from "./coordinator/coordinator";
export { Directory } from "./directory/directory";
export { Shard } from "./shard/shard";

const KV_PREFIX = "/kv/";
const LEDGER_PREFIX = "/ledger/";
const ADMIN_PREFIX = "/admin/";
const TRANSACTIONS_PREFIX = "/transactions/";
const BATCH_PREFIX = "/batch/";

/**
 * Percent-decodes one piece of a URL path.
 * @throws DomainError `invalid_request` on malformed percent-encoding.
 */
function decodePath(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new DomainError(
      "invalid_request",
      "the URL path is not valid percent-encoding",
    );
  }
}

function notFound(): never {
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
 * Refuses, before any route, a request that could change data when its
 * caller or the deployment may only read:
 *
 *  - a read-only client (`scope.readOnly`, clients.ts) is refused with
 *    403 `forbidden`, whatever route it names: it may only read
 *    (THREAT-MODEL.md, I5);
 *  - while the operator's maintenance switch (config.ts) is on, every
 *    such request is refused with 503 `read_only`.
 *
 * Admin routes are not data writes and stay usable (the admin token is
 * never read-only), otherwise the switch could not be turned off again.
 */
function refuseWritesWhenReadOnly(
  ctx: RequestContext,
  config: RuntimeConfig,
): void {
  const path = ctx.url.pathname;
  if (READ_METHODS.has(ctx.request.method) || path.startsWith(ADMIN_PREFIX)) {
    return;
  }
  if (
    ctx.request.method === "POST" &&
    READ_ONLY_POST_PATHS.has(decodePath(path))
  ) {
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

/**
 * /health: the running version and the jurisdiction. 503 when the
 * deployment cannot serve: an invalid `JURISDICTION`, or one that this
 * isolate has already found to differ from the recorded one (/health reads
 * no record itself: it takes no credentials).
 */
function health(ctx: RequestContext): Response {
  // The running version, to tell which deploy answered.
  const version = ctx.env.CF_VERSION_METADATA?.id ?? null;
  let jurisdiction: Jurisdiction | null;
  try {
    jurisdiction = jurisdictionOf(ctx.env);
  } catch (error) {
    const reason =
      error instanceof DomainError ? error.message : "misconfigured";
    return jsonResponse(503, { status: "misconfigured", reason, version });
  }
  const refusal = knownResidencyRefusal(ctx.env);
  if (refusal !== null) {
    return jsonResponse(503, {
      status: "misconfigured",
      reason: refusal,
      version,
      jurisdiction,
    });
  }
  return jsonResponse(200, { status: "ok", version, jurisdiction });
}

/**
 * Maps a request to its handler.
 *
 * /health is the only route that skips authentication, so that uptime
 * checks need no credentials. Authentication runs before any other routing,
 * which also means an anonymous caller cannot probe which paths exist.
 */
async function route(ctx: RequestContext): Promise<Response> {
  const path = ctx.url.pathname;
  if (path === "/health") {
    return dispatch(ctx, { GET: () => health(ctx) });
  }
  const config = await loadConfig(ctx.env);
  const edge = fromEdge(ctx.request);
  if (!edge) {
    // A service binding: limited per caller name, before authentication.
    await enforceRateLimit(ctx.request, ctx.env, config, ctx.requestId, null);
  }
  // From an address already over its limit for failed authentications, a
  // client token that would need a lookup is counted first, so that while
  // the address stays over, guesses are refused without one. The shared
  // tokens and cached clients need no lookup and are not held up.
  let counted = false;
  const beforeLookup =
    edge && recentlyThrottled(ctx.request)
      ? async () => {
          counted = true;
          await enforceRateLimit(
            ctx.request,
            ctx.env,
            config,
            ctx.requestId,
            null,
          );
        }
      : undefined;
  let caller: Awaited<ReturnType<typeof requireBearerToken>>;
  try {
    caller = await requireBearerToken(
      ctx.request,
      ctx.env,
      path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
      ctx.requestId,
      beforeLookup,
    );
  } catch (error) {
    // A failed attempt counts against its address, so guessing tokens is
    // throttled: over the limit, the answer is 429 instead of 401.
    if (
      edge &&
      !counted &&
      error instanceof DomainError &&
      error.code === "unauthorized"
    ) {
      await enforceRateLimit(ctx.request, ctx.env, config, ctx.requestId, null);
    }
    throw error;
  }
  if (edge) {
    // Per client, not per address: callers can share an address.
    await enforceRateLimit(
      ctx.request,
      ctx.env,
      config,
      ctx.requestId,
      caller.client,
    );
  }
  ctx.client = caller.client;
  ctx.auth = caller.auth;
  ctx.scope = caller.scope;
  if (
    path.startsWith(ADMIN_PREFIX) &&
    ctx.request.method !== "GET" &&
    ctx.request.method !== "HEAD"
  ) {
    // The audit trail of operator actions: what was asked, and when.
    const method: string = ctx.request.method;
    // semguard: -no-logged-secrets -- an /admin path names shards, clients and actions, never keys or account ids
    log("info", "admin request", {
      requestId: ctx.requestId,
      method,
      // semguard: -log-fields-flat -- an /admin path, as above
      path,
    });
  }
  // Before anything reaches a Durable Object: the jurisdiction is valid
  // and is the one the deployment's data is in (residency.ts). Admin
  // routes too: they reach the same objects.
  await requireResidency(ctx.env);
  refuseWritesWhenReadOnly(ctx, config);
  // Fetches the shard map hint (if this isolate's copy has expired) while
  // the rest of the request is prepared, instead of after it.
  if (
    path.startsWith(KV_PREFIX) ||
    path === "/kv" ||
    path === "/kv-changes" ||
    path.startsWith(TRANSACTIONS_PREFIX) ||
    path.startsWith(BATCH_PREFIX)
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
  if (path === "/kv") {
    return handleKvCollection(ctx);
  }
  if (path === "/kv-changes") {
    return handleKvChanges(ctx);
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
  if (path.startsWith(ADMIN_PREFIX)) {
    const segments = path.slice(ADMIN_PREFIX.length).split("/");
    return handleAdmin(ctx, segments.map(decodePath)) ?? notFound();
  }
  return notFound();
}

/**
 * Runs the route and guarantees a response: every thrown value, domain error
 * or bug, becomes the standard JSON error shape.
 */
async function respond(ctx: RequestContext): Promise<Response> {
  try {
    return await route(ctx);
  } catch (error) {
    return toErrorResponse(error, ctx.requestId);
  }
}

/**
 * The Cron Trigger (cloudflare.config.ts `triggers`): runs the orphan sweep for
 * a bounded time (orphan-sweep.ts). The Directory checks read-only mode and
 * `orphanSweepEnabled` itself, so the admin route obeys them too; reading
 * the configuration here as well spares it a call when the sweep is off.
 */
async function scheduled(env: Cloudflare.Env): Promise<void> {
  const config = await loadConfig(env);
  if (config.readOnly || !config.orphanSweepEnabled) {
    return;
  }
  try {
    // Not in a jurisdiction other than the data's (residency.ts).
    await requireResidency(env);
    await directoryStub(env).sweepOrphans();
  } catch (error) {
    // The next run carries on from the last page saved.
    log("error", "scheduled orphan sweep failed", errorFields(error));
  }
}

export default {
  async scheduled(_controller, env, executionContext): Promise<void> {
    executionContext.waitUntil(scheduled(env));
  },

  async fetch(request, env, executionContext): Promise<Response> {
    // Date.now() is used for the duration only, never for ordering.
    const startedAt = Date.now();
    const ctx: RequestContext = {
      request,
      env,
      url: new URL(request.url),
      requestId: requestIdFor(request),
      waitUntil: (work) => executionContext.waitUntil(work),
      client: "",
      auth: null,
      scope: NO_SCOPE,
    };
    const trace: Trace = traceOf(request);
    const response = await respond(ctx);

    response.headers.set(REQUEST_ID_HEADER, ctx.requestId);
    response.headers.set(TRACEPARENT_HEADER, traceparentOf(trace));
    // Responses are JSON or plain text; never let a browser guess otherwise.
    response.headers.set("x-content-type-options", "nosniff");
    // Nothing this API returns may be stored by a browser or proxy unless a
    // route says otherwise (key-value reads allow revalidated reuse). A
    // balance, above all, must never be replayed from an HTTP cache.
    if (!response.headers.has("cache-control")) {
      response.headers.set("cache-control", "no-store");
    }

    const metric = {
      route: routeNameOf(ctx.url.pathname),
      method: request.method,
      status: response.status,
      durationMs: Date.now() - startedAt,
      cache: response.headers.get("x-stratadb-cache") ?? "",
      caller: callerOf(request),
      client: ctx.client,
      colo: typeof request.cf?.colo === "string" ? request.cf.colo : "",
    };
    recordRequest(env, metric);
    // The path is not logged: it contains keys and account ids, which may
    // be sensitive. The route name and the request id identify the request.
    log("info", "request", {
      requestId: ctx.requestId,
      clientRequestId: clientRequestIdOf(request),
      traceId: trace.traceId,
      spanId: trace.spanId,
      // semguard: -log-fields-flat -- the request's metric: route name, method, status, duration, cache, caller, colo and client name
      ...metric,
    });
    return response;
  },
} satisfies ExportedHandler<Cloudflare.Env>;
