/**
 * The stateless Worker in front of the shards.
 *
 * It owns nothing: it validates input, picks a shard, forwards the call with
 * the shared retry policy, and turns results and errors into HTTP. All state
 * and all transactional logic live in the Shard Durable Object.
 */

import { NO_POLICY, NO_SCOPE } from "./worker/clients";
import { requireBearerToken } from "./worker/auth";
import { loadConfig } from "./core/config";
import { DomainError } from "./core/errors";
import {
  dispatch,
  jsonResponse,
  REQUEST_ID_HEADER,
  callerOf,
  clientRequestIdOf,
  errorCodeOf,
  requestIdFor,
  toErrorResponse,
  type RequestContext,
} from "./worker/http";
import { errorFields, log } from "./core/log";
import {
  recordRequest,
  methodNameOf,
  routeNameOf,
  traceOf,
  TRACEPARENT_HEADER,
  traceparentOf,
  type Trace,
  adminRouteNameOf,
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
import { handleAdmin } from "./routes/admin";
import {
  ADMIN_PREFIX,
  decodePath,
  handleData,
  MCP_PATH,
  notFound,
  refuseWritesWhenReadOnly,
} from "./routes/data";
import { handleMcp } from "./routes/mcp";
import { handleConsole, isConsolePath } from "./routes/console";
import { handleOAuth, isOAuthPath, mcpChallenge } from "./routes/oauth";
import { SERVER_VERSION } from "./core/version";

// Durable Object classes must be exported from the Worker's entry module.
export { Budget } from "./budget/budget";
export { Coordinator } from "./coordinator/coordinator";
export { Directory } from "./directory/directory";
export { Shard } from "./shard/shard";

/**
 * /health: the running version, the server's release version and the
 * jurisdiction. It takes no credentials, so it says nothing more: the
 * feature list is for authenticated callers (/whoami; THREAT-MODEL.md,
 * I70). 503 when the
 * deployment cannot serve: an invalid `JURISDICTION`, or one that this
 * isolate has already found to differ from the recorded one (/health reads
 * no record itself: it takes no credentials).
 */
function health(ctx: RequestContext): Response {
  // The running version, to tell which deploy answered.
  const version = ctx.env.CF_VERSION_METADATA?.id ?? null;
  // The release, from src/core/version.ts: a constant, no lookup.
  const serverVersion = SERVER_VERSION;
  let jurisdiction: Jurisdiction | null;
  try {
    jurisdiction = jurisdictionOf(ctx.env);
  } catch (error) {
    const reason =
      error instanceof DomainError ? error.message : "misconfigured";
    return jsonResponse(503, {
      status: "misconfigured",
      reason,
      version,
      serverVersion,
    });
  }
  const refusal = knownResidencyRefusal(ctx.env);
  if (refusal !== null) {
    return jsonResponse(503, {
      status: "misconfigured",
      reason: refusal,
      version,
      serverVersion,
      jurisdiction,
    });
  }
  return jsonResponse(200, {
    status: "ok",
    version,
    serverVersion,
    jurisdiction,
  });
}

/**
 * Maps a request to its handler.
 *
 * /health is the only route that skips authentication, so that uptime
 * checks need no credentials. Authentication runs before any other routing,
 * which also means an anonymous caller cannot probe which paths exist.
 *
 * The one other exception, while the runtime configuration's
 * `oauthEnabled` is on: the OAuth endpoints for the MCP server
 * (routes/oauth.ts, exactly the paths `isOAuthPath` lists), where a client
 * registers and gets a token, so it has none yet. They are rate limited
 * per address first, and reach no data route, shard, coordinator or
 * /admin: only the Budget object that keeps a client's OAuth records,
 * after the residency check (THREAT-MODEL.md, S12, I40). With it off they are routed like any path.
 *
 * And while the deployment's `ADMIN_CONSOLE` variable is "on": GET
 * /admin/console, the operator console's static page (routes/console.ts),
 * which holds no data and reaches nothing; also rate limited per address
 * first (THREAT-MODEL.md, S20, I80). Every request the page then makes
 * carries the admin token and is routed below like curl's.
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
  if (isConsolePath(path, ctx.request.method, ctx.env)) {
    if (edge) {
      // Anonymous, like /health, but limited per address first.
      await enforceRateLimit(ctx.request, ctx.env, config, ctx.requestId, null);
    }
    return handleConsole(ctx);
  }
  if (config.oauthEnabled && isOAuthPath(path)) {
    if (edge) {
      // Anonymous by necessity: limited per address, like a failed
      // authentication, before anything else.
      await enforceRateLimit(ctx.request, ctx.env, config, ctx.requestId, null);
    }
    // They keep codes and grants in a client's Budget object: none is
    // reached, or created, outside the jurisdiction the data is in.
    await requireResidency(ctx.env);
    return handleOAuth(ctx);
  }
  // From an address already over its limit for failed authentications, a
  // client token that would need a lookup is counted first, so that while
  // the address stays over, guesses are refused without one. The shared
  // tokens and cached clients need no lookup and are not held up.
  let counted = false;
  const beforeLookup =
    edge && recentlyThrottled(ctx.request)
      ? async () => {
          if (counted) {
            // One request, one count: a minted token's lookup is followed
            // by its client's.
            return;
          }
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
  if (config.oauthEnabled) {
    // An OAuth access token is looked up in its client's Budget object:
    // not before the jurisdiction is known to be the data's (as below,
    // for everything else).
    await requireResidency(ctx.env);
  }
  let caller: Awaited<ReturnType<typeof requireBearerToken>>;
  try {
    caller = await requireBearerToken(
      ctx.request,
      ctx.env,
      path.startsWith(ADMIN_PREFIX) ? "admin" : "api",
      ctx.requestId,
      beforeLookup,
      config.oauthEnabled,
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
    if (
      config.oauthEnabled &&
      path === MCP_PATH &&
      error instanceof DomainError &&
      error.code === "unauthorized"
    ) {
      // Where an MCP client finds how to get a token (RFC 9728, the MCP
      // authorization specification).
      const response = toErrorResponse(error, ctx.requestId);
      response.headers.set("www-authenticate", mcpChallenge(ctx.url.origin));
      return response;
    }
    throw error;
  }
  // Before the rate limit, so that its 429 is counted against the client
  // in the request's metric and log line, as every later refusal is.
  ctx.client = caller.client;
  ctx.auth = caller.auth;
  ctx.scope = caller.scope;
  ctx.policy = caller.policy;
  ctx.delegation = caller.delegation;
  ctx.grantId = caller.grantId;
  ctx.clientId = caller.clientId;
  ctx.clientCreatedAt = caller.clientCreatedAt;
  ctx.secretFingerprint = caller.secretFingerprint;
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
  if (
    path.startsWith(ADMIN_PREFIX) &&
    ctx.request.method !== "GET" &&
    ctx.request.method !== "HEAD"
  ) {
    // The audit trail of operator actions: what was asked, and when.
    const method: string = ctx.request.method;
    // The route, never the path: a path may name a key prefix
    // (`/admin/schemas/<prefix>`), which is never logged (G1).
    // semguard: -no-logged-secrets -- adminRouteNameOf keeps only the words the admin routes match and stars every other segment: no key prefix, name or id
    log("info", "admin request", {
      requestId: ctx.requestId,
      method,
      // semguard: -log-fields-flat -- an /admin route of fixed words and stars, as above
      route: adminRouteNameOf(path),
    });
  }
  // Before anything reaches a Durable Object: the jurisdiction is valid
  // and is the one the deployment's data is in (residency.ts). Admin
  // routes too: they reach the same objects.
  await requireResidency(ctx.env);
  refuseWritesWhenReadOnly(ctx, config);
  if (path === MCP_PATH) {
    // Each tool call is a data request of its own, checked for read-only
    // mode and routed by handleData; never /admin (routes/mcp.ts).
    return handleMcp(ctx);
  }
  if (path.startsWith(ADMIN_PREFIX)) {
    const segments = path.slice(ADMIN_PREFIX.length).split("/");
    return handleAdmin(ctx, segments.map(decodePath)) ?? notFound();
  }
  return handleData(ctx);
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
    const trace: Trace = traceOf(request);
    const ctx: RequestContext = {
      request,
      env,
      url: new URL(request.url),
      requestId: requestIdFor(request),
      traceId: trace.traceId,
      waitUntil: (work) => executionContext.waitUntil(work),
      client: "",
      auth: null,
      scope: NO_SCOPE,
      policy: NO_POLICY,
      delegation: null,
      grantId: null,
    };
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
      method: methodNameOf(request.method),
      status: response.status,
      durationMs: Date.now() - startedAt,
      cache: response.headers.get("x-stratadb-cache") ?? "",
      caller: callerOf(request),
      client: ctx.client,
      colo: typeof request.cf?.colo === "string" ? request.cf.colo : "",
      credential: ctx.auth ?? "",
      errorCode: errorCodeOf(response),
    };
    recordRequest(env, metric);
    const tokenId: string = ctx.delegation?.id ?? "";
    // The path is not logged: it contains keys and account ids, which may
    // be sensitive. The route name and the request id identify the request.
    log("info", "request", {
      requestId: ctx.requestId,
      clientRequestId: clientRequestIdOf(request),
      // A child token's id (delegation.ts): not a secret, and which
      // sub-agent of the client made the request.
      tokenId,
      traceId: trace.traceId,
      spanId: trace.spanId,
      // semguard: -log-fields-flat -- the request's metric: route name, method, status, duration, cache, caller, colo, client name, credential kind and error code
      ...metric,
    });
    return response;
  },
} satisfies ExportedHandler<Cloudflare.Env>;
