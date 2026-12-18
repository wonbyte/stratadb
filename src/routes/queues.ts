/**
 * Work queues (kv/queues.ts).
 *
 *   GET    /queues/<name>                       counts
 *   POST   /queues/<name>/items                 enqueue { value, delayMs?, maxAttempts? }
 *   POST   /queues/<name>/claim                 { max?, visibilityTimeoutMs? }
 *   POST   /queues/<name>/items/<id>/ack        { claimToken }
 *   POST   /queues/<name>/items/<id>/release    { claimToken, delayMs? }
 *   POST   /queues/<name>/items/<id>/extend     { claimToken, visibilityTimeoutMs }
 *   GET    /queues/<name>/dead                  ?after=&limit=
 *   POST   /queues/<name>/dead/<id>/requeue
 *   DELETE /queues/<name>/dead/<id>
 *
 * A queue name is a key: validated as one, checked against the token's
 * key prefixes, and living in that key's slot, so a queue is on one shard.
 * Every POST but a dead item's requeue takes an `Idempotency-Key` (one is
 * made per request when none is sent), so the router's retries never act
 * twice; an enqueue under the client's key happens at most once in 24
 * hours, and a claim retried under its key answers the items it claimed.
 */

import { requireKeys, storedIdempotencyKey } from "../worker/scope";
import { DomainError } from "../core/errors";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "../worker/http";
import { callOwner } from "../cluster/router";
import {
  maxJsonString,
  MAX_VALUE_BYTES,
  validateKey,
} from "../core/validation";
import { AUTO_KEY_PREFIX, validateClientIdempotencyKey } from "../kv/kv";
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_VISIBILITY_MS,
  MAX_DEAD_PAGE,
  type ClaimedItem,
  type DeadItem,
} from "../kv/queues";
import { IDEMPOTENCY_KEY_HEADER, REPLAYED_HEADER } from "./ledger";

/**
 * Largest enqueue body: a value of MAX_VALUE_BYTES as JSON, each byte
 * escaped at worst, and the other fields.
 */
const MAX_ENQUEUE_BODY_BYTES = maxJsonString(MAX_VALUE_BYTES) + 1_024;

/** Dead items one page lists when the client does not say. */
const DEFAULT_DEAD_PAGE = 50;

function invalid(reason: string): DomainError {
  return new DomainError("invalid_request", reason);
}

/**
 * The idempotency key of a lease or queue write: the client's (scoped to
 * it, as for key-value writes: scope.ts), or one made for this request, so
 * that the router's own retries replay rather than act twice.
 */
export async function keyedWriteKey(ctx: RequestContext): Promise<string> {
  const supplied = ctx.request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (supplied === null) {
    return `${AUTO_KEY_PREFIX}${crypto.randomUUID()}`;
  }
  validateClientIdempotencyKey(supplied);
  return storedIdempotencyKey(ctx, supplied);
}

function optionalInteger(
  body: Record<string, unknown>,
  field: string,
  fallback: number,
): number {
  const value = body[field];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw invalid(`${field} must be an integer`);
  }
  return value;
}

function requiredInteger(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw invalid(`${field} must be an integer`);
  }
  return value;
}

/** An item id from the path. */
function validateItemId(raw: string): number {
  if (!/^[1-9]\d{0,15}$/.test(raw)) {
    throw invalid("an item id is a positive integer");
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) {
    throw invalid("an item id is a positive integer");
  }
  return id;
}

/** A stored value, JSON text, as the API returns it. */
function parsedValue(value: string): unknown {
  const parsed: unknown = JSON.parse(value);
  return parsed;
}

function claimedJson(item: ClaimedItem): Record<string, unknown> {
  return { ...item, value: parsedValue(item.value) };
}

function deadJson(item: DeadItem): Record<string, unknown> {
  return { ...item, value: parsedValue(item.value) };
}

function replayHeaders(replayed: boolean): Record<string, string> {
  return replayed ? { [REPLAYED_HEADER]: "true" } : {};
}

async function getQueueStats(
  ctx: RequestContext,
  queue: string,
): Promise<Response> {
  const counts = await callOwner(ctx.env, [queue], (shard) =>
    shard.queueStats(queue),
  );
  return jsonResponse(200, counts);
}

async function postEnqueue(
  ctx: RequestContext,
  queue: string,
): Promise<Response> {
  const idempotencyKey = await keyedWriteKey(ctx);
  const body = await readJsonObject(ctx.request, MAX_ENQUEUE_BODY_BYTES);
  if (!Object.hasOwn(body, "value")) {
    throw invalid("value is required: any JSON value");
  }
  const value = JSON.stringify(body["value"]);
  const delayMs = optionalInteger(body, "delayMs", 0);
  const maxAttempts = optionalInteger(
    body,
    "maxAttempts",
    DEFAULT_MAX_ATTEMPTS,
  );
  const outcome = await callOwner(ctx.env, [queue], (shard) =>
    shard.enqueueItem(
      { queue, value, delayMs, maxAttempts },
      idempotencyKey,
      ctx.client,
    ),
  );
  return jsonResponse(
    outcome.replayed ? 200 : 201,
    { queue, id: outcome.id },
    replayHeaders(outcome.replayed),
  );
}

async function postClaim(
  ctx: RequestContext,
  queue: string,
): Promise<Response> {
  const idempotencyKey = await keyedWriteKey(ctx);
  const body = await readJsonObject(ctx.request);
  const max = optionalInteger(body, "max", 1);
  const visibilityMs = optionalInteger(
    body,
    "visibilityTimeoutMs",
    DEFAULT_VISIBILITY_MS,
  );
  const items = await callOwner(ctx.env, [queue], (shard) =>
    shard.claimItems({ queue, visibilityMs, max }, idempotencyKey, ctx.client),
  );
  return jsonResponse(200, { queue, items: items.map(claimedJson) });
}

async function postAck(
  ctx: RequestContext,
  queue: string,
  id: number,
): Promise<Response> {
  const idempotencyKey = await keyedWriteKey(ctx);
  const body = await readJsonObject(ctx.request);
  const claimToken = requiredInteger(body, "claimToken");
  const outcome = await callOwner(ctx.env, [queue], (shard) =>
    shard.ackItem({ queue, id, claimToken }, idempotencyKey),
  );
  return jsonResponse(
    200,
    { queue, id, acked: true },
    replayHeaders(outcome.replayed),
  );
}

async function postReleaseItem(
  ctx: RequestContext,
  queue: string,
  id: number,
): Promise<Response> {
  const idempotencyKey = await keyedWriteKey(ctx);
  const body = await readJsonObject(ctx.request);
  const claimToken = requiredInteger(body, "claimToken");
  const delayMs = optionalInteger(body, "delayMs", 0);
  const outcome = await callOwner(ctx.env, [queue], (shard) =>
    shard.releaseItem({ queue, id, claimToken, delayMs }, idempotencyKey),
  );
  return jsonResponse(
    200,
    { queue, id, dead: outcome.dead, visibleAt: outcome.visibleAt },
    replayHeaders(outcome.replayed),
  );
}

async function postExtend(
  ctx: RequestContext,
  queue: string,
  id: number,
): Promise<Response> {
  const idempotencyKey = await keyedWriteKey(ctx);
  const body = await readJsonObject(ctx.request);
  const claimToken = requiredInteger(body, "claimToken");
  const visibilityMs = requiredInteger(body, "visibilityTimeoutMs");
  const outcome = await callOwner(ctx.env, [queue], (shard) =>
    shard.extendClaim(
      { queue, id, claimToken, visibilityMs },
      idempotencyKey,
      ctx.client,
    ),
  );
  return jsonResponse(
    200,
    { queue, id, claimExpiresAt: outcome.claimExpiresAt },
    replayHeaders(outcome.replayed),
  );
}

async function getDead(ctx: RequestContext, queue: string): Promise<Response> {
  const params = ctx.url.searchParams;
  const number = (name: string, fallback: number): number => {
    const raw = params.get(name);
    if (raw === null) {
      return fallback;
    }
    if (!/^\d{1,15}$/.test(raw)) {
      throw invalid(`${name} must be a non-negative integer`);
    }
    return Number(raw);
  };
  const after = number("after", 0);
  const limit = number("limit", DEFAULT_DEAD_PAGE);
  if (limit < 1 || limit > MAX_DEAD_PAGE) {
    throw invalid(`limit must be between 1 and ${MAX_DEAD_PAGE}`);
  }
  const page = await callOwner(ctx.env, [queue], (shard) =>
    shard.listDead({ queue, after, limit }),
  );
  return jsonResponse(200, {
    queue,
    items: page.items.map(deadJson),
    next: page.next,
  });
}

async function postRequeue(
  ctx: RequestContext,
  queue: string,
  id: number,
): Promise<Response> {
  const outcome = await callOwner(ctx.env, [queue], (shard) =>
    shard.requeueDead({ queue, id }, ctx.client),
  );
  return jsonResponse(200, { queue, id, requeued: outcome.requeued });
}

async function deleteDeadItem(
  ctx: RequestContext,
  queue: string,
  id: number,
): Promise<Response> {
  const outcome = await callOwner(ctx.env, [queue], (shard) =>
    shard.deleteDead({ queue, id }, ctx.client),
  );
  return jsonResponse(200, { queue, id, deleted: outcome.deleted });
}

/**
 * Routes a path below /queues: segments are the queue name, then what of
 * it. Returns null when nothing matches.
 */
export function handleQueues(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response | null {
  const [queue, part, rawId, action, ...rest] = segments;
  if (queue === undefined || rest.length > 0) {
    return null;
  }
  validateKey(queue);
  requireKeys(ctx, [queue]);
  if (part === undefined) {
    return dispatch(ctx, { GET: () => getQueueStats(ctx, queue) });
  }
  if (rawId === undefined) {
    switch (part) {
      case "items":
        return dispatch(ctx, { POST: () => postEnqueue(ctx, queue) });
      case "claim":
        return dispatch(ctx, { POST: () => postClaim(ctx, queue) });
      case "dead":
        return dispatch(ctx, { GET: () => getDead(ctx, queue) });
      default:
        return null;
    }
  }
  const id = validateItemId(rawId);
  if (part === "items") {
    switch (action) {
      case "ack":
        return dispatch(ctx, { POST: () => postAck(ctx, queue, id) });
      case "release":
        return dispatch(ctx, { POST: () => postReleaseItem(ctx, queue, id) });
      case "extend":
        return dispatch(ctx, { POST: () => postExtend(ctx, queue, id) });
      default:
        return null;
    }
  }
  if (part === "dead") {
    if (action === undefined) {
      return dispatch(ctx, { DELETE: () => deleteDeadItem(ctx, queue, id) });
    }
    if (action === "requeue") {
      return dispatch(ctx, { POST: () => postRequeue(ctx, queue, id) });
    }
  }
  return null;
}
