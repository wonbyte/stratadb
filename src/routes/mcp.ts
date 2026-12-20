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
 * Besides tools: resources (routes/mcp-resources.ts; read through the
 * data routes as a tool call is, without subscriptions) and prompts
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

import {
  DEFAULT_CHANGESET_TTL_SECONDS,
  DEFAULT_SAGA_TTL_SECONDS,
  MAX_CHANGESET_TTL_SECONDS,
  MAX_SAGA_STEPS,
  MAX_SAGA_TTL_SECONDS,
  MIN_CHANGESET_TTL_SECONDS,
  MIN_SAGA_TTL_SECONDS,
} from "../core/limits";
import {
  DEFAULT_BRANCH_TTL_SECONDS,
  MAX_BRANCH_KEYS,
  MAX_BRANCH_TTL_SECONDS,
  MIN_BRANCH_TTL_SECONDS,
} from "../kv/branches";
import {
  DEFAULT_CHILD_TTL_SECONDS,
  MAX_CHILD_TTL_SECONDS,
  MIN_CHILD_TTL_SECONDS,
} from "../worker/delegation";
import { MAX_QUERY_CHARS, MAX_SEARCH_LIMIT, SEARCH_PATH } from "./search";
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
import {
  isObject,
  MAX_BATCH_KEYS,
  MAX_ID_BYTES,
  MAX_KEY_BYTES,
} from "../core/validation";
import {
  MAX_CHANGES_LIMIT,
  MAX_READ_KEYS,
  MAX_SCAN_LIMIT,
  MAX_TXN_READS,
  MAX_TXN_WRITES,
} from "../kv/kv";
import { MAX_ENTRY_PAGE_SIZE } from "../ledger/ledger";
import { handleData, refuseWritesWhenReadOnly } from "./data";
import {
  CACHE_STATUS_HEADER,
  EXPIRES_AT_HEADER,
  MAX_TTL_SECONDS,
  SNAPSHOT_HEADER,
  TTL_HEADER,
} from "./kv";
import { REPLAYED_HEADER } from "./ledger";
import { IDEMPOTENCY_KEY_HEADER } from "../worker/scope";
import { MAX_COMMIT_BODY_BYTES } from "./transactions";
import { readResource, resourceList, resourceTemplates } from "./mcp-resources";
import { getPrompt, promptList } from "./mcp-prompts";
import { FENCE_HEADER } from "./leases";
import { BRANCHED_HEADER } from "./branches";
import { MAX_LEASE_TTL_MS, MIN_LEASE_TTL_MS } from "../kv/leases";
import {
  MAX_ATTEMPTS_LIMIT,
  MAX_CLAIM_ITEMS,
  MAX_DEAD_PAGE,
  MAX_QUEUE_DELAY_MS,
  MAX_VISIBILITY_MS,
  MIN_VISIBILITY_MS,
} from "../kv/queues";
import { DRY_RUN_HEADER } from "../worker/dry-run";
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

const CONTENT_TYPE_HEADER = "content-type";
const CONTENT_LENGTH_HEADER = "content-length";
const RETRY_AFTER_HEADER = "retry-after";
const ETAG_HEADER = "etag";

/**
 * Largest MCP request body: a transaction commit's largest body, plus
 * room for the JSON-RPC envelope around it.
 */
const MAX_MCP_BODY_BYTES = MAX_COMMIT_BODY_BYTES + 64 * 1024;

/** Largest value kv_get puts in a tool result; a larger one is described. */
const MAX_TOOL_VALUE_BYTES = 1024 * 1024;

/** The longest wait the change feed allows, in seconds (data-rpcs.ts). */
const MAX_CHANGES_WAIT_SECONDS = 25;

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

/** A JSON Schema, the subset tool arguments are described and checked with. */
interface Schema {
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: Schema;
  readonly enum?: readonly unknown[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
}

type Args = Readonly<Record<string, unknown>>;

/** The request a tool call becomes. */
interface InnerCall {
  readonly method: "GET" | "PUT" | "DELETE" | "POST";
  /** Percent-encoded already. */
  readonly path: string;
  readonly query?: Readonly<
    Record<string, string | number | boolean | undefined>
  >;
  readonly json?: unknown;
  readonly text?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** The idempotency key sent, reported back whatever the outcome. */
  readonly idempotencyKey?: string;
}

/** What a tool's answer is. */
interface ToolOutcome {
  readonly ok: boolean;
  readonly value: Record<string, unknown>;
}

interface Annotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: false;
}

/** The tools' names: fixed, so that a log line may carry one. */
type McpToolName =
  | "kv_get"
  | "kv_put"
  | "kv_delete"
  | "kv_list"
  | "kv_batch_get"
  | "kv_changes"
  | "transaction_read"
  | "transaction_commit"
  | "ledger_create_account"
  | "ledger_get_account"
  | "ledger_list_entries"
  | "ledger_transfer"
  | "transfer_status"
  | "token_mint"
  | "token_list"
  | "token_revoke"
  | "lease_acquire"
  | "lease_renew"
  | "lease_release"
  | "lease_get"
  | "queue_enqueue"
  | "queue_claim"
  | "queue_ack"
  | "queue_release"
  | "queue_extend"
  | "queue_stats"
  | "queue_dead"
  | "kv_undo"
  | "my_activity"
  | "changeset_propose"
  | "changeset_status"
  | "branch_create"
  | "branch_diff"
  | "branch_propose"
  | "branch_discard"
  | "saga_start"
  | "saga_status"
  | "saga_list"
  | "saga_cancel"
  | "schema_get"
  | "search"
  | "whoami";

interface Tool {
  readonly name: McpToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Schema;
  readonly outputSchema?: Schema;
  readonly annotations: Annotations;
  readonly build: (args: Args) => InnerCall;
  /** Reads a success (2xx/3xx) answer; the default parses its JSON. */
  readonly read?: (response: Response, args: Args) => Promise<ToolOutcome>;
}

const READ: Annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function write(destructive: boolean, idempotent: boolean): Annotations {
  return {
    readOnlyHint: false,
    destructiveHint: destructive,
    idempotentHint: idempotent,
    openWorldHint: false,
  };
}

const KEY: Schema = {
  type: "string",
  minLength: 1,
  maxLength: MAX_KEY_BYTES,
  description: `A key: at most ${MAX_KEY_BYTES} bytes of UTF-8, may contain slashes; put a {hash tag} in keys that are read or listed together.`,
};
const PREFIX: Schema = {
  type: "string",
  minLength: 1,
  maxLength: MAX_KEY_BYTES,
  description:
    "A key prefix containing a whole {hash tag}, such as `{user:42}:`, so that every key under it lives in one slot.",
};
const ID: Schema = {
  type: "string",
  minLength: 1,
  maxLength: MAX_ID_BYTES,
  description: `At most ${MAX_ID_BYTES} characters of A-Z a-z 0-9 _ . : @ -`,
};
const SNAPSHOT: Schema = {
  type: "integer",
  minimum: 0,
  description:
    "A snapshot number an earlier answer gave: read as of then (kept for five minutes).",
};
const IDEMPOTENCY_KEY: Schema = {
  ...ID,
  description:
    "Makes the write safe to retry: the same key replays the first result instead of writing again (kept 24 hours). Must not start with `auto:` or `@`. Leave it out and one is generated and returned as `idempotencyKey`: pass that back when retrying after an unknown outcome.",
};
const DRY_RUN: Schema = {
  type: "boolean",
  description:
    "true checks the write and answers what it would do (`dryRun: true`, `outcome`) without writing anything; a check at this moment, not a reservation.",
};
const VERSION: Schema = {
  type: "integer",
  minimum: 0,
  description:
    "Write only if the key is still at this version (from kv_get); otherwise the answer is precondition_failed and nothing changes. On a branch, the branch's own version of the key (kv_get answered `branched: true`).",
};
const BASE_VERSION: Schema = {
  type: "integer",
  minimum: 0,
  description:
    "With `branch` only: write only if the live key is at this version now (from kv_get without `branch`), and rebase the branch's write on it, so that branch_propose requires this version instead of the one the branch first saw.",
};

function object(
  properties: Readonly<Record<string, Schema>>,
  required: readonly string[] = [],
): Schema {
  return { type: "object", properties, required, additionalProperties: false };
}

/** An output schema: what a success holds, for clients that show it. */
function output(properties: Readonly<Record<string, Schema>>): Schema {
  return { type: "object", properties };
}

/** A required string argument (checked against the schema already). */
function str(args: Args, name: string): string {
  const value = args[name];
  return typeof value === "string" ? value : "";
}

/** An optional query value: a string, number or boolean argument. */
function opt(args: Args, name: string): string | number | boolean | undefined {
  const value = args[name];
  return typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? value
    : undefined;
}

function encode(part: string): string {
  return encodeURIComponent(part);
}

/** The key a write is sent with: the agent's, or a new one. */
function idempotencyKeyOf(args: Args): string {
  const supplied = args["idempotency_key"];
  return typeof supplied === "string" ? supplied : `mcp-${crypto.randomUUID()}`;
}

const FENCE: Schema = {
  type: "object",
  properties: {
    lease: {
      type: "string",
      minLength: 1,
      maxLength: MAX_KEY_BYTES,
      description:
        "The lease's name; it shares the written keys' {hash tag}, such as `{job:42}` for keys `{job:42}:...`.",
    },
    token: {
      type: "integer",
      minimum: 1,
      description: "The fencing token lease_acquire returned.",
    },
  },
  required: ["lease", "token"],
  additionalProperties: false,
  description:
    "Apply this write only while the lease is held with this token, checked atomically with the write; otherwise `lease_lost` and nothing is written. Pass it on every write a lease guards, so a holder that stalled past its expiry cannot overwrite its successor's work.",
};
const LEASE_NAME: Schema = {
  ...KEY,
  description:
    "The lease's name: a key, checked against the token's key prefixes. Give it the {hash tag} of the keys it guards, so fenced writes to them are atomic.",
};
const QUEUE_NAME: Schema = {
  ...KEY,
  description:
    "The queue's name: a key, checked against the token's key prefixes. A queue lives on one shard; split heavy work over several names.",
};
const LEASE_TOKEN: Schema = {
  type: "integer",
  minimum: 1,
  description: "The fencing token lease_acquire returned.",
};
const LEASE_TTL: Schema = {
  type: "integer",
  minimum: MIN_LEASE_TTL_MS,
  maximum: MAX_LEASE_TTL_MS,
  description:
    "How long the lease lasts, in milliseconds, unless renewed. Renew well before it ends (at about a third of it).",
};
const ITEM_ID: Schema = {
  type: "integer",
  minimum: 1,
  description: "The item's id, from queue_enqueue or queue_claim.",
};
const CLAIM_TOKEN: Schema = {
  type: "integer",
  minimum: 1,
  description: "The claimToken queue_claim returned with the item.",
};
const VISIBILITY: Schema = {
  type: "integer",
  minimum: MIN_VISIBILITY_MS,
  maximum: MAX_VISIBILITY_MS,
  description:
    "Milliseconds the claimed items stay invisible to other workers; after that they are delivered again.",
};
const DELAY: Schema = {
  type: "integer",
  minimum: 0,
  maximum: MAX_QUEUE_DELAY_MS,
  description: "Milliseconds before the item becomes visible.",
};

/** The fence header of a write tool's `fence` argument, if any. */
function fenceHeaders(args: Args): Record<string, string> {
  const fence = args["fence"];
  if (!isObject(fence)) {
    return {};
  }
  return {
    [FENCE_HEADER]: `${encode(String(fence["lease"]))}=${String(fence["token"])}`,
  };
}

/** The path of a lease or queue, its name percent-encoded. */
function leasePath(args: Args, action?: string): string {
  const base = `/leases/${encode(str(args, "name"))}`;
  return action === undefined ? base : `${base}/${action}`;
}
function queuePath(args: Args, ...rest: readonly string[]): string {
  return [`/queues/${encode(str(args, "queue"))}`, ...rest].join("/");
}

/** A keyed write's headers: the agent's idempotency key, or a new one. */
function keyedCall(
  args: Args,
  call: Omit<InnerCall, "headers" | "idempotencyKey">,
): InnerCall {
  const idempotencyKey = idempotencyKeyOf(args);
  return {
    ...call,
    headers: { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey },
    idempotencyKey,
  };
}

const BRANCH: Schema = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  description:
    "A branch id from branch_create: read or write that branch instead of the live keys (keys under its prefix only; no snapshot, dry run or fence).",
};
const BRANCH_ID: Schema = {
  ...BRANCH,
  description: "The branch's id, from branch_create.",
};
const BRANCH_PREFIX: Schema = {
  ...PREFIX,
  description: "The branch's prefix, as branch_create was given it.",
};

/**
 * A key-value path, through the call's branch when it names one: under
 * /branches/<id>/, which a release without branches does not serve.
 */
function onBranch(args: Args, path: string): string {
  const branch = args["branch"];
  return typeof branch === "string"
    ? `/branches/${encode(branch)}${path}`
    : path;
}

/** Whether the read's value is the branch's own, on a branch. */
function branchedOf(response: Response, args: Args): Record<string, boolean> {
  return args["branch"] === undefined
    ? {}
    : { branched: response.headers.get(BRANCHED_HEADER) === "true" };
}

/** The dry-run header, when the call asks for one. */
function dryRunHeaders(args: Args): Record<string, string> {
  return args["dry_run"] === true ? { [DRY_RUN_HEADER]: "true" } : {};
}

/** A write condition as the key-value routes take it. */
function conditionHeaders(args: Args): Record<string, string> {
  const headers: Record<string, string> = {};
  if (args["if_version"] !== undefined) {
    // On a branch, the branch's own version of the key (kv_get answers it
    // with `branched: true`); its ETag reads "b<n>".
    headers["if-match"] =
      args["branch"] === undefined
        ? `"${String(args["if_version"])}"`
        : `"b${String(args["if_version"])}"`;
  }
  if (args["if_base_version"] !== undefined) {
    headers["if-match"] = `"${String(args["if_base_version"])}"`;
  }
  if (args["if_absent"] === true) {
    headers["if-none-match"] = "*";
  }
  return headers;
}

/** A header's whole number, as a number; null when absent or other. */
function wholeNumber(raw: string | null): number | null {
  return raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
}

function etagVersion(response: Response): number | null {
  const raw = response.headers.get(ETAG_HEADER);
  // A branch's own version reads "b<n>" (routes/branches.ts).
  const match = raw === null ? undefined : /^"b?(\d{1,15})"$/.exec(raw)?.[1];
  return match === undefined ? null : Number(match);
}

function replayed(response: Response): boolean {
  return response.headers.get(REPLAYED_HEADER) === "true";
}

/** A success's JSON body, which every data route but GET /kv/<key> sends. */
async function jsonBody(response: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await response.json();
  return isObject(parsed) ? parsed : { result: parsed };
}

/** Bytes as base64, a slice at a time. */
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.byteLength; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

/** kv_get: the value and its metadata from GET /kv/<key>. */
async function readValue(response: Response, args: Args): Promise<ToolOutcome> {
  const key = str(args, "key");
  const version = etagVersion(response);
  const meta = {
    key,
    found: true,
    version,
    snapshot: wholeNumber(response.headers.get(SNAPSHOT_HEADER)),
    expiresAt: wholeNumber(response.headers.get(EXPIRES_AT_HEADER)),
    cache: response.headers.get(CACHE_STATUS_HEADER),
    ...branchedOf(response, args),
  };
  const size = wholeNumber(response.headers.get(CONTENT_LENGTH_HEADER));
  if (size !== null && size > MAX_TOOL_VALUE_BYTES) {
    await response.body?.cancel();
    return {
      ok: true,
      value: {
        ...meta,
        value: null,
        size,
        omitted: `the value is ${size} bytes; MCP results carry values of up to ${MAX_TOOL_VALUE_BYTES} bytes, read it with GET /kv/<key>`,
      },
    };
  }
  const text = (
    response.headers.get(CONTENT_TYPE_HEADER) ?? "text/plain"
  ).startsWith("text/plain");
  if (text) {
    return { ok: true, value: { ...meta, value: await response.text() } };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    ok: true,
    value: {
      ...meta,
      value: base64(bytes),
      encoding: "base64",
      size: bytes.byteLength,
    },
  };
}

const TOOLS: readonly Tool[] = [
  {
    name: "kv_get",
    title: "Read a key",
    description:
      "Reads one key's latest value (or its value at `snapshot`). Answers `found: false` when the key does not exist. Returns the `version` to pass as `if_version` to kv_put or kv_delete, and the slot `snapshot` it was read at. Values over 1 MiB are described, not returned; binary values come base64-encoded.",
    inputSchema: object({ key: KEY, snapshot: SNAPSHOT, branch: BRANCH }, [
      "key",
    ]),
    outputSchema: output({
      key: { type: "string" },
      found: { type: "boolean" },
      value: { type: ["string", "null"] },
      version: { type: ["integer", "null"] },
      snapshot: { type: ["integer", "null"] },
      expiresAt: { type: ["integer", "null"] },
      branched: { type: "boolean" },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: onBranch(args, `/kv/${encode(str(args, "key"))}`),
      query: { snapshot: opt(args, "snapshot") },
    }),
    read: readValue,
  },
  {
    name: "kv_put",
    title: "Write a key",
    description:
      "Writes a text value to a key, replacing what is there. `if_version` writes only if the key is still at that version, `if_absent` only if it does not exist (else `precondition_failed`, nothing written); `ttl` makes it expire after that many seconds. Returns `outcome` (created or updated), the new `version`, and the `idempotencyKey` used: retry an unknown outcome with it.",
    inputSchema: object(
      {
        key: KEY,
        value: {
          type: "string",
          description: "The value, stored byte for byte as UTF-8 text.",
        },
        ttl: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TTL_SECONDS,
          description: "Seconds until the key expires; leave out to keep it.",
        },
        if_version: VERSION,
        if_base_version: BASE_VERSION,
        if_absent: {
          type: "boolean",
          description: "Create the key only if it does not exist.",
        },
        fence: FENCE,
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
        branch: BRANCH,
      },
      ["key", "value"],
    ),
    outputSchema: output({
      key: { type: "string" },
      outcome: {
        type: "string",
        enum: ["created", "updated", "would_replay"],
      },
      dryRun: { type: "boolean" },
      version: { type: "integer" },
      replayed: { type: "boolean" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(true, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "PUT",
        path: onBranch(args, `/kv/${encode(str(args, "key"))}`),
        text: str(args, "value"),
        headers: {
          ...conditionHeaders(args),
          ...fenceHeaders(args),
          ...(args["ttl"] === undefined
            ? {}
            : { [TTL_HEADER]: String(args["ttl"]) }),
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "kv_delete",
    title: "Delete a key",
    description:
      "Deletes a key. Succeeds whether or not it existed. `if_version` deletes only if the key is still at that version. Returns the `idempotencyKey` used: retry an unknown outcome with it. With `dry_run`, answers `outcome` (deleted, absent or would_replay) and deletes nothing.",
    inputSchema: object(
      {
        key: KEY,
        if_version: VERSION,
        if_base_version: BASE_VERSION,
        fence: FENCE,
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
        branch: BRANCH,
      },
      ["key"],
    ),
    outputSchema: output({
      key: { type: "string" },
      deleted: { type: "boolean" },
      dryRun: { type: "boolean" },
      outcome: { type: "string", enum: ["deleted", "absent", "would_replay"] },
      snapshot: { type: ["integer", "null"] },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(true, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "DELETE",
        path: onBranch(args, `/kv/${encode(str(args, "key"))}`),
        headers: {
          ...conditionHeaders(args),
          ...fenceHeaders(args),
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response, args) => {
      if (args["dry_run"] === true || args["branch"] !== undefined) {
        return { ok: true, value: await jsonBody(response) };
      }
      await response.body?.cancel();
      return {
        ok: true,
        value: {
          key: str(args, "key"),
          deleted: true,
          snapshot: wholeNumber(response.headers.get(SNAPSHOT_HEADER)),
        },
      };
    },
  },
  {
    name: "kv_list",
    title: "List keys under a prefix",
    description:
      "Lists the live keys that start with `prefix` (which must contain a whole {hash tag}), in key order, with values unless `values` is false. A page holds at most `limit` items; while `next` is not null, call again with `after: next` and the same `snapshot` to get the following page (a page may be empty and still have a next).",
    inputSchema: object(
      {
        prefix: PREFIX,
        after: {
          type: "string",
          description: "The `next` of the previous page.",
        },
        limit: { type: "integer", minimum: 1, maximum: MAX_SCAN_LIMIT },
        snapshot: SNAPSHOT,
        values: {
          type: "boolean",
          description: "false lists keys and versions only.",
        },
        branch: BRANCH,
      },
      ["prefix"],
    ),
    outputSchema: output({
      slot: { type: "integer" },
      snapshot: { type: "integer" },
      items: { type: "array" },
      next: { type: ["string", "null"] },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: onBranch(args, "/kv"),
      query: {
        prefix: str(args, "prefix"),
        after: opt(args, "after"),
        limit: opt(args, "limit"),
        snapshot: opt(args, "snapshot"),
        values: opt(args, "values"),
      },
    }),
  },
  {
    name: "kv_batch_get",
    title: "Read several keys",
    description: `Reads up to ${MAX_BATCH_KEYS} keys from any slots in one call. Items come in request order; a missing key has value and version null. Keys of one slot are read at one snapshot, but the batch is not one snapshot across slots (use transaction_read for that).`,
    inputSchema: object(
      {
        keys: {
          type: "array",
          items: KEY,
          minItems: 1,
          maxItems: MAX_BATCH_KEYS,
        },
        branch: BRANCH,
      },
      ["keys"],
    ),
    outputSchema: output({
      items: { type: "array" },
      snapshots: { type: "object" },
    }),
    annotations: READ,
    build: (args) => ({
      method: "POST",
      path: onBranch(args, "/batch/get"),
      json: { keys: args["keys"] },
    }),
  },
  {
    name: "kv_changes",
    title: "Follow changes under a prefix",
    description: `The change feed of a prefix (with a whole {hash tag}): puts and deletes in commit order. Without \`cursor\` it returns the cursor of now and no changes: take it, read the current data, then call again with it. Pass back the returned \`cursor\` each time; \`more: true\` means call again at once. \`wait\` (0 to ${MAX_CHANGES_WAIT_SECONDS} seconds) waits for a change when there is none. \`cursor_expired\` means read the data again and start from a new cursor.`,
    inputSchema: object(
      {
        prefix: PREFIX,
        cursor: {
          type: "string",
          description: "The cursor the previous call returned.",
        },
        limit: { type: "integer", minimum: 1, maximum: MAX_CHANGES_LIMIT },
        wait: {
          type: "integer",
          minimum: 0,
          maximum: MAX_CHANGES_WAIT_SECONDS,
        },
        by: {
          type: "string",
          minLength: 1,
          maxLength: MAX_ID_BYTES,
          description:
            "Only the changes this client made (a client name, as whoami shows it); the cursor still moves past the others.",
        },
      },
      ["prefix"],
    ),
    outputSchema: output({
      slot: { type: "integer" },
      cursor: { type: "string" },
      changes: { type: "array" },
      more: { type: "boolean" },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: "/kv-changes",
      query: {
        prefix: str(args, "prefix"),
        cursor: opt(args, "cursor"),
        limit: opt(args, "limit"),
        wait: opt(args, "wait"),
        by: opt(args, "by"),
      },
    }),
  },
  {
    name: "transaction_read",
    title: "Read keys at one snapshot",
    description: `Reads up to ${MAX_READ_KEYS} keys, which must share a slot (one {hash tag}), at one consistent snapshot. Returns each key's value and version: list them as \`reads\` in transaction_commit.`,
    inputSchema: object(
      {
        keys: {
          type: "array",
          items: KEY,
          minItems: 1,
          maxItems: MAX_READ_KEYS,
        },
        snapshot: SNAPSHOT,
      },
      ["keys"],
    ),
    outputSchema: output({
      snapshot: { type: "integer" },
      items: { type: "array" },
    }),
    annotations: READ,
    build: (args) => ({
      method: "POST",
      path: "/transactions/read",
      json: { keys: args["keys"], snapshot: args["snapshot"] },
    }),
  },
  {
    name: "transaction_commit",
    title: "Commit writes atomically",
    description: `Applies every write (\`{key, value}\`, optionally with \`ttl\` seconds, or \`{key, delete: true}\`) atomically, only if every key in \`reads\` is still at the listed version (null: still absent); otherwise \`transaction_conflict\` and nothing is written. List every key the decision was based on, not only those written. At most ${MAX_TXN_READS} reads and ${MAX_TXN_WRITES} writes; values are text up to 64 KiB. Writes may span slots. Returns the new versions and the \`idempotencyKey\` used: retry an unknown outcome with it.`,
    inputSchema: object(
      {
        reads: {
          type: "array",
          maxItems: MAX_TXN_READS,
          items: object(
            {
              key: KEY,
              version: {
                type: ["integer", "null"],
                minimum: 0,
                description:
                  "The version read; null for a key that was absent.",
              },
            },
            ["key", "version"],
          ),
        },
        writes: {
          type: "array",
          maxItems: MAX_TXN_WRITES,
          items: object(
            {
              key: KEY,
              value: { type: "string" },
              ttl: { type: "integer", minimum: 1, maximum: MAX_TTL_SECONDS },
              delete: { type: "boolean" },
            },
            ["key"],
          ),
        },
        fence: {
          ...FENCE,
          description: `${FENCE.description ?? ""} A fenced commit's keys all share the lease's slot.`,
        },
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
      },
      ["writes"],
    ),
    outputSchema: output({
      dryRun: { type: "boolean" },
      outcome: { type: "string", enum: ["committed", "would_replay"] },
      snapshots: { type: "object" },
      versions: { type: "object" },
      replayed: { type: "boolean" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(true, false),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "POST",
        path: "/transactions/commit",
        json: { reads: args["reads"] ?? [], writes: args["writes"] },
        headers: {
          ...fenceHeaders(args),
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "ledger_create_account",
    title: "Open a ledger account",
    description:
      'Opens a ledger account, or answers the existing one (`created: false`). A "user" account (the default) can never go negative; a "system" account can, so money enters the ledger by a transfer out of one (needs ledger access system).',
    inputSchema: object(
      {
        account_id: ID,
        kind: { type: "string", enum: ["user", "system"] },
        dry_run: DRY_RUN,
      },
      ["account_id"],
    ),
    outputSchema: output({
      dryRun: { type: "boolean" },
      outcome: { type: "string", enum: ["created", "existed"] },
      account: { type: "object" },
      accountId: { type: "string" },
      kind: { type: "string" },
      balance: { type: "integer" },
      created: { type: "boolean" },
    }),
    annotations: write(false, true),
    build: (args) => ({
      method: "PUT",
      path: `/ledger/accounts/${encode(str(args, "account_id"))}`,
      json: args["kind"] === undefined ? {} : { kind: args["kind"] },
      headers: dryRunHeaders(args),
    }),
    read: async (response, args) => {
      const body = await jsonBody(response);
      return {
        ok: true,
        value:
          args["dry_run"] === true
            ? body
            : { ...body, created: response.status === 201 },
      };
    },
  },
  {
    name: "ledger_get_account",
    title: "Read a ledger account",
    description:
      "Reads an account: its kind and balance (integer minor units, such as cents). Never cached.",
    inputSchema: object({ account_id: ID }, ["account_id"]),
    outputSchema: output({
      accountId: { type: "string" },
      kind: { type: "string" },
      balance: { type: "integer" },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/ledger/accounts/${encode(str(args, "account_id"))}`,
    }),
  },
  {
    name: "ledger_list_entries",
    title: "List a ledger account's entries",
    description: `Pages through an account's history, oldest first: at most \`limit\` entries (up to ${MAX_ENTRY_PAGE_SIZE}) after the entry sequence \`after\`.`,
    inputSchema: object(
      {
        account_id: ID,
        after: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: MAX_ENTRY_PAGE_SIZE },
      },
      ["account_id"],
    ),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/ledger/accounts/${encode(str(args, "account_id"))}/entries`,
      query: {
        after: opt(args, "after"),
        limit: opt(args, "limit"),
      },
    }),
  },
  {
    name: "ledger_transfer",
    title: "Transfer money",
    description:
      "Moves `amount` (a positive integer in minor units) from one account to another, at most once per `transfer_id`: choose a new, unique id for each transfer and keep it. Repeating the same call replays the stored transfer (`replayed: true`) and moves no money; the same id with other parameters is `idempotency_conflict`. On an unknown outcome (`unavailable`, `transfer_in_progress`), retry with the same transfer_id. `insufficient_funds` means nothing moved. A transfer the token's policy holds for an operator answers `status: \"pending_approval\"` with an `approvalId` and `expiresAt`: its money is held and nothing has moved; follow it with transfer_status, never by sending it under a new id. `approval_refused` means an operator rejected it or it expired; `budget_exceeded` means the token's budget is used up until `retryAfter` seconds pass.",
    inputSchema: object(
      {
        transfer_id: {
          ...ID,
          description:
            "The transfer's id, unique for the whole deployment; with account prefixes in the token's scope it must start with one of them.",
        },
        from_account: ID,
        to_account: ID,
        amount: { type: "integer", minimum: 1 },
        dry_run: {
          ...DRY_RUN,
          description:
            "true checks the transfer (scope, accounts, funds, the transfer id's earlier use) on each account's shard and moves nothing; a check at this moment, not a reservation of the funds. A transfer the token's policy would hold for approval answers `outcome: \"would_pend_approval\"`; a dry run spends no budget.",
        },
      },
      ["transfer_id", "from_account", "to_account", "amount"],
    ),
    annotations: write(true, true),
    build: (args) => ({
      method: "POST",
      path: "/ledger/transfers",
      json: {
        fromAccount: args["from_account"],
        toAccount: args["to_account"],
        amount: args["amount"],
      },
      headers: {
        ...dryRunHeaders(args),
        [IDEMPOTENCY_KEY_HEADER]: str(args, "transfer_id"),
      },
      idempotencyKey: str(args, "transfer_id"),
    }),
    read: async (response) => {
      const body = await jsonBody(response);
      // A held transfer (202) and a dry run answer their own `status` or
      // `outcome`; a transfer that ran answers the transfer.
      return {
        ok: true,
        value:
          response.status === 202 || body["dryRun"] === true
            ? body
            : { ...body, status: "committed", replayed: replayed(response) },
      };
    },
  },
  {
    name: "transfer_status",
    title: "Follow a transfer",
    description:
      "Where a transfer run by a coordinator stands, above all one waiting for approval: `pending_approval`, `approved`, `committed`, `rejected`, `expired` (nothing moved), or a step of the commit. Known while it waits and for a day after; `not_found` for one run on a single shard: send it again with the same transfer_id to learn its outcome.",
    inputSchema: object({ transfer_id: ID }, ["transfer_id"]),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/ledger/transfers/${encode(str(args, "transfer_id"))}`,
    }),
  },
  {
    name: "token_mint",
    title: "Mint a token for a sub-agent",
    description: `Mints a short-lived token for a sub-agent, at most as powerful as this one: \`scope\` fields left out are this token's, those given must be within it (key and account prefixes under this token's, ledger access no higher, read-only if this one is); a \`budget\` at most this token's, counted against both. Lives \`ttl_seconds\` (default ${DEFAULT_CHILD_TTL_SECONDS}, at most ${MAX_CHILD_TTL_SECONDS}). Answers the token once: hand it to the sub-agent, never log it. Needs a client whose policy allows delegation; a minted token cannot mint.`,
    inputSchema: object({
      label: { type: "string", minLength: 1, maxLength: 64 },
      ttl_seconds: {
        type: "integer",
        minimum: MIN_CHILD_TTL_SECONDS,
        maximum: MAX_CHILD_TTL_SECONDS,
      },
      scope: {
        type: "object",
        description:
          "Any of keys (key prefixes or null), ledger (none, read, write, system), accounts (account id prefixes or null) and readOnly.",
      },
      budget: {
        type: "object",
        description: "Any of transferMinorPerDay and writesPerHour.",
      },
    }),
    annotations: write(false, false),
    build: (args) => ({
      method: "POST",
      path: "/tokens",
      json: {
        label: args["label"],
        ttlSeconds: args["ttl_seconds"],
        scope: args["scope"],
        budget: args["budget"],
      },
    }),
  },
  {
    name: "token_list",
    title: "List minted tokens",
    description:
      "Lists the live tokens this client minted: id, label, scope, budget and expiry, never the tokens themselves.",
    inputSchema: object({}),
    annotations: READ,
    build: () => ({ method: "GET", path: "/tokens" }),
  },
  {
    name: "token_revoke",
    title: "Revoke a minted token",
    description:
      "Revokes a token this client minted, by its id. It stops working within about two minutes everywhere. Revoking one already gone succeeds.",
    inputSchema: object(
      { id: { type: "string", minLength: 16, maxLength: 16 } },
      ["id"],
    ),
    annotations: write(true, true),
    build: (args) => ({
      method: "DELETE",
      path: `/tokens/${encode(str(args, "id"))}`,
    }),
    read: async (response) => {
      await response.body?.cancel();
      return { ok: true, value: { revoked: true } };
    },
  },
  {
    name: "lease_acquire",
    title: "Acquire a lease",
    description:
      "Takes a lease (a lock with a fencing token) for `holder` (any id naming you) for `ttl_ms`, if it is free or expired; otherwise `lease_held` with when it ends. Returns `token`, which only grows: pass it as `fence` on every write the lease guards, and to lease_renew and lease_release. Renew before `expiresAt`; once it passes, another agent may take the lease and your fenced writes are refused. Retry an unknown outcome with the same `idempotency_key`.",
    inputSchema: object(
      {
        name: LEASE_NAME,
        holder: { ...ID, description: "Who holds it: an id naming you." },
        ttl_ms: LEASE_TTL,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["name", "holder", "ttl_ms"],
    ),
    outputSchema: output({
      name: { type: "string" },
      holder: { type: "string" },
      token: { type: "integer" },
      expiresAt: { type: "integer" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(false, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: leasePath(args, "acquire"),
        json: { holder: args["holder"], ttlMs: args["ttl_ms"] },
      }),
  },
  {
    name: "lease_renew",
    title: "Renew a lease",
    description:
      "Extends a lease you hold to `ttl_ms` from now. `lease_lost` means it expired or another holder has it: stop the work it guards and acquire it again. Renew at about a third of the ttl, so one failed renewal leaves time for another.",
    inputSchema: object(
      {
        name: LEASE_NAME,
        token: LEASE_TOKEN,
        ttl_ms: LEASE_TTL,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["name", "token", "ttl_ms"],
    ),
    outputSchema: output({
      name: { type: "string" },
      token: { type: "integer" },
      expiresAt: { type: "integer" },
    }),
    annotations: write(false, true),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: leasePath(args, "renew"),
        json: { token: args["token"], ttlMs: args["ttl_ms"] },
      }),
  },
  {
    name: "lease_release",
    title: "Release a lease",
    description:
      "Ends a lease you hold, so another agent can take it at once. `lease_lost` means it was no longer yours.",
    inputSchema: object(
      {
        name: LEASE_NAME,
        token: LEASE_TOKEN,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["name", "token"],
    ),
    outputSchema: output({
      name: { type: "string" },
      released: { type: "boolean" },
    }),
    annotations: write(true, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: leasePath(args, "release"),
        json: { token: args["token"] },
      }),
  },
  {
    name: "lease_get",
    title: "Read a lease",
    description:
      "Whether a lease is held now, and by whom, with its token and expiry.",
    inputSchema: object({ name: LEASE_NAME }, ["name"]),
    outputSchema: output({
      name: { type: "string" },
      held: { type: "boolean" },
      holder: { type: ["string", "null"] },
      token: { type: ["integer", "null"] },
      expiresAt: { type: ["integer", "null"] },
    }),
    annotations: READ,
    build: (args) => ({ method: "GET", path: leasePath(args) }),
  },
  {
    name: "queue_enqueue",
    title: "Add work to a queue",
    description: `Adds an item (\`value\`: any JSON, up to 64 KiB) at the queue's tail; items are claimed oldest first. Pass an \`idempotency_key\` to enqueue exactly once: a retry with it returns the same \`id\` and adds nothing. \`max_attempts\` (1 to ${MAX_ATTEMPTS_LIMIT}, default 5) is how many claims it gets before it is dead.`,
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        value: { description: "The work item: any JSON value." },
        delay_ms: DELAY,
        max_attempts: {
          type: "integer",
          minimum: 1,
          maximum: MAX_ATTEMPTS_LIMIT,
        },
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["queue", "value"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      id: { type: "integer" },
    }),
    annotations: write(false, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: queuePath(args, "items"),
        json: {
          value: args["value"],
          delayMs: args["delay_ms"],
          maxAttempts: args["max_attempts"],
        },
      }),
  },
  {
    name: "queue_claim",
    title: "Claim work from a queue",
    description: `Claims up to \`max\` (1 to ${MAX_CLAIM_ITEMS}) visible items, oldest first; an empty \`items\` means none is ready. Each comes with a \`claimToken\` and stays invisible to other workers for \`visibility_timeout_ms\` (default 30000). Do the work, then queue_ack it; queue_extend if it takes longer; queue_release to give it back. An unacked item is delivered again after the timeout, so work must be safe to do twice.`,
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        max: { type: "integer", minimum: 1, maximum: MAX_CLAIM_ITEMS },
        visibility_timeout_ms: VISIBILITY,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["queue"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      items: { type: "array" },
    }),
    annotations: write(false, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: queuePath(args, "claim"),
        json: {
          max: args["max"],
          visibilityTimeoutMs: args["visibility_timeout_ms"],
        },
      }),
  },
  {
    name: "queue_ack",
    title: "Finish a claimed item",
    description:
      "Acknowledges an item you finished: it is deleted. `claim_lost` means your claim lapsed and the item may be with another worker; do not ack it again.",
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        id: ITEM_ID,
        claim_token: CLAIM_TOKEN,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["queue", "id", "claim_token"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      id: { type: "integer" },
      acked: { type: "boolean" },
    }),
    annotations: write(true, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: queuePath(args, "items", String(args["id"]), "ack"),
        json: { claimToken: args["claim_token"] },
      }),
  },
  {
    name: "queue_release",
    title: "Give a claimed item back",
    description:
      "Gives back an item you cannot finish: visible again after `delay_ms`, or dead if it has had its attempts (`dead: true`).",
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        id: ITEM_ID,
        claim_token: CLAIM_TOKEN,
        delay_ms: DELAY,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["queue", "id", "claim_token"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      id: { type: "integer" },
      dead: { type: "boolean" },
      visibleAt: { type: ["integer", "null"] },
    }),
    annotations: write(false, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: queuePath(args, "items", String(args["id"]), "release"),
        json: { claimToken: args["claim_token"], delayMs: args["delay_ms"] },
      }),
  },
  {
    name: "queue_extend",
    title: "Keep a claimed item longer",
    description:
      "Moves your claim's timeout to `visibility_timeout_ms` from now, for work that takes longer than claimed. Call it before `claimExpiresAt`.",
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        id: ITEM_ID,
        claim_token: CLAIM_TOKEN,
        visibility_timeout_ms: VISIBILITY,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["queue", "id", "claim_token", "visibility_timeout_ms"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      id: { type: "integer" },
      claimExpiresAt: { type: "integer" },
    }),
    annotations: write(false, true),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: queuePath(args, "items", String(args["id"]), "extend"),
        json: {
          claimToken: args["claim_token"],
          visibilityTimeoutMs: args["visibility_timeout_ms"],
        },
      }),
  },
  {
    name: "queue_stats",
    title: "Count a queue's items",
    description:
      "How many items are ready, delayed, claimed and dead, and when the oldest ready one was enqueued.",
    inputSchema: object({ queue: QUEUE_NAME }, ["queue"]),
    outputSchema: output({
      queue: { type: "string" },
      ready: { type: "integer" },
      delayed: { type: "integer" },
      claimed: { type: "integer" },
      dead: { type: "integer" },
      total: { type: "integer" },
    }),
    annotations: READ,
    build: (args) => ({ method: "GET", path: queuePath(args) }),
  },
  {
    name: "queue_dead",
    title: "List a queue's dead items",
    description: `Lists items that used up their attempts, oldest first, at most \`limit\` (up to ${MAX_DEAD_PAGE}); while \`next\` is not null, call again with \`after: next\`.`,
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        after: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: MAX_DEAD_PAGE },
      },
      ["queue"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      items: { type: "array" },
      next: { type: ["integer", "null"] },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: queuePath(args, "dead"),
      query: { after: opt(args, "after"), limit: opt(args, "limit") },
    }),
  },
  {
    name: "kv_undo",
    title: "Undo changes to keys",
    description: `Puts keys back as they were at a kv_changes \`cursor\` (one per slot): with \`prefix\` (and one cursor), every key under it that changed since, only those changed by client \`by\` when given; or the listed \`keys\`. Keys that did not exist then are deleted, deleted ones come back. Applied as one commit that fails with \`transaction_conflict\` (listing the keys in \`changed\`) if any of them changed meanwhile: it never overwrites a later write. At most ${MAX_TXN_WRITES} keys: with more, \`invalid_request\` lists them in \`changedKeys\`; undo them by \`keys\` a page at a time. Only within five minutes (\`cursor_expired\` past that). Ledger entries are never undone: reverse a transfer with a new one. \`dry_run\` answers the plan and writes nothing.`,
    inputSchema: object(
      {
        cursors: {
          type: "array",
          items: { type: "string", minLength: 1 },
          minItems: 1,
          maxItems: MAX_TXN_WRITES,
          description:
            "The point to go back to: a kv_changes cursor for each slot of the keys (one for a prefix).",
        },
        prefix: PREFIX,
        by: {
          type: "string",
          minLength: 1,
          maxLength: MAX_ID_BYTES,
          description:
            "With prefix: only the keys this client changed (a client name).",
        },
        keys: {
          type: "array",
          items: KEY,
          minItems: 1,
          maxItems: MAX_TXN_WRITES,
          description: "The keys to put back, instead of a prefix.",
        },
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
      },
      ["cursors"],
    ),
    outputSchema: output({
      dryRun: { type: "boolean" },
      outcome: {
        type: "string",
        enum: ["undone", "nothing_to_undo", "would_replay"],
      },
      keys: { type: "array" },
      snapshots: { type: "object" },
      replayed: { type: "boolean" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(true, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "POST",
        path: "/kv-undo",
        json: {
          cursors: args["cursors"],
          ...(args["prefix"] === undefined ? {} : { prefix: args["prefix"] }),
          ...(args["by"] === undefined ? {} : { by: args["by"] }),
          ...(args["keys"] === undefined ? {} : { keys: args["keys"] }),
        },
        headers: {
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "changeset_propose",
    title: "Stage writes for review",
    description: `Stages key-value writes (\`{key, value}\`, optionally with \`ttl\` seconds, or \`{key, delete: true}\`; at most ${MAX_TXN_WRITES}, values text up to 64 KiB) for an operator to review: nothing is written or locked. Returns the change set's \`id\`, \`status: "pending"\`, \`expiresAt\` and a \`diff\` (per key its \`change\`: created, updated, deleted or none; its version now; previews of the value now and proposed; for a JSON object or array, the \`fields\` changed by JSON Pointer; and any \`schemaWarnings\`). Once approved the writes are applied as one commit, only if no key changed since: follow with changeset_status. Use it where a direct write answers \`changeset_required\`, or for any change a person should see first. \`ttl_seconds\` (${MIN_CHANGESET_TTL_SECONDS} to ${MAX_CHANGESET_TTL_SECONDS}, default ${DEFAULT_CHANGESET_TTL_SECONDS}) is how long it waits.`,
    inputSchema: object(
      {
        writes: {
          type: "array",
          minItems: 1,
          maxItems: MAX_TXN_WRITES,
          items: object(
            {
              key: KEY,
              value: { type: "string" },
              ttl: { type: "integer", minimum: 1, maximum: MAX_TTL_SECONDS },
              delete: { type: "boolean" },
            },
            ["key"],
          ),
        },
        ttl_seconds: {
          type: "integer",
          minimum: MIN_CHANGESET_TTL_SECONDS,
          maximum: MAX_CHANGESET_TTL_SECONDS,
          description: "How long the change set waits for a decision.",
        },
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
      },
      ["writes"],
    ),
    outputSchema: output({
      id: { type: "string" },
      status: { type: "string" },
      expiresAt: { type: "integer" },
      diff: { type: "array" },
      dryRun: { type: "boolean" },
      replayed: { type: "boolean" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(false, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "POST",
        path: "/changesets",
        json: {
          writes: args["writes"],
          ...(args["ttl_seconds"] === undefined
            ? {}
            : { ttlSeconds: args["ttl_seconds"] }),
        },
        headers: {
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "changeset_status",
    title: "Follow a change set",
    description:
      "Where a change set this client staged stands: `pending` (waiting for an operator), `approved` (being applied), `applied` (written; `versions` has each key's new version; with a `failure`, `transaction_not_prepared`, decided but not confirmed: a null version may not have been written, read those keys to check), `conflicted` (a key changed since it was staged, listed in `changed`; nothing written: re-read and propose again), `rejected` or `expired` (nothing written). An operator's `note` with the decision says why. Known while it waits and for a day after it is decided.",
    inputSchema: object(
      {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "The change set's id, from changeset_propose.",
        },
      },
      ["id"],
    ),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/changesets/${encode(str(args, "id"))}`,
    }),
  },
  {
    name: "branch_create",
    title: "Make a branch to try changes in",
    description: `Makes a private, copy-on-write branch of a key prefix in your scope (with a whole {hash tag}). Pass its \`id\` as \`branch\` to kv_get, kv_put, kv_delete, kv_list and kv_batch_get: reads see your branch writes, and the live data for every other key; nothing reaches the live keys until the branch is proposed with branch_propose and an operator approves it. At most ${MAX_BRANCH_KEYS} keys per branch, text values of up to 64 KiB. \`ttl_seconds\` (${MIN_BRANCH_TTL_SECONDS} to ${MAX_BRANCH_TTL_SECONDS}, default ${DEFAULT_BRANCH_TTL_SECONDS}) is how long it lives.`,
    inputSchema: object(
      {
        prefix: PREFIX,
        ttl_seconds: {
          type: "integer",
          minimum: MIN_BRANCH_TTL_SECONDS,
          maximum: MAX_BRANCH_TTL_SECONDS,
          description: "How long the branch lives.",
        },
      },
      ["prefix"],
    ),
    outputSchema: output({
      id: { type: "string" },
      prefix: { type: "string" },
      status: { type: "string" },
      expiresAt: { type: "integer" },
    }),
    annotations: write(false, false),
    build: (args) => ({
      method: "POST",
      path: "/branches",
      json: {
        prefix: str(args, "prefix"),
        ...(args["ttl_seconds"] === undefined
          ? {}
          : { ttlSeconds: args["ttl_seconds"] }),
      },
    }),
  },
  {
    name: "branch_diff",
    title: "See what a branch changes",
    description:
      "The branch's `status` (open, proposing, proposed) and its `diff`: per key it wrote, its `change` (created, updated, deleted or none), the live `version` its write was made over, and previews of the live value and the branch's. `baseChanged: true` means the live key changed since the branch first wrote it: read it without `branch`, write it on the branch again with `if_base_version` set to its live version (a key the live store does not have, `now: null`: delete it on the branch, then write it with `if_absent`), then propose.",
    inputSchema: object({ id: BRANCH_ID, prefix: BRANCH_PREFIX }, [
      "id",
      "prefix",
    ]),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/branches/${encode(str(args, "id"))}`,
      query: { prefix: str(args, "prefix") },
    }),
  },
  {
    name: "branch_propose",
    title: "Propose a branch for review",
    description:
      'Turns what the branch wrote into a change set for an operator to approve (as changeset_propose would stage it), each key required to be still at the live version the branch\'s write was made over. Returns the change set (`id`, `status: "pending"`, `diff`): follow it with changeset_status. The branch then takes no more writes. `transaction_conflict` (with `changed`) means live keys moved since the branch first wrote them (rebase each with kv_put `if_base_version`, or, for one the live store does not have, kv_delete then kv_put `if_absent` on the branch); nothing was staged and the branch is open again.',
    inputSchema: object(
      {
        id: BRANCH_ID,
        prefix: BRANCH_PREFIX,
        ttl_seconds: {
          type: "integer",
          minimum: MIN_CHANGESET_TTL_SECONDS,
          maximum: MAX_CHANGESET_TTL_SECONDS,
          description: "How long the change set waits for a decision.",
        },
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["id", "prefix"],
    ),
    annotations: write(false, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "POST",
        path: `/branches/${encode(str(args, "id"))}/changeset`,
        query: { prefix: str(args, "prefix") },
        json:
          args["ttl_seconds"] === undefined
            ? {}
            : { ttlSeconds: args["ttl_seconds"] },
        headers: { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "branch_discard",
    title: "Throw a branch away",
    description:
      "Deletes the branch and everything written on it; the live keys are untouched. `discarded: false` when it was already gone. A branch being proposed is refused (branch_closed) once its proposal staged a change set: send the proposal again instead.",
    inputSchema: object({ id: BRANCH_ID, prefix: BRANCH_PREFIX }, [
      "id",
      "prefix",
    ]),
    annotations: write(true, true),
    build: (args) => ({
      method: "DELETE",
      path: `/branches/${encode(str(args, "id"))}`,
      query: { prefix: str(args, "prefix") },
    }),
  },
  {
    name: "saga_start",
    title: "Run steps to completion, or undo them",
    description: `Runs up to ${MAX_SAGA_STEPS} steps in order, each a key-value commit (\`{kv: {writes, reads?}}\`, writes as for transaction_commit, reads \`{key, version}\` where version may be \`{step: n}\`, what step n wrote) or a transfer (\`{transfer: {transferId, fromAccount, toAccount, amount}}\`), with a \`compensation\`: for kv, "restore" (the default: its keys put back unless written since), "none" (last step only), or an explicit \`{kv}\` or \`{transfer}\`; a transfer step must name one (\`{transfer: {transferId}}\` reverses it). If a step fails for good, the steps applied are compensated newest first. Not atomic. Returns the saga (\`id\`, \`status\`, \`steps\`): follow with saga_status. Retry an unknown outcome with the same idempotency_key. \`ttl_seconds\` (${MIN_SAGA_TTL_SECONDS} to ${MAX_SAGA_TTL_SECONDS}, default ${DEFAULT_SAGA_TTL_SECONDS}): when it stops and compensates; with a minted token, at most the token's remaining life.`,
    inputSchema: object(
      {
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: { type: "object" },
          description: "The steps, in the order they run.",
        },
        ttl_seconds: {
          type: "integer",
          minimum: MIN_SAGA_TTL_SECONDS,
          maximum: MAX_SAGA_TTL_SECONDS,
          description: "How long the saga may run before it compensates.",
        },
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
      },
      ["steps"],
    ),
    outputSchema: output({
      id: { type: "string" },
      status: { type: "string" },
      steps: { type: "array" },
      dryRun: { type: "boolean" },
      outcome: { type: "string" },
      replayed: { type: "boolean" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(true, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "POST",
        path: "/sagas",
        json: {
          steps: args["steps"],
          ...(args["ttl_seconds"] === undefined
            ? {}
            : { ttlSeconds: args["ttl_seconds"] }),
        },
        headers: {
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "saga_status",
    title: "Follow a saga",
    description:
      "Where a saga this client started stands: `running`, `compensating`, `completed` (every step applied), `compensated` (the applied steps undone), `stuck` (an operator must act; `stuckReason` says why: `failing`, a compensation kept failing, or `in_doubt`, a step's outcome is no longer known) or `abandoned`. Each step has its `state`, the `versions` it wrote and any `error`; `waiting` says when it waits: for an approval, a suspended client, or maintenance mode (`read_only`). Known for a day after it ends.",
    inputSchema: object(
      {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "The saga's id, from saga_start.",
        },
      },
      ["id"],
    ),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/sagas/${encode(str(args, "id"))}`,
    }),
  },
  {
    name: "saga_list",
    title: "List your sagas",
    description:
      "This client's sagas, newest first, 100 at most: running ones and those ended within a day. `status` keeps only those in one state (running, compensating, completed, compensated, stuck, abandoned).",
    inputSchema: object({
      status: {
        type: "string",
        enum: [
          "running",
          "compensating",
          "completed",
          "compensated",
          "stuck",
          "abandoned",
        ],
      },
    }),
    annotations: READ,
    build: (args) => {
      const status = opt(args, "status");
      return {
        method: "GET",
        path: "/sagas",
        ...(status === undefined ? {} : { query: { status: String(status) } }),
      };
    },
  },
  {
    name: "saga_cancel",
    title: "Stop a saga and undo it",
    description:
      "Stops a running saga: no further step starts, and the steps applied are compensated newest first (a step in doubt or waiting for an approval is resolved first). `cancelled: false` when it was no longer running. Safe to send again.",
    inputSchema: object(
      {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "The saga's id, from saga_start.",
        },
      },
      ["id"],
    ),
    annotations: write(true, true),
    build: (args) => ({
      method: "POST",
      path: `/sagas/${encode(str(args, "id"))}/cancel`,
      json: {},
    }),
  },
  {
    name: "schema_get",
    title: "Read the JSON Schemas for keys",
    description:
      "The JSON Schemas an operator set for key prefixes this token may touch: a value written under a prefix with a schema must be JSON that matches it (the longest matching prefix's), or the write answers `schema_violation`. Each has a `summary`: what the schema asks, in plain lines per JSON Pointer, to shape a value by. A `candidate` (with `candidateSummary`) is a schema being tried: violating it writes anyway, with `schemaWarnings` in the answer; it may soon be enforced. With `prefix`, only the schemas that bear on keys under it.",
    inputSchema: object({
      prefix: {
        ...PREFIX,
        description: "Only the schemas that apply to keys under this prefix.",
      },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: "/schemas",
      query: { prefix: opt(args, "prefix") },
    }),
  },
  {
    name: "search",
    title: "Search keys by text or meaning",
    description: `Finds keys by what their values say, among the keys this token may read, under prefixes an operator indexed for search. \`mode\`: \`text\` (the default) matches words (any of them, the last also as a prefix, ranked by relevance); \`semantic\` matches meaning (needs vectors set up, else \`search_unavailable\`); \`hybrid\` fuses both. \`prefix\` narrows it (without one, all your keys). Returns up to \`limit\` (at most ${MAX_SEARCH_LIMIT}) results \`{key, version, score, snippet?}\`, best first, each checked against the data as it is now; then read a key with kv_get. The index trails writes by about a second: \`index.lagRecords\` says how far, and a key written just now may not be found yet. \`search_unavailable\` means no index covers that prefix.`,
    inputSchema: object(
      {
        query: {
          type: "string",
          minLength: 1,
          maxLength: MAX_QUERY_CHARS,
          description: "What to look for, in words.",
        },
        prefix: {
          ...PREFIX,
          description:
            "Only keys under this prefix (inside this token's prefixes).",
        },
        mode: { type: "string", enum: ["text", "semantic", "hybrid"] },
        limit: { type: "integer", minimum: 1, maximum: MAX_SEARCH_LIMIT },
      },
      ["query"],
    ),
    outputSchema: output({
      mode: { type: "string" },
      results: { type: "array" },
      index: { type: ["object", "null"] },
    }),
    annotations: READ,
    build: (args) => ({
      method: "POST",
      path: SEARCH_PATH,
      json: {
        query: str(args, "query"),
        prefix: opt(args, "prefix"),
        mode: opt(args, "mode"),
        limit: opt(args, "limit"),
      },
    }),
  },
  {
    name: "my_activity",
    title: "What did I do last?",
    description:
      "Lists this client's own recent writes, newest first, from its activity log: each one's route name, method, status or error code, time, request id and Idempotency-Key reference, never keys or values. Use it after a restart to recover what was already done before redoing anything. An entry whose outcome is `unknown` may or may not have been applied: retry it with the same idempotency key. Pass the answer's `cursor` back for older entries.",
    inputSchema: object({
      cursor: {
        type: "string",
        description: "The `cursor` of the previous page, for older entries.",
      },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: "/me/activity",
      query: { cursor: opt(args, "cursor"), limit: opt(args, "limit") },
    }),
  },
  {
    name: "whoami",
    title: "Describe this token",
    description:
      "Describes the token this connection uses: its client name, the key prefixes, ledger access and account prefixes it may use, and its limits. Call it first to know what the other tools may touch.",
    inputSchema: object({}),
    annotations: READ,
    build: () => ({ method: "GET", path: "/whoami" }),
  },
];

const TOOLS_BY_NAME: ReadonlyMap<string, Tool> = new Map(
  TOOLS.map((tool) => [tool.name, tool]),
);

/** The tools as tools/list answers them. */
export function toolList(): Record<string, unknown>[] {
  return TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema === undefined
      ? {}
      : { outputSchema: tool.outputSchema }),
    annotations: { title: tool.title, ...tool.annotations },
  }));
}

function typeOf(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? "integer" : "number";
  }
  return typeof value;
}

/**
 * Checks a value against a schema of the subset above. Returns what is
 * wrong, naming the argument but never quoting its value, or null.
 */
export function schemaProblem(
  value: unknown,
  schema: Schema,
  at: string,
): string | null {
  const actual = typeOf(value);
  if (schema.type !== undefined) {
    const types: readonly string[] =
      typeof schema.type === "string" ? [schema.type] : schema.type;
    const matches = types.some(
      (type) => type === actual || (type === "number" && actual === "integer"),
    );
    if (!matches) {
      return `${at} must be ${types.join(" or ")}`;
    }
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    return `${at} must be one of: ${schema.enum.join(", ")}`;
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      return `${at} must be at least ${schema.minimum}`;
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      return `${at} must be at most ${schema.maximum}`;
    }
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      return `${at} must not be empty`;
    }
    // A string of more UTF-16 code units than the limit's bytes has more
    // bytes too; the route checks the byte limit exactly.
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      return `${at} must be at most ${schema.maxLength} characters`;
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      return `${at} must have at least ${schema.minItems} items`;
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      return `${at} must have at most ${schema.maxItems} items`;
    }
    if (schema.items !== undefined) {
      for (const [index, item] of value.entries()) {
        const problem = schemaProblem(item, schema.items, `${at}[${index}]`);
        if (problem !== null) {
          return problem;
        }
      }
    }
  }
  if (isObject(value)) {
    const properties = schema.properties ?? {};
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(value, name)) {
        return `${at}.${name} is required`;
      }
    }
    for (const [name, item] of Object.entries(value)) {
      const property = Object.hasOwn(properties, name)
        ? properties[name]
        : undefined;
      if (property === undefined) {
        if (schema.additionalProperties === false) {
          return `${at} has an unknown argument; the arguments are: ${Object.keys(properties).join(", ") || "none"}`;
        }
        continue;
      }
      const problem = schemaProblem(item, property, `${at}.${name}`);
      if (problem !== null) {
        return problem;
      }
    }
  }
  return null;
}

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
