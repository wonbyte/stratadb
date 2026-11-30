/**
 * The stateless Worker in front of the shards.
 *
 * It owns nothing: it validates input, picks a shard, forwards the call with
 * the shared retry policy, and turns results and errors into HTTP. All state
 * and all transactional logic live in the Shard Durable Object.
 */

import { requireBearerToken } from "./auth";
import { DomainError } from "./errors";
import {
  dispatch,
  jsonResponse,
  REQUEST_ID_HEADER,
  requestIdFor,
  toErrorResponse,
  type RequestContext,
} from "./http";
import { log } from "./log";
import { handleAdmin } from "./routes-admin";
import { handleKv } from "./routes-kv";
import { handleLedger } from "./routes-ledger";
import { handleTransactions } from "./routes-transactions";

// Durable Object classes must be exported from the Worker's entry module.
export { Coordinator } from "./coordinator";
export { Directory } from "./directory";
export { Shard } from "./shard";

const KV_PREFIX = "/kv/";
const LEDGER_PREFIX = "/ledger/";
const ADMIN_PREFIX = "/admin/";
const TRANSACTIONS_PREFIX = "/transactions/";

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
    return dispatch(ctx, { GET: () => jsonResponse(200, { status: "ok" }) });
  }
  await requireBearerToken(ctx.request, ctx.env, ctx.requestId);
  if (path === "/") {
    return dispatch(ctx, {
      GET: () => jsonResponse(200, { service: "stratadb" }),
    });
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

export default {
  async fetch(request, env): Promise<Response> {
    const ctx: RequestContext = {
      request,
      env,
      url: new URL(request.url),
      requestId: requestIdFor(request),
    };
    const response = await respond(ctx);
    response.headers.set(REQUEST_ID_HEADER, ctx.requestId);
    log("info", "request", {
      requestId: ctx.requestId,
      method: request.method,
      path: ctx.url.pathname,
      status: response.status,
    });
    return response;
  },
} satisfies ExportedHandler<Cloudflare.Env>;
