/**
 * Tracing and metrics for the Worker.
 *
 * Tracing
 *  Every request has a request id that appears in the Worker's log line
 *  and in the log lines of every Durable Object the request reaches (it is
 *  passed along with the calls that change data). A transfer additionally
 *  carries its transfer id through the coordinator and both shards. So a
 *  request can be followed across objects by filtering the logs on
 *  `requestId`, and a transaction by `transferId`.
 *
 *  For callers that use W3C Trace Context, an incoming `traceparent`
 *  header is honoured: its trace id is logged as `traceId`, and the
 *  response carries a `traceparent` naming the Worker's own span.
 *
 * Metrics
 *  One data point per request goes to Workers Analytics Engine. Data
 *  points are aggregated by a small, fixed set of route names, never by
 *  key or account, so cardinality stays bounded.
 */

import { randomHex } from "./ids";
import { errorFields, log } from "./log";

/** Identifiers that tie one request's log lines together. */
export interface Trace {
  /** 32 hex characters, shared by everything in the same distributed trace. */
  readonly traceId: string;
  /** 16 hex characters naming the Worker's part of the trace. */
  readonly spanId: string;
}

/** Header defined by W3C Trace Context. */
export const TRACEPARENT_HEADER = "traceparent";

/** version "00", trace id, parent span id, flags. */
const TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
/** An all-zero trace id or parent id is invalid by the specification. */
const INVALID_TRACE_ID = "0".repeat(32);
const INVALID_PARENT_ID = "0".repeat(16);

/**
 * Continues the caller's trace when the request carries a valid
 * `traceparent`, and starts a new one otherwise.
 */
export function traceOf(request: Request): Trace {
  const match = TRACEPARENT_PATTERN.exec(
    request.headers.get(TRACEPARENT_HEADER) ?? "",
  );
  const incoming = match?.[1];
  const parentId = match?.[2];
  return {
    traceId:
      incoming !== undefined &&
      incoming !== INVALID_TRACE_ID &&
      parentId !== undefined &&
      parentId !== INVALID_PARENT_ID
        ? incoming
        : randomHex(16),
    spanId: randomHex(8),
  };
}

/** Formats the `traceparent` value that names the Worker's span. */
export function traceparentOf(trace: Trace): string {
  // "01": sampled. Every request is logged, so every trace is recorded.
  return `00-${trace.traceId}-${trace.spanId}-01`;
}

/**
 * The segments the /admin routes match by name (routes/admin.ts,
 * routes/backup.ts): every other segment of an /admin path is a name or
 * an id (a shard, a client, a grant, a placement) or a key prefix
 * (`/admin/schemas/<prefix>`, `/admin/push/<prefix>`,
 * `/admin/search/<prefix>`).
 */
const ADMIN_ROUTE_WORDS: ReadonlySet<string> = new Set([
  "abandon",
  "activity",
  "admin",
  "approvals",
  "approve",
  "audit",
  "backup",
  "cancel",
  "changesets",
  "clients",
  "cluster-restore",
  "config",
  "console",
  "grants",
  "migrate",
  "oauth",
  "oidc",
  "orphan-sweep",
  "placements",
  "promote",
  "push",
  "rebalance",
  "reject",
  "restore",
  "restore-keys",
  "resume",
  "retry",
  "sagas",
  "schemas",
  "search",
  "shard-map",
  "shards",
  "snapshot",
  "suspend",
]);

/**
 * An /admin path's route, for the audit log of operator actions: the
 * segments the admin routes match by name, and `*` for each other one,
 * so that no key prefix, name or id reaches the logs (THREAT-MODEL.md
 * G1): `/admin/schemas/<prefix>` is logged as `/admin/schemas/` and a
 * star, a client's suspend with a star for its name.
 */
export function adminRouteNameOf(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) =>
      segment === "" || ADMIN_ROUTE_WORDS.has(segment) ? segment : "*",
    )
    .join("/");
}

const METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "OPTIONS",
]);

/**
 * The request's method as a metric and log dimension: one of the methods
 * HTTP names, or "OTHER". A method is the caller's text, before
 * authentication; like the route, only a fixed set of names is recorded.
 */
export function methodNameOf(method: string): string {
  return METHODS.has(method) ? method : "OTHER";
}

/**
 * Maps a request path to one of a fixed set of route names, for metrics
 * and logs. Keys, account ids and shard names never appear in the result:
 * a metric dimension must not grow with the data.
 */
export function routeNameOf(pathname: string): string {
  if (pathname === "/" || pathname === "/health") {
    return pathname;
  }
  const parts = pathname.split("/");
  const [, first, second, third, fourth] = parts;
  switch (first) {
    case "kv":
      return second === undefined ? "/kv/list" : "/kv";
    case "kv-changes":
      return parts.length === 2 ? "/kv-changes" : "other";
    case "kv-undo":
      return parts.length === 2 ? "/kv-undo" : "other";
    case "whoami":
      return parts.length === 2 ? "/whoami" : "other";
    case "search":
      return parts.length === 2 ? "/search" : "other";
    case "me":
      return parts.length === 3 && second === "activity"
        ? "/me/activity"
        : "other";
    case "batch":
      return parts.length === 3 && second === "get" ? "/batch/get" : "other";
    case "transactions":
      return parts.length === 3 && (second === "read" || second === "commit")
        ? `/transactions/${second}`
        : "other";
    case "ledger":
      if (parts.length === 3 && second === "transfers") {
        return "/ledger/transfers";
      }
      if (
        parts.length === 4 &&
        second === "transfers" &&
        third !== undefined &&
        third !== ""
      ) {
        return "/ledger/transfers/status";
      }
      if (second === "accounts" && third !== undefined && third !== "") {
        if (parts.length === 4) {
          return "/ledger/accounts";
        }
        if (parts.length === 5 && fourth === "entries") {
          return "/ledger/accounts/entries";
        }
      }
      return "other";
    case "leases":
      if (second === undefined || second === "") {
        return "other";
      }
      if (parts.length === 3) {
        return "/leases";
      }
      return parts.length === 4 &&
        (third === "acquire" || third === "renew" || third === "release")
        ? `/leases/${third}`
        : "other";
    case "queues":
      return queueRouteName(parts);
    case "tokens":
      return parts.length === 2
        ? "/tokens"
        : parts.length === 3 && second !== ""
          ? "/tokens/id"
          : "other";
    case "changesets":
      return parts.length === 2
        ? "/changesets"
        : parts.length === 3 && second !== ""
          ? "/changesets/id"
          : "other";
    case "sagas":
      if (parts.length === 2) {
        return "/sagas";
      }
      if (second === undefined || second === "") {
        return "other";
      }
      return parts.length === 3
        ? "/sagas/id"
        : parts.length === 4 && third === "cancel"
          ? "/sagas/cancel"
          : "other";
    case "schemas":
      return parts.length === 2 ? "/schemas" : "other";
    case "branches":
      if (parts.length === 2) {
        return "/branches";
      }
      if (second === undefined || second === "") {
        return "other";
      }
      if (parts.length === 3) {
        return "/branches/id";
      }
      if (parts.length === 4 && third === "changeset") {
        return "/branches/changeset";
      }
      // Key-value requests on a branch: never the key or the id.
      if (third === "kv") {
        return parts.length === 4 ? "/branches/kv/list" : "/branches/kv";
      }
      return parts.length === 5 && third === "batch" && fourth === "get"
        ? "/branches/batch/get"
        : "other";
    case "admin":
      // The console's page is anonymous: counted apart from the API.
      return parts.length === 3 && second === "console"
        ? "/admin/console"
        : "/admin";
    case "mcp":
      return parts.length === 2 ? "/mcp" : "other";
    case "oauth":
      // The OAuth endpoints (routes/oauth.ts): fixed names, no values.
      return parts.length === 3 &&
        (second === "register" ||
          second === "authorize" ||
          second === "token" ||
          second === "revoke")
        ? `/oauth/${second}`
        : "other";
    case ".well-known":
      return second !== undefined && second.startsWith("oauth-")
        ? "/.well-known/oauth"
        : "other";
    default:
      return "other";
  }
}

/** The metrics name of a /queues path (see routes/queues.ts). */
function queueRouteName(parts: readonly string[]): string {
  const [, , name, part, id, action] = parts;
  if (name === undefined || name === "") {
    return "other";
  }
  if (parts.length === 3) {
    return "/queues";
  }
  if (
    parts.length === 4 &&
    (part === "items" || part === "claim" || part === "dead")
  ) {
    return `/queues/${part}`;
  }
  if (id === undefined || id === "") {
    return "other";
  }
  if (parts.length === 5 && part === "dead") {
    return "/queues/dead/item";
  }
  if (
    parts.length === 6 &&
    ((part === "items" &&
      (action === "ack" || action === "release" || action === "extend")) ||
      (part === "dead" && action === "requeue"))
  ) {
    return `/queues/${part}/${action}`;
  }
  return "other";
}

/** What is recorded about one finished request. */
export interface RequestMetric {
  readonly route: string;
  readonly method: string;
  readonly status: number;
  readonly durationMs: number;
  /** The `x-stratadb-cache` value of a key-value read, or "". */
  readonly cache: string;
  /** What the client says it is (`x-stratadb-caller`), or "". */
  readonly caller: string;
  /** The Cloudflare data centre that ran the request, or "". */
  readonly colo: string;
  /** Who the request authenticated as (see RequestContext.client). */
  readonly client: string;
  /**
   * The kind of credential it authenticated with (`CredentialKind`,
   * worker/clients.ts: "client-token", "delegated-token", "oauth", ...),
   * or "" when unauthenticated.
   */
  readonly credential: string;
  /** The error code it was answered with (`ErrorCode`), or "". */
  readonly errorCode: string;
}

/**
 * Writes one data point to the `stratadb_requests` dataset.
 *
 *   index1   route
 *   blob1    route          blob2  method      blob3  status
 *   blob4    status class ("2xx", "4xx", ...)   blob5  cache status
 *   blob6    caller (x-stratadb-caller), or ""  blob7  data centre
 *   blob8    client the token belongs to ("default", a client name,
 *            "admin"), or "" when unauthenticated
 *   blob9    kind of credential ("api-token", "client-token",
 *            "delegated-token", "oidc", "oauth", "admin-token"), or ""
 *            when unauthenticated
 *   blob10   error code of an error answer ("budget_exceeded",
 *            "client_suspended", ...), or "" (a success, or an answer
 *            that names no code: a JSON-RPC error of /mcp, whose tool
 *            errors are answered 200)
 *   double1  duration in milliseconds
 *
 * Fields are only ever added at the end: queries name them by position,
 * and a data point written before a field existed reads it as "". So a
 * rollback to code that writes fewer is safe too.
 *
 * A client name is an operator-chosen label (worker/clients.ts), already
 * in the request log; the credential kind and error code are fixed
 * strings. No key, path, token or id is ever a field (THREAT-MODEL.md,
 * G1).
 *
 * Never throws: losing a metric must not fail the request it describes.
 */
export function recordRequest(
  env: Cloudflare.Env,
  metric: RequestMetric,
): void {
  try {
    env.METRICS.writeDataPoint({
      indexes: [metric.route],
      blobs: [
        metric.route,
        metric.method,
        String(metric.status),
        `${Math.floor(metric.status / 100)}xx`,
        metric.cache,
        metric.caller,
        metric.colo,
        metric.client,
        metric.credential,
        metric.errorCode,
      ],
      doubles: [metric.durationMs],
    });
  } catch (error) {
    log("warn", "metric not recorded", errorFields(error));
  }
}

/**
 * Writes one data point for a finished cross-shard transfer.
 *
 *   index1   "transfer"
 *   blob1    "transfer"     blob2  outcome ("committed" or "aborted")
 *   blob3    failure code, or ""
 *   double1  recovery attempts the transfer needed (0 when it ran straight
 *            through)
 */
export function recordTransfer(
  env: Cloudflare.Env,
  outcome: "committed" | "aborted",
  failureCode: string,
  recoveryAttempts: number,
): void {
  try {
    env.METRICS.writeDataPoint({
      indexes: ["transfer"],
      blobs: ["transfer", outcome, failureCode],
      doubles: [recoveryAttempts],
    });
  } catch (error) {
    log("warn", "metric not recorded", errorFields(error));
  }
}

/**
 * Writes one data point for the export to a pipeline stream (export.ts).
 *
 *   index1   "export"
 *   blob1    "export"       blob2  outcome: "sent" (a batch the stream
 *            took), "failed" (a send that failed; retried later) or
 *            "skipped" (records given up past the backlog limit)
 *   double1  records sent or skipped (0 for "failed")
 *
 * Never throws: losing a metric must not stop the export.
 */
export function recordExport(
  metrics: AnalyticsEngineDataset,
  outcome: "sent" | "failed" | "skipped",
  records: number,
): void {
  try {
    metrics.writeDataPoint({
      indexes: ["export"],
      blobs: ["export", outcome],
      doubles: [records],
    });
  } catch (error) {
    log("warn", "metric not recorded", errorFields(error));
  }
}

/**
 * Writes one data point for a feed (src/shard/feed-rpcs.ts): the search
 * index's vectors or the change push.
 *
 *   index1   "search" or "push"
 *   blob1    the same       blob2  outcome: "sent" (vectors made or
 *            messages sent), "failed" (a round that failed; retried
 *            later) or "skipped" (push records given up past the backlog
 *            limit, sent as a gap)
 *   double1  how many keys, messages or records
 *
 * Never throws: losing a metric must not stop a feed.
 */
export function recordFeed(
  metrics: AnalyticsEngineDataset,
  feed: "search" | "push",
  outcome: "sent" | "failed" | "skipped",
  count: number,
): void {
  try {
    metrics.writeDataPoint({
      indexes: [feed],
      blobs: [feed, outcome],
      doubles: [count],
    });
  } catch (error) {
    log("warn", "metric not recorded", errorFields(error));
  }
}
