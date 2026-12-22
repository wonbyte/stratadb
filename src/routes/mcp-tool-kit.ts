/**
 * What an MCP tool is (src/routes/mcp-tools.ts lists them): its types,
 * the JSON Schema subset its arguments are described and checked with
 * (`schemaProblem`), the argument schemas the tools share, and the
 * helpers a tool's call is built with (paths, headers, idempotency keys)
 * and its answer read with.
 *
 * Nothing here sends a request: a tool only describes one, and
 * src/routes/mcp.ts answers it through `handleData`, in-process, with the
 * caller's client and scope (semguard `mcp-reaches-data-routes-only`
 * covers this file too). Tool arguments are never logged (G1).
 */

import { isObject, MAX_ID_BYTES, MAX_KEY_BYTES } from "../core/validation";
import { CACHE_STATUS_HEADER, EXPIRES_AT_HEADER, SNAPSHOT_HEADER } from "./kv";
import { REPLAYED_HEADER } from "./ledger";
import { IDEMPOTENCY_KEY_HEADER } from "../worker/scope";
import { FENCE_HEADER } from "./leases";
import { BRANCHED_HEADER } from "./branches";
import { MAX_LEASE_TTL_MS, MIN_LEASE_TTL_MS } from "../kv/leases";
import {
  MAX_QUEUE_DELAY_MS,
  MAX_VISIBILITY_MS,
  MIN_VISIBILITY_MS,
} from "../kv/queues";
import { DRY_RUN_HEADER } from "../worker/dry-run";

/** Largest value kv_get puts in a tool result; a larger one is described. */
const MAX_TOOL_VALUE_BYTES = 1024 * 1024;

/** The longest wait the change feed allows, in seconds (data-rpcs.ts). */
export const MAX_CHANGES_WAIT_SECONDS = 25;

/** Response headers a tool's answer is read from. */
export const CONTENT_TYPE_HEADER = "content-type";
const CONTENT_LENGTH_HEADER = "content-length";
const ETAG_HEADER = "etag";

export interface Schema {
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

export type Args = Readonly<Record<string, unknown>>;

/** The request a tool call becomes. */
export interface InnerCall {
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
export interface ToolOutcome {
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
export type McpToolName =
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

export interface Tool {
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

export const READ: Annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export function write(destructive: boolean, idempotent: boolean): Annotations {
  return {
    readOnlyHint: false,
    destructiveHint: destructive,
    idempotentHint: idempotent,
    openWorldHint: false,
  };
}

export const KEY: Schema = {
  type: "string",
  minLength: 1,
  maxLength: MAX_KEY_BYTES,
  description: `A key: at most ${MAX_KEY_BYTES} bytes of UTF-8, may contain slashes; put a {hash tag} in keys that are read or listed together.`,
};
export const PREFIX: Schema = {
  type: "string",
  minLength: 1,
  maxLength: MAX_KEY_BYTES,
  description:
    "A key prefix containing a whole {hash tag}, such as `{user:42}:`, so that every key under it lives in one slot.",
};
export const ID: Schema = {
  type: "string",
  minLength: 1,
  maxLength: MAX_ID_BYTES,
  description: `At most ${MAX_ID_BYTES} characters of A-Z a-z 0-9 _ . : @ -`,
};
export const SNAPSHOT: Schema = {
  type: "integer",
  minimum: 0,
  description:
    "A snapshot number an earlier answer gave: read as of then (kept for five minutes).",
};
export const IDEMPOTENCY_KEY: Schema = {
  ...ID,
  description:
    "Makes the write safe to retry: the same key replays the first result instead of writing again (kept 24 hours). Must not start with `auto:` or `@`. Leave it out and one is generated and returned as `idempotencyKey`: pass that back when retrying after an unknown outcome.",
};
export const DRY_RUN: Schema = {
  type: "boolean",
  description:
    "true checks the write and answers what it would do (`dryRun: true`, `outcome`) without writing anything; a check at this moment, not a reservation.",
};
export const VERSION: Schema = {
  type: "integer",
  minimum: 1,
  description:
    "Write only if the key is still at this version (from kv_get); otherwise the answer is precondition_failed and nothing changes. On a branch, the branch's own version of the key (kv_get answered `branched: true`).",
};
export const BASE_VERSION: Schema = {
  type: "integer",
  minimum: 0,
  description:
    "With `branch` only: write only if the live key is at this version now (from kv_get without `branch`), and rebase the branch's write on it, so that branch_propose requires this version instead of the one the branch first saw.",
};

export function object(
  properties: Readonly<Record<string, Schema>>,
  required: readonly string[] = [],
): Schema {
  return { type: "object", properties, required, additionalProperties: false };
}

/** An output schema: what a success holds, for clients that show it. */
export function output(properties: Readonly<Record<string, Schema>>): Schema {
  return { type: "object", properties };
}

/** A required string argument (checked against the schema already). */
export function str(args: Args, name: string): string {
  const value = args[name];
  return typeof value === "string" ? value : "";
}

/** An optional query value: a string, number or boolean argument. */
export function opt(
  args: Args,
  name: string,
): string | number | boolean | undefined {
  const value = args[name];
  return typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? value
    : undefined;
}

export function encode(part: string): string {
  return encodeURIComponent(part);
}

/** The key a write is sent with: the agent's, or a new one. */
export function idempotencyKeyOf(args: Args): string {
  const supplied = args["idempotency_key"];
  return typeof supplied === "string" ? supplied : `mcp-${crypto.randomUUID()}`;
}

export const FENCE: Schema = {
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
export const LEASE_NAME: Schema = {
  ...KEY,
  description:
    "The lease's name: a key, checked against the token's key prefixes. Give it the {hash tag} of the keys it guards, so fenced writes to them are atomic.",
};
export const QUEUE_NAME: Schema = {
  ...KEY,
  description:
    "The queue's name: a key, checked against the token's key prefixes. A queue lives on one shard; split heavy work over several names.",
};
export const LEASE_TOKEN: Schema = {
  type: "integer",
  minimum: 1,
  description: "The fencing token lease_acquire returned.",
};
export const LEASE_TTL: Schema = {
  type: "integer",
  minimum: MIN_LEASE_TTL_MS,
  maximum: MAX_LEASE_TTL_MS,
  description:
    "How long the lease lasts, in milliseconds, unless renewed. Renew well before it ends (at about a third of it).",
};
export const ITEM_ID: Schema = {
  type: "integer",
  minimum: 1,
  description: "The item's id, from queue_enqueue or queue_claim.",
};
export const CLAIM_TOKEN: Schema = {
  type: "integer",
  minimum: 1,
  description: "The claimToken queue_claim returned with the item.",
};
export const VISIBILITY: Schema = {
  type: "integer",
  minimum: MIN_VISIBILITY_MS,
  maximum: MAX_VISIBILITY_MS,
  description:
    "Milliseconds the claimed items stay invisible to other workers; after that they are delivered again.",
};
export const DELAY: Schema = {
  type: "integer",
  minimum: 0,
  maximum: MAX_QUEUE_DELAY_MS,
  description: "Milliseconds before the item becomes visible.",
};

/** The fence header of a write tool's `fence` argument, if any. */
export function fenceHeaders(args: Args): Record<string, string> {
  const fence = args["fence"];
  if (!isObject(fence)) {
    return {};
  }
  return {
    [FENCE_HEADER]: `${encode(String(fence["lease"]))}=${String(fence["token"])}`,
  };
}

/** The path of a lease or queue, its name percent-encoded. */
export function leasePath(args: Args, action?: string): string {
  const base = `/leases/${encode(str(args, "name"))}`;
  return action === undefined ? base : `${base}/${action}`;
}
export function queuePath(args: Args, ...rest: readonly string[]): string {
  return [`/queues/${encode(str(args, "queue"))}`, ...rest].join("/");
}

/** A keyed write's headers: the agent's idempotency key, or a new one. */
export function keyedCall(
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

export const BRANCH: Schema = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  description:
    "A branch id from branch_create: read or write that branch instead of the live keys (keys under its prefix only; no snapshot, dry run or fence).",
};
export const BRANCH_ID: Schema = {
  ...BRANCH,
  description: "The branch's id, from branch_create.",
};
export const BRANCH_PREFIX: Schema = {
  ...PREFIX,
  description: "The branch's prefix, as branch_create was given it.",
};

/**
 * A key-value path, through the call's branch when it names one: under
 * /branches/<id>/, which a release without branches does not serve.
 */
export function onBranch(args: Args, path: string): string {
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
export function dryRunHeaders(args: Args): Record<string, string> {
  return args["dry_run"] === true ? { [DRY_RUN_HEADER]: "true" } : {};
}

/** A write condition as the key-value routes take it. */
export function conditionHeaders(args: Args): Record<string, string> {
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
export function wholeNumber(raw: string | null): number | null {
  return raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
}

function etagVersion(response: Response): number | null {
  const raw = response.headers.get(ETAG_HEADER);
  // A branch's own version reads "b<n>" (routes/branches.ts).
  const match = raw === null ? undefined : /^"b?(\d{1,15})"$/.exec(raw)?.[1];
  return match === undefined ? null : Number(match);
}

export function replayed(response: Response): boolean {
  return response.headers.get(REPLAYED_HEADER) === "true";
}

/** A success's JSON body, which every data route but GET /kv/<key> sends. */
export async function jsonBody(
  response: Response,
): Promise<Record<string, unknown>> {
  const parsed: unknown = await response.json();
  return isObject(parsed) ? parsed : { result: parsed };
}

/** Bytes as base64, a slice at a time. */
export function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.byteLength; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

/** kv_get: the value and its metadata from GET /kv/<key>. */
export async function readValue(
  response: Response,
  args: Args,
): Promise<ToolOutcome> {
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
    // A lone surrogate has no UTF-8: no route takes one, and a path or a
    // header could not even be built with it (encodeURIComponent throws).
    if (!value.isWellFormed()) {
      return `${at} must be well-formed Unicode (no lone surrogate)`;
    }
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
