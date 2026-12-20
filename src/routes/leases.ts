/**
 * Leases: locks with fencing tokens (kv/leases.ts).
 *
 *   GET  /leases/<name>           the lease's state
 *   POST /leases/<name>/acquire   { holder, ttlMs } -> a new fencing token
 *   POST /leases/<name>/renew     { token, ttlMs }
 *   POST /leases/<name>/release   { token }
 *
 * A lease name is a key: validated as one, checked against the token's
 * key prefixes, and living in that key's slot. A write that must not
 * land once its writer lost the lease carries the fence header
 * (`x-stratadb-fence: <name>=<token>`, the name percent-encoded), which
 * the shard checks in the write's own transaction; the lease must share
 * the written keys' {hash tag}.
 */

import { requireKeys } from "../worker/scope";
import { DomainError } from "../core/errors";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "../worker/http";
import { callOwner } from "../cluster/router";
import { validateId, validateKey } from "../core/validation";
import { notColocated, type Fence } from "../kv/leases";
import { slotOf } from "../slots/partition";
import { REPLAYED_HEADER } from "./ledger";
import { optionalIdempotencyKey } from "../worker/scope";

/** Request header of a fenced write: `<percent-encoded name>=<token>`. */
export const FENCE_HEADER = "x-stratadb-fence";

const FENCE_PATTERN = /^([^=\s]{1,4096})=([1-9]\d{0,15})$/;

function invalid(reason: string): DomainError {
  return new DomainError("invalid_request", reason);
}

/**
 * The fence a write carries, or null. Checks the lease name like a key and
 * against the token's key prefixes (a fence names a lease the token may
 * use), and that it shares `slot`, the write's.
 * @throws DomainError `invalid_request` for a malformed header,
 *   `forbidden` for a lease outside the token's scope,
 *   `keys_not_colocated` for a lease in another slot.
 */
export function fenceOf(
  ctx: RequestContext,
  slot: number | null,
): Fence | null {
  const raw = ctx.request.headers.get(FENCE_HEADER);
  if (raw === null) {
    return null;
  }
  const match = FENCE_PATTERN.exec(raw.trim());
  if (match === null) {
    throw invalid(
      `${FENCE_HEADER} must be <lease name, percent-encoded>=<fencing token>`,
    );
  }
  let name: string;
  try {
    name = decodeURIComponent(match[1] ?? "");
  } catch {
    throw invalid(
      `${FENCE_HEADER} has a lease name that is not valid percent-encoding`,
    );
  }
  validateKey(name);
  const token = Number(match[2]);
  if (!Number.isSafeInteger(token)) {
    throw invalid("a fencing token is a positive integer");
  }
  requireKeys(ctx, [name]);
  if (slot === null || slotOf(name) !== slot) {
    throw notColocated();
  }
  return { name, fencingToken: token };
}

function integerField(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw invalid(`${field} must be an integer`);
  }
  return value;
}

function grantJson(grant: {
  readonly name: string;
  readonly holder: string;
  readonly token: number;
  readonly expiresAt: number;
}): Record<string, unknown> {
  return {
    name: grant.name,
    holder: grant.holder,
    token: grant.token,
    expiresAt: grant.expiresAt,
  };
}

async function getLeaseState(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const state = await callOwner(ctx.env, [name], (shard) =>
    shard.getLease(name),
  );
  return jsonResponse(200, state);
}

async function postAcquire(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const idempotencyKey = await optionalIdempotencyKey(ctx);
  const body = await readJsonObject(ctx.request);
  const holder = body["holder"];
  validateId(holder, "holder");
  const ttlMs = integerField(body, "ttlMs");
  const grant = await callOwner(ctx.env, [name], (shard) =>
    shard.acquireLease({ name, holder, ttlMs }, idempotencyKey, ctx.client),
  );
  return jsonResponse(
    200,
    grantJson(grant),
    grant.replayed ? { [REPLAYED_HEADER]: "true" } : {},
  );
}

async function postRenew(ctx: RequestContext, name: string): Promise<Response> {
  const idempotencyKey = await optionalIdempotencyKey(ctx);
  const body = await readJsonObject(ctx.request);
  const token = integerField(body, "token");
  const ttlMs = integerField(body, "ttlMs");
  const grant = await callOwner(ctx.env, [name], (shard) =>
    shard.renewLease(
      { name, fencingToken: token, ttlMs },
      idempotencyKey,
      ctx.client,
    ),
  );
  return jsonResponse(
    200,
    grantJson(grant),
    grant.replayed ? { [REPLAYED_HEADER]: "true" } : {},
  );
}

async function postRelease(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const idempotencyKey = await optionalIdempotencyKey(ctx);
  const body = await readJsonObject(ctx.request);
  const token = integerField(body, "token");
  const outcome = await callOwner(ctx.env, [name], (shard) =>
    shard.releaseLease(
      { name, fencingToken: token },
      idempotencyKey,
      ctx.client,
    ),
  );
  return jsonResponse(
    200,
    { name, released: true },
    outcome.replayed ? { [REPLAYED_HEADER]: "true" } : {},
  );
}

/**
 * Routes a path below /leases: segments are the lease name, then an
 * action for POST. Returns null when nothing matches.
 */
export function handleLeases(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response | null {
  const [name, action, ...rest] = segments;
  if (name === undefined || rest.length > 0) {
    return null;
  }
  validateKey(name);
  requireKeys(ctx, [name]);
  if (action === undefined) {
    return dispatch(ctx, { GET: () => getLeaseState(ctx, name) });
  }
  switch (action) {
    case "acquire":
      return dispatch(ctx, { POST: () => postAcquire(ctx, name) });
    case "renew":
      return dispatch(ctx, { POST: () => postRenew(ctx, name) });
    case "release":
      return dispatch(ctx, { POST: () => postRelease(ctx, name) });
    default:
      return null;
  }
}
