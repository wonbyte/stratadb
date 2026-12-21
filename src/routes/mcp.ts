/**
 * POST /mcp: a Model Context Protocol server, so that an AI agent can use
 * stratadb with the bearer token it already has.
 *
 * Transport: MCP's Streamable HTTP, answered with JSON only (no SSE
 * stream, so `GET /mcp` answers 405) and stateless (no session id: every
 * request carries its token, and nothing is kept between requests). One
 * JSON-RPC 2.0 message per request; batches were removed from the
 * protocol in 2025-06-18 and are refused.
 *
 * The tools (their schemas, and how each call becomes a data route
 * request) are in routes/mcp-tools.ts; this file is the protocol around
 * them. Besides tools: resources (routes/mcp-resources.ts; read through
 * the data routes as a tool call is, without subscriptions) and prompts
 * (routes/mcp-prompts.ts; text only).
 *
 * Security: `/mcp` is routed by `route` (src/index.ts) after the same
 * guards as every data route: rate limit, bearer token (a data token: the
 * admin token opens no /mcp, as it opens no data route) and residency.
 * A tool call is then turned into a request for an existing data route
 * (same method, path with percent-encoded key or id, query, body, and only
 * the headers that route reads), and that request is answered by
 * `handleData` (routes/data.ts) in-process, with the caller's client and
 * scope, after `refuseWritesWhenReadOnly`: never by `fetch` (no outbound
 * requests, G3), never /admin, and no new path to a Durable Object, so
 * every validation, scope check and router helper is the data route's own
 * (semguard `mcp-reaches-data-routes-only`). The rate limit counts the
 * MCP request once: one tool call per request, so one count per call.
 * Tool arguments (keys, values, ids) are never logged (G1).
 */

import { loadConfig, type RuntimeConfig } from "../core/config";
import { DomainError } from "../core/errors";
import { log } from "../core/log";
import {
  dispatch,
  jsonResponse,
  readBodyText,
  toErrorResponse,
  type RequestContext,
} from "../worker/http";
import { isObject } from "../core/validation";
import { handleData, refuseWritesWhenReadOnly } from "./data";
import { SNAPSHOT_HEADER } from "./kv";
import { MAX_COMMIT_BODY_BYTES } from "./transactions";
import { readResource, resourceList, resourceTemplates } from "./mcp-resources";
import { getPrompt, promptList } from "./mcp-prompts";
import {
  CONTENT_TYPE_HEADER,
  jsonBody,
  schemaProblem,
  str,
  wholeNumber,
  type Args,
  type InnerCall,
  type McpToolName,
  type Tool,
  type ToolOutcome,
} from "./mcp-tool-kit";
import { toolList, TOOLS_BY_NAME } from "./mcp-tools";
import { SERVER_VERSION } from "../core/version";

/** The MCP versions served, newest first: the first is offered by default. */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = [
  "2025-11-25",
  "2025-06-18",
];

/**
 * The server's version (src/core/version.ts), which package.json also
 * says (test/repo checks it).
 */
export const MCP_SERVER_VERSION = SERVER_VERSION;

/** Request header naming the negotiated protocol version. */
const PROTOCOL_VERSION_HEADER = "mcp-protocol-version";

/** Request header a browser sends: checked against DNS rebinding. */
const ORIGIN_HEADER = "origin";

/** The caller's token, handed on to the tool call's request. */
const AUTHORIZATION_HEADER = "authorization";

const RETRY_AFTER_HEADER = "retry-after";

/**
 * Largest MCP request body: a transaction commit's largest body, plus
 * room for the JSON-RPC envelope around it.
 */
const MAX_MCP_BODY_BYTES = MAX_COMMIT_BODY_BYTES + 64 * 1024;

/** JSON-RPC error codes. */
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const INSTRUCTIONS = [
  "stratadb is a transactional key-value store and double-entry ledger.",
  "Every tool acts with this connection's bearer token and only within its scope: a key, prefix or account outside it answers `forbidden`. Call `whoami` first to see what the token may touch (and in `features`, what this server serves).",
  "Writes are applied at most once per idempotency key. Each write tool returns the `idempotencyKey` it used (generated when you pass none); if a write fails with an outcome that may be unknown (`unavailable`, `overloaded`, `transfer_in_progress`, `internal`, or no answer at all), retry it with that same `idempotency_key` (for a transfer, the same `transfer_id`), never a new one. `read_only`, `rate_limited`, `key_locked`, `stale_map` and `slot_migrating` changed nothing: wait `retryAfter` seconds and retry.",
  "Avoid lost updates: read with `kv_get`, then write with `if_version`, or commit with `transaction_commit` listing every key you read; `precondition_failed` and `transaction_conflict` mean re-read and try again.",
  "Keys that are listed, followed or read in one transaction share a {hash tag}, such as `{order:42}:lines`. Ledger amounts are integers in minor units.",
  'Guard rails an operator may set on this token: a large transfer may answer `status: "pending_approval"` (held, nothing moved; follow it with `transfer_status`, an operator decides), and `budget_exceeded` means its spend or write budget is used up until `retryAfter` seconds pass. With delegation allowed, `token_mint` gives a sub-agent a narrower, short-lived token.',
  "Several agents coordinate with leases and queues. `lease_acquire` gives a fencing `token`: renew before `expiresAt`, pass `fence: {lease, token}` on every write the lease guards (a lease named with the keys' {hash tag}), and stop at once on `lease_lost`. `queue_claim` hands out items with a `claimToken`: finish, then `queue_ack`; `queue_extend` for long work; `claim_lost` means another worker has it. Delivery is at least once, so make each item's work idempotent.",
  "Every key-value and ledger write tool (not the lease, queue and token tools) takes `dry_run: true`: it runs every check the write would (scope, conditions, balances, the idempotency key's earlier use) and answers `dryRun: true` with the `outcome` it would have, writing nothing, and spending no budget. It is a check at one moment, not a reservation: the real write may still be refused.",
  "Every change is recorded with the client that made it (`by` in kv_changes and ledger entries). `kv_undo` puts keys back as they were at a kv_changes cursor, as one conditional commit that never overwrites a later write; it reaches back five minutes at most and never undoes ledger entries.",
  "Some key prefixes may need an operator's review: a write there answers `changeset_required`. Then stage the same writes with `changeset_propose` (nothing is written yet) and follow it with `changeset_status`: `applied` means written as one commit (with a `failure`, `transaction_not_prepared`, it was decided but not confirmed: read the keys whose version is null to check); `conflicted` means a key changed meanwhile (re-read, then propose again); `rejected` or `expired` means nothing was written.",
  "Values under some key prefixes must match a JSON Schema: `schema_get` (or the resource `stratadb://schema/{prefix}`) shows the schemas that apply to your keys; a value that does not match answers `schema_violation`, whose `violations` give a JSON Pointer and keyword for each problem; `schemaWarnings` in a write's answer are the same for a schema not yet enforced, worth fixing before it is.",
  'To find data by what it says rather than by key, use `search` (words, `mode: "text"`; meaning, `semantic`; or both, `hybrid`) under prefixes an operator indexed: it returns only keys this token may read, checked against the data now, and trails writes by about a second.',
  "To try changes out first, `branch_create` a branch of a prefix in your scope and pass its id as `branch` to kv_get, kv_put, kv_delete, kv_list and kv_batch_get: they then read and write the branch (your writes; the live data for every key you have not written), and nothing reaches the real keys. `branch_diff` shows what it would change; `branch_propose` turns it into a change set for an operator to approve (followed with `changeset_status`); `branch_discard` throws it away.",
  "For work of several steps that must all happen or be undone (a write, then a transfer, then another write), `saga_start` declares each step with its compensation; the server runs them in order and, if one fails for good or you `saga_cancel`, compensates the applied ones newest first. It is not atomic: others see each step as it lands. Follow it with `saga_status`: `completed`, `compensated`, or `stuck` (an operator must act).",
  "A failed tool call returns `isError` with the API's error body: branch on `error`, never on `reason`; `requestId` identifies the request in the server's logs, and `retryable` and `hint` say what to do when present.",
].join(" ");

export { schemaProblem } from "./mcp-tool-kit";
export { toolList } from "./mcp-tools";

/** Answers a tool call's request: what a data route answers to it. */
export type InnerRoute = (ctx: RequestContext) => Promise<Response>;

/**
 * The one way a tool call reaches the data: read-only mode is checked on
 * the call's own request (a write is refused, a read answered), then
 * handleData routes it, as `route` routes a client's. Errors become the
 * API's error response, as for any request.
 */
function dataRoute(config: RuntimeConfig): InnerRoute {
  return async (ctx) => {
    try {
      refuseWritesWhenReadOnly(ctx, config);
      return await handleData(ctx);
    } catch (error) {
      return toErrorResponse(error, ctx.requestId);
    }
  };
}

/**
 * The tool call's request. Only what the data route reads is set: the
 * caller's token (already checked for this request), the content type
 * and the tool's own headers; nothing else of the caller's request is
 * copied, so no header reaches the route around the tool's arguments.
 * @returns null when the path does not survive URL parsing as built (a
 *   key or id of "." or "..", which URL normalization would fold).
 */
function innerRequest(ctx: RequestContext, call: InnerCall): Request | null {
  // The query is written out here, each part percent-encoded, so that
  // the route reads every parameter from the URL as it reads a client's.
  const query = Object.entries(call.query ?? {})
    .filter(([, value]) => value !== undefined)
    .map(
      ([name, value]) =>
        `${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`,
    )
    .join("&");
  const url = new URL(
    query === "" ? call.path : `${call.path}?${query}`,
    ctx.url.origin,
  );
  if (url.pathname !== call.path) {
    return null;
  }
  const headers = new Headers(call.headers ?? {});
  const authorization = ctx.request.headers.get(AUTHORIZATION_HEADER);
  if (authorization !== null) {
    headers.set(AUTHORIZATION_HEADER, authorization);
  }
  let body: string | null = null;
  if (call.json !== undefined) {
    body = JSON.stringify(call.json);
    headers.set(CONTENT_TYPE_HEADER, "application/json");
  } else if (call.text !== undefined) {
    body = call.text;
    headers.set(CONTENT_TYPE_HEADER, "text/plain; charset=utf-8");
  }
  return new Request(url, { method: call.method, headers, body });
}

/** An error answer as a tool result: its body, whatever fields it has. */
async function errorOutcome(response: Response): Promise<ToolOutcome> {
  let body: unknown = null;
  if (
    (response.headers.get(CONTENT_TYPE_HEADER) ?? "").includes(
      "application/json",
    )
  ) {
    try {
      body = await response.json();
    } catch {
      body = null;
    }
  } else {
    await response.body?.cancel();
  }
  const retryAfter = wholeNumber(response.headers.get(RETRY_AFTER_HEADER));
  return {
    ok: false,
    value: {
      ...(isObject(body)
        ? body
        : {
            error: "internal",
            reason: `the route answered ${response.status}`,
          }),
      status: response.status,
      ...(retryAfter === null ? {} : { retryAfter }),
    },
  };
}

function toolResult(
  value: Record<string, unknown>,
  isError: boolean,
): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    ...(isError ? { isError: true } : {}),
  };
}

/** What `new Headers` refuses in a value: CR, LF, NUL, or past U+00FF. */
const UNSENDABLE_HEADER_VALUE = /[\r\n\0]|[^\u0000-\u00ff]/u;

/**
 * Answers one data route request made for the caller (a tool call's, or a
 * resource read's) in-process, with the caller's client and scope; null
 * when its path does not survive URL parsing.
 */
async function callData(
  ctx: RequestContext,
  call: InnerCall,
  inner: InnerRoute,
): Promise<Response | null> {
  if (
    Object.values(call.headers ?? {}).some((value) =>
      UNSENDABLE_HEADER_VALUE.test(value),
    )
  ) {
    // Refused here, not left to `new Headers`, whose error could quote
    // the value into the log (found by the security audit).
    return toErrorResponse(
      new DomainError(
        "invalid_request",
        "an idempotency key or id holds a character no header can carry (a line break, NUL or one past U+00FF)",
      ),
      ctx.requestId,
    );
  }
  const request = innerRequest(ctx, call);
  if (request === null) {
    return null;
  }
  return inner({
    request,
    env: ctx.env,
    url: new URL(request.url),
    requestId: ctx.requestId,
    // The outer request's trace: a tool call's own logs join the agent's
    // trace as the outer request's line does [I86].
    traceId: ctx.traceId,
    waitUntil: ctx.waitUntil,
    client: ctx.client,
    auth: ctx.auth,
    scope: ctx.scope,
    policy: ctx.policy,
    delegation: ctx.delegation,
    grantId: ctx.grantId ?? null,
    clientId: ctx.clientId ?? null,
    clientCreatedAt: ctx.clientCreatedAt ?? null,
    secretFingerprint: ctx.secretFingerprint ?? null,
  });
}

/** Runs one tool call through the data routes. */
async function callTool(
  ctx: RequestContext,
  tool: Tool,
  args: Args,
  inner: InnerRoute,
): Promise<Record<string, unknown>> {
  const problem = schemaProblem(args, tool.inputSchema, "arguments");
  if (problem !== null) {
    // An argument error is the model's to fix: a tool error, which it
    // sees, not a protocol error (MCP 2025-11-25).
    return toolResult(
      { error: "invalid_request", reason: problem, requestId: ctx.requestId },
      true,
    );
  }
  const call = tool.build(args);
  const response = await callData(ctx, call, inner);
  if (response === null) {
    return toolResult(
      {
        error: "invalid_request",
        reason: 'a key or id must not be "." or ".."',
        requestId: ctx.requestId,
      },
      true,
    );
  }
  let outcome: ToolOutcome;
  if (response.status >= 400) {
    outcome =
      tool.name === "kv_get" && response.status === 404
        ? await missingKey(response, args)
        : await errorOutcome(response);
  } else {
    outcome =
      tool.read === undefined
        ? { ok: true, value: await jsonBody(response) }
        : await tool.read(response, args);
  }
  const value =
    call.idempotencyKey === undefined
      ? outcome.value
      : { ...outcome.value, idempotencyKey: call.idempotencyKey };
  // The tool's name and how it ended; never its arguments [G1].
  const toolName: McpToolName = tool.name;
  const status: number = response.status;
  log("info", "mcp tool call", {
    requestId: ctx.requestId,
    traceId: ctx.traceId,
    toolName,
    status,
  });
  return toolResult(value, !outcome.ok);
}

/** kv_get of a key that does not exist: an answer, not an error. */
async function missingKey(
  response: Response,
  args: Args,
): Promise<ToolOutcome> {
  const error = await errorOutcome(response);
  if (error.value["error"] !== "not_found") {
    return error;
  }
  return {
    ok: true,
    value: {
      key: str(args, "key"),
      found: false,
      value: null,
      version: null,
      snapshot: wholeNumber(response.headers.get(SNAPSHOT_HEADER)),
    },
  };
}

type Id = string | number;

function rpcResult(id: Id, result: unknown): Response {
  return jsonResponse(200, { jsonrpc: "2.0", id, result });
}

function rpcError(
  id: Id | null,
  code: number,
  message: string,
  status = 200,
  data?: unknown,
): Response {
  return jsonResponse(status, {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });
}

function isId(value: unknown): value is Id {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isSafeInteger(value))
  );
}

/**
 * Answers one MCP message. `inner` answers tool calls' requests: the data
 * routes in production, a stand-in in tests.
 */
export async function answerMcp(
  ctx: RequestContext,
  inner: InnerRoute,
): Promise<Response> {
  // A browser's request from another origin is refused, against DNS
  // rebinding (MCP transport, "Security Warning"). Agents send no Origin.
  const origin = ctx.request.headers.get(ORIGIN_HEADER);
  if (origin !== null && origin !== ctx.url.origin) {
    throw new DomainError(
      "forbidden",
      "requests from a browser origin are refused",
    );
  }
  const text = await readBodyText(ctx.request, MAX_MCP_BODY_BYTES);
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return rpcError(null, PARSE_ERROR, "the body is not valid JSON", 400);
  }
  if (Array.isArray(message)) {
    return rpcError(null, INVALID_REQUEST, "batches are not supported", 400);
  }
  if (!isObject(message) || message["jsonrpc"] !== "2.0") {
    return rpcError(null, INVALID_REQUEST, "not a JSON-RPC 2.0 message", 400);
  }
  const method = message["method"];
  const id = message["id"];
  if (method === undefined && id !== undefined) {
    // A response to a request of ours: there are none, so nothing to do.
    return new Response(null, { status: 202 });
  }
  if (typeof method !== "string") {
    return rpcError(null, INVALID_REQUEST, "method must be a string", 400);
  }
  if (id === undefined) {
    // A notification (notifications/initialized, .../cancelled): nothing
    // to answer, and nothing kept, since the server is stateless.
    return new Response(null, { status: 202 });
  }
  if (!isId(id)) {
    return rpcError(
      null,
      INVALID_REQUEST,
      "id must be a string or an integer",
      400,
    );
  }
  const version = ctx.request.headers.get(PROTOCOL_VERSION_HEADER);
  if (
    method !== "initialize" &&
    version !== null &&
    !MCP_PROTOCOL_VERSIONS.includes(version)
  ) {
    return rpcError(
      id,
      INVALID_REQUEST,
      `unsupported MCP-Protocol-Version; supported: ${MCP_PROTOCOL_VERSIONS.join(", ")}`,
      400,
    );
  }
  const params = message["params"] ?? {};
  if (!isObject(params)) {
    return rpcError(id, INVALID_PARAMS, "params must be an object");
  }
  switch (method) {
    case "initialize": {
      const requested = params["protocolVersion"];
      if (typeof requested !== "string") {
        return rpcError(id, INVALID_PARAMS, "protocolVersion must be a string");
      }
      return rpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : MCP_PROTOCOL_VERSIONS[0],
        capabilities: {
          tools: { listChanged: false },
          // No subscriptions: see routes/mcp-resources.ts.
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: { name: "stratadb", version: MCP_SERVER_VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: toolList() });
    case "tools/call": {
      const name = params["name"];
      const args = params["arguments"] ?? {};
      if (typeof name !== "string") {
        return rpcError(id, INVALID_PARAMS, "name must be a string");
      }
      const tool = TOOLS_BY_NAME.get(name);
      if (tool === undefined) {
        return rpcError(id, INVALID_PARAMS, "unknown tool; see tools/list");
      }
      if (!isObject(args)) {
        return rpcError(id, INVALID_PARAMS, "arguments must be an object");
      }
      return rpcResult(id, await callTool(ctx, tool, args, inner));
    }
    case "resources/list":
      return rpcResult(id, resourceList(ctx.scope));
    case "resources/templates/list":
      return rpcResult(id, resourceTemplates());
    case "resources/read": {
      const uri = params["uri"];
      if (typeof uri !== "string" || uri.length > 2048) {
        return rpcError(id, INVALID_PARAMS, "uri must be a string");
      }
      const answer = await readResource(uri, (call) =>
        callData(ctx, call, inner),
      );
      // The read's outcome, never its URI (a key or an account id, G1).
      const status: number = answer.ok ? 200 : answer.code;
      log("info", "mcp resource read", {
        requestId: ctx.requestId,
        traceId: ctx.traceId,
        status,
      });
      return answer.ok
        ? rpcResult(id, { contents: answer.contents })
        : rpcError(id, answer.code, answer.message, 200, answer.data);
    }
    case "resources/subscribe":
    case "resources/unsubscribe":
      return rpcError(
        id,
        METHOD_NOT_FOUND,
        "subscriptions are not supported; follow changes with the kv_changes tool",
      );
    case "prompts/list":
      return rpcResult(id, promptList());
    case "prompts/get": {
      const prompt = getPrompt(params["name"], params["arguments"]);
      return prompt.ok
        ? rpcResult(id, prompt.result)
        : rpcError(id, INVALID_PARAMS, prompt.message);
    }
    default:
      return rpcError(id, METHOD_NOT_FOUND, "method not found");
  }
}

/** Handles /mcp: POST only; no SSE stream to GET. */
export function handleMcp(ctx: RequestContext): Promise<Response> | Response {
  return dispatch(ctx, {
    POST: async () => answerMcp(ctx, dataRoute(await loadConfig(ctx.env))),
  });
}
