/**
 * Key-value routes: GET, PUT and DELETE on /kv/<key>.
 *
 * Every value has a version, sent as an ETag. Writes can be made
 * conditional on it with the standard HTTP headers:
 *
 *   If-Match: "<version>"   write only if the key is still at that version
 *   If-None-Match: *        create only; never overwrite an existing key
 *
 * A failed condition answers 412 and changes nothing. That is how a client
 * avoids a lost update: read, remember the ETag, write back with If-Match.
 */

import { DomainError } from "./errors";
import {
  dispatch,
  jsonResponse,
  readBodyText,
  type RequestContext,
} from "./http";
import { callOwner } from "./router";
import type { WriteCondition } from "./shard";
import { MAX_VALUE_BYTES, validateKey } from "./validation";

/** Query parameter selecting a snapshot for GET. */
const SNAPSHOT_PARAM = "snapshot";

/** Matches an entity tag holding a version: "17", or 17 without quotes. */
const VERSION_ETAG_PATTERN = /^"?(\d{1,15})"?$/;

function etag(version: number): string {
  return `"${version}"`;
}

/**
 * Reads the write condition from the request headers.
 * @throws DomainError `invalid_request` for a malformed or unsupported one.
 */
export function writeConditionOf(request: Request): WriteCondition {
  const ifMatch = request.headers.get("if-match");
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifMatch !== null && ifNoneMatch !== null) {
    throw new DomainError(
      "invalid_request",
      "send either If-Match or If-None-Match, not both",
    );
  }
  if (ifNoneMatch !== null) {
    if (ifNoneMatch.trim() !== "*") {
      throw new DomainError(
        "invalid_request",
        "If-None-Match only supports the value *",
      );
    }
    return { kind: "absent" };
  }
  if (ifMatch !== null) {
    const version = VERSION_ETAG_PATTERN.exec(ifMatch.trim())?.[1];
    if (version === undefined) {
      throw new DomainError(
        "invalid_request",
        'If-Match must be a version, for example "17"',
      );
    }
    return { kind: "version", version: Number(version) };
  }
  return { kind: "any" };
}

/** Parses the optional ?snapshot= parameter. */
function snapshotOf(url: URL): number | null {
  const raw = url.searchParams.get(SNAPSHOT_PARAM);
  if (raw === null) {
    return null;
  }
  if (!/^\d{1,15}$/.test(raw)) {
    throw new DomainError(
      "invalid_request",
      "snapshot must be a non-negative integer",
    );
  }
  return Number(raw);
}

async function getValue(ctx: RequestContext, key: string): Promise<Response> {
  const snapshot = snapshotOf(ctx.url);
  const item = await callOwner(ctx.env, [key], (shard) =>
    shard.getValue(key, snapshot),
  );
  if (item.value === null || item.version === null) {
    throw new DomainError("not_found", "key does not exist");
  }
  return new Response(item.value, {
    status: 200,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      etag: etag(item.version),
    },
  });
}

async function putValue(ctx: RequestContext, key: string): Promise<Response> {
  const condition = writeConditionOf(ctx.request);
  const value = await readBodyText(ctx.request, MAX_VALUE_BYTES);
  const result = await callOwner(ctx.env, [key], (shard) =>
    shard.putValue(key, value, condition),
  );
  return jsonResponse(
    result.outcome === "created" ? 201 : 200,
    { key, ...result },
    { etag: etag(result.version) },
  );
}

/**
 * Always answers 204 when the delete was allowed, whether or not the key
 * existed. A client that retries a delete after a lost response must not
 * get a confusing 404 for an operation that in fact succeeded.
 */
async function deleteValue(
  ctx: RequestContext,
  key: string,
): Promise<Response> {
  const condition = writeConditionOf(ctx.request);
  await callOwner(ctx.env, [key], (shard) => shard.deleteValue(key, condition));
  return new Response(null, { status: 204 });
}

/** Handles every method on /kv/<key>. */
export function handleKv(
  ctx: RequestContext,
  key: string,
): Promise<Response> | Response {
  validateKey(key);
  return dispatch(ctx, {
    GET: () => getValue(ctx, key),
    PUT: () => putValue(ctx, key),
    DELETE: () => deleteValue(ctx, key),
  });
}
