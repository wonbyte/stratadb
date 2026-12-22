/**
 * MCP resources (routes/mcp.ts): stratadb's data as readable resources.
 *
 *   stratadb://whoami                              GET /whoami
 *   stratadb://me/activity                         GET /me/activity
 *   stratadb://kv/{key}                            GET /kv/<key>
 *   stratadb://kv-list/{prefix}                    GET /kv?prefix=&values=false
 *   stratadb://ledger/accounts/{account_id}        GET /ledger/accounts/<id>
 *   stratadb://ledger/accounts/{account_id}/entries
 *                                                  GET .../entries
 *   stratadb://schema/{prefix}                     GET /schemas?prefix=
 *
 * A read is a request for that data route, made by routes/mcp.ts as it
 * makes a tool call's: answered in-process by `handleData` with the
 * caller's client and scope, after the read-only gate (semguard
 * `mcp-reaches-data-routes-only`, which covers this module too). So a
 * resource outside the token's scope answers `forbidden` as the route
 * does, and nothing here reaches a Durable Object itself.
 *
 * `resources/list` is bounded: `whoami`, the caller's own activity log
 * (its newest page), and one listing per key prefix of the token's scope
 * (at most MAX_SCOPE_PREFIXES), as browsable roots; never every key. A
 * token with every key lists those two alone and reads the rest through
 * the templates.
 *
 * No subscriptions: `resources/subscribe` needs server-to-client
 * notifications, which in Streamable HTTP need a long-lived `GET /mcp`
 * stream tied to a session. This server keeps no session (every request
 * carries its token and stands alone), an isolate holds nothing between
 * requests, and a session kept in KV would be eventually consistent, so
 * a subscription could miss its stream for up to a minute. The change
 * feed already does this well: the `kv_changes` tool long-polls (up to 25
 * seconds) from a cursor that survives any reconnect. docs/api.md, "MCP",
 * says so.
 */

import { isObject } from "../core/validation";
import type { ClientScope } from "../worker/clients";

/** The request a resource read becomes (a GET of a data route). */
export interface ResourceCall {
  readonly method: "GET";
  /** Percent-encoded already. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | boolean>>;
}

/**
 * Answers a resource read's request through the data routes; null when
 * the path does not survive URL parsing (a key or id of "." or "..").
 */
export type ResourceFetch = (call: ResourceCall) => Promise<Response | null>;

/** Largest value inlined in a read; a larger one is described. */
export const MAX_RESOURCE_VALUE_BYTES = 1024 * 1024;

/** How many keys a prefix's listing resource shows. */
const LIST_LIMIT = 100;

const SCHEME = "stratadb://";
const WHOAMI_URI = "stratadb://whoami";
const ACTIVITY_URI = "stratadb://me/activity";
const KV = "stratadb://kv/";
const KV_LIST = "stratadb://kv-list/";
const ACCOUNTS = "stratadb://ledger/accounts/";
const SCHEMA = "stratadb://schema/";

const JSON_TYPE = "application/json";
const CONTENT_TYPE_HEADER = "content-type";
const CONTENT_LENGTH_HEADER = "content-length";

/** The browsable roots: whoami, and a listing per key prefix of the scope. */
export function resourceList(scope: ClientScope): Record<string, unknown> {
  const roots = (scope.keys ?? []).map((prefix) => ({
    uri: `${KV_LIST}${encodeURIComponent(prefix)}`,
    name: `keys:${prefix}`,
    title: `Keys under ${prefix}`,
    description: `The first ${LIST_LIMIT} keys under this prefix of the token's scope, with versions (no values). A prefix without a whole {hash tag} cannot be listed.`,
    mimeType: JSON_TYPE,
  }));
  return {
    resources: [
      {
        uri: WHOAMI_URI,
        name: "whoami",
        title: "This connection's identity and scope",
        description:
          "The client this token acts as, the credential kind, its scope (key prefixes, ledger access, account prefixes, read-only) and the request limits.",
        mimeType: JSON_TYPE,
      },
      {
        uri: ACTIVITY_URI,
        name: "my-activity",
        title: "What this connection did last",
        description:
          "The newest page of this caller's own activity log: its recent writes, newest first, by route name, status and Idempotency-Key reference (never keys or values). Read it after a restart; the my_activity tool pages further back.",
        mimeType: JSON_TYPE,
      },
      ...roots,
    ],
  };
}

/** The resource templates. */
export function resourceTemplates(): Record<string, unknown> {
  return {
    resourceTemplates: [
      {
        uriTemplate: `${KV}{key}`,
        name: "kv-value",
        title: "A key's value",
        description:
          "The latest value of a key (percent-encode the key). Text values come as text, others base64; values over 1 MiB are described, not returned.",
      },
      {
        uriTemplate: `${KV_LIST}{prefix}`,
        name: "kv-list",
        title: "Keys under a prefix",
        description: `The first ${LIST_LIMIT} keys under a prefix with a whole {hash tag}, with versions; page further with the kv_list tool.`,
        mimeType: JSON_TYPE,
      },
      {
        uriTemplate: `${SCHEMA}{prefix}`,
        name: "key-schema",
        title: "JSON Schemas for keys under a prefix",
        description:
          "The JSON Schemas that apply to values under a key prefix (percent-encode it): values written there must match the longest matching prefix's schema.",
        mimeType: JSON_TYPE,
      },
      {
        uriTemplate: `${ACCOUNTS}{account_id}`,
        name: "ledger-account",
        title: "A ledger account",
        description: "An account's kind and balance.",
        mimeType: JSON_TYPE,
      },
      {
        uriTemplate: `${ACCOUNTS}{account_id}/entries`,
        name: "ledger-entries",
        title: "A ledger account's entries",
        description:
          "The first page of an account's entries, oldest first; page further with the ledger_list_entries tool.",
        mimeType: JSON_TYPE,
      },
    ],
  };
}

/** A read's answer: its contents, or a JSON-RPC error. */
export type ResourceAnswer =
  | { readonly ok: true; readonly contents: Record<string, unknown>[] }
  | {
      readonly ok: false;
      readonly code: number;
      readonly message: string;
      readonly data?: unknown;
    };

/** MCP's "resource not found" (server error range). */
export const RESOURCE_NOT_FOUND = -32002;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

/** A part of a URI, decoded; null when it is not well-formed text. */
function decode(part: string): string | null {
  try {
    const decoded = decodeURIComponent(part);
    // A lone surrogate could not be encoded into a path again.
    return decoded.isWellFormed() ? decoded : null;
  } catch {
    return null;
  }
}

/** The data route a resource URI names, or null when it names none. */
function callOf(uri: string): ResourceCall | null {
  if (uri === WHOAMI_URI) {
    return { method: "GET", path: "/whoami" };
  }
  if (uri === ACTIVITY_URI) {
    return { method: "GET", path: "/me/activity" };
  }
  if (uri.startsWith(KV) && uri.length > KV.length) {
    const key = decode(uri.slice(KV.length));
    return key === null || key === ""
      ? null
      : { method: "GET", path: `/kv/${encodeURIComponent(key)}` };
  }
  if (uri.startsWith(KV_LIST) && uri.length > KV_LIST.length) {
    const prefix = decode(uri.slice(KV_LIST.length));
    return prefix === null || prefix === ""
      ? null
      : {
          method: "GET",
          path: "/kv",
          query: { prefix, values: false, limit: LIST_LIMIT },
        };
  }
  if (uri.startsWith(SCHEMA) && uri.length > SCHEMA.length) {
    const prefix = decode(uri.slice(SCHEMA.length));
    return prefix === null || prefix === ""
      ? null
      : { method: "GET", path: "/schemas", query: { prefix } };
  }
  if (uri.startsWith(ACCOUNTS)) {
    const [raw, entries, ...rest] = uri.slice(ACCOUNTS.length).split("/");
    const id = raw === undefined ? null : decode(raw);
    if (
      id === null ||
      id === "" ||
      rest.length > 0 ||
      (entries !== undefined && entries !== "entries")
    ) {
      return null;
    }
    const path = `/ledger/accounts/${encodeURIComponent(id)}`;
    return {
      method: "GET",
      path: entries === undefined ? path : `${path}/entries`,
    };
  }
  return null;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.byteLength; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

/** An error answer of the route, as a JSON-RPC error with its body. */
async function routeError(
  uri: string,
  response: Response,
): Promise<ResourceAnswer> {
  let body: unknown = null;
  if ((response.headers.get(CONTENT_TYPE_HEADER) ?? "").includes(JSON_TYPE)) {
    try {
      body = await response.json();
    } catch {
      body = null;
    }
  } else {
    await response.body?.cancel();
  }
  const error =
    isObject(body) && "error" in body
      ? body
      : { error: "internal", reason: `the route answered ${response.status}` };
  if (response.status === 404) {
    return {
      ok: false,
      code: RESOURCE_NOT_FOUND,
      message: "Resource not found",
      data: { uri, ...error },
    };
  }
  return {
    ok: false,
    code: response.status < 500 ? INVALID_PARAMS : INTERNAL_ERROR,
    message: `the read was refused: ${String(error["error"])}`,
    data: { uri, ...error, status: response.status },
  };
}

/** A key's value as resource contents: text, base64, or described. */
async function valueContents(
  uri: string,
  response: Response,
): Promise<Record<string, unknown>> {
  const type = response.headers.get(CONTENT_TYPE_HEADER) ?? "text/plain";
  const length = response.headers.get(CONTENT_LENGTH_HEADER);
  const size =
    length !== null && /^\d{1,15}$/.test(length) ? Number(length) : null;
  if (size !== null && size > MAX_RESOURCE_VALUE_BYTES) {
    await response.body?.cancel();
    return {
      uri,
      mimeType: JSON_TYPE,
      text: JSON.stringify({
        omitted: true,
        size,
        reason: `the value is ${size} bytes; resources carry values of up to ${MAX_RESOURCE_VALUE_BYTES} bytes, read it with GET /kv/<key>`,
      }),
    };
  }
  if (type.startsWith("text/")) {
    return { uri, mimeType: type, text: await response.text() };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { uri, mimeType: type, blob: base64(bytes) };
}

/** resources/read of one URI, through the data routes. */
export async function readResource(
  uri: string,
  fetchData: ResourceFetch,
): Promise<ResourceAnswer> {
  const call = uri.startsWith(SCHEME) ? callOf(uri) : null;
  if (call === null) {
    return {
      ok: false,
      code: RESOURCE_NOT_FOUND,
      message: "Resource not found",
      data: {
        uri,
        reason: "not a stratadb resource; see resources/templates/list",
      },
    };
  }
  const response = await fetchData(call);
  if (response === null) {
    return {
      ok: false,
      code: INVALID_PARAMS,
      message: 'a key or id must not be "." or ".."',
      data: { uri },
    };
  }
  if (response.status >= 400) {
    return routeError(uri, response);
  }
  if (call.path.startsWith("/kv/")) {
    return { ok: true, contents: [await valueContents(uri, response)] };
  }
  return {
    ok: true,
    contents: [{ uri, mimeType: JSON_TYPE, text: await response.text() }],
  };
}
