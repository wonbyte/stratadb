/**
 * Key-value routes: GET, PUT and DELETE on /kv/<key>.
 */

import { DomainError } from "./errors";
import {
  dispatch,
  jsonResponse,
  readBodyText,
  type RequestContext,
} from "./http";
import { callOwner } from "./router";
import { MAX_VALUE_BYTES, validateKey } from "./validation";

const TEXT_HEADERS = { "content-type": "text/plain; charset=utf-8" };

async function getValue(ctx: RequestContext, key: string): Promise<Response> {
  const value = await callOwner(ctx.env, [key], (shard) => shard.getValue(key));
  if (value === null) {
    throw new DomainError("not_found", "key does not exist");
  }
  return new Response(value, { status: 200, headers: TEXT_HEADERS });
}

async function putValue(ctx: RequestContext, key: string): Promise<Response> {
  const value = await readBodyText(ctx.request, MAX_VALUE_BYTES);
  const outcome = await callOwner(ctx.env, [key], (shard) =>
    shard.putValue(key, value),
  );
  return jsonResponse(outcome === "created" ? 201 : 200, { key, outcome });
}

/**
 * Always answers 204, whether or not the key existed. A client that retries
 * a delete after a lost response must not get a confusing 404 for an
 * operation that in fact succeeded.
 */
async function deleteValue(
  ctx: RequestContext,
  key: string,
): Promise<Response> {
  await callOwner(ctx.env, [key], (shard) => shard.deleteValue(key));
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
