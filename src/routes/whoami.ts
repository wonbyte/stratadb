/**
 * GET /whoami: what the calling credential may do, so that a client (an
 * AI agent above all) can find out before it tries, instead of learning
 * from 403s. It reads the request's own identity, scope and policy, the
 * runtime configuration and its client's Budget object
 * (src/budget/budget.ts): its budget's counters, and whether it is
 * suspended (which a suspended client may still ask here): no other
 * Durable Object, no cache or R2 object.
 *
 * Like every data route it is authenticated, by any data credential
 * (`API_TOKEN`, a client token, a token a client minted, a Workers OIDC
 * token); the admin token
 * opens only /admin and is refused here (THREAT-MODEL.md, I2). It holds
 * no secret: never a token or its hash, only the caller's own name and
 * scope, which its operator gave it.
 */

import { loadConfig } from "../core/config";
import { SERVER_FEATURES, SERVER_VERSION } from "../core/version";
import {
  MAX_BATCH_KEYS,
  MAX_ID_BYTES,
  MAX_KEY_BYTES,
  MAX_TRANSFER_MINOR,
  MAX_VALUE_BYTES,
} from "../core/validation";
import { MAX_ENTRY_PAGE_SIZE } from "../ledger/ledger";
import {
  MAX_CHANGES_LIMIT,
  MAX_READ_KEYS,
  MAX_SCAN_LIMIT,
  MAX_TXN_READS,
  MAX_TXN_WRITES,
} from "../kv/kv";
import { MAX_LARGE_VALUE_BYTES } from "../kv/large-values";
import { MAX_TTL_SECONDS } from "./kv";
import { dispatch, jsonResponse, type RequestContext } from "../worker/http";
import { budgetViews } from "../worker/budget";
import { suspensionOfCaller } from "../worker/gate";

/**
 * The limits a request is checked against, from where each is defined.
 * docs/api.md, "Who am I", names each field.
 */
export const LIMITS = {
  /** Longest key, in UTF-8 bytes. */
  maxKeyBytes: MAX_KEY_BYTES,
  /** Largest value stored inline, and a transaction's largest value. */
  maxValueBytes: MAX_VALUE_BYTES,
  /** Largest value `PUT /kv/<key>` takes (above maxValueBytes: in R2). */
  maxLargeValueBytes: MAX_LARGE_VALUE_BYTES,
  /** Longest time-to-live, in seconds. */
  maxTtlSeconds: MAX_TTL_SECONDS,
  /** Most keys one `POST /batch/get` names. */
  maxBatchKeys: MAX_BATCH_KEYS,
  /** Most keys one `POST /transactions/read` names. */
  maxReadKeys: MAX_READ_KEYS,
  /** Most keys one commit reads, and writes. */
  maxCommitReads: MAX_TXN_READS,
  maxCommitWrites: MAX_TXN_WRITES,
  /** Largest `limit` of a listing, and of a page of the change feed. */
  maxListLimit: MAX_SCAN_LIMIT,
  maxChangesLimit: MAX_CHANGES_LIMIT,
  /** Longest account id, transfer id or `Idempotency-Key`, in bytes. */
  maxIdBytes: MAX_ID_BYTES,
  /** Largest amount one transfer moves, in minor units. */
  maxTransferMinor: MAX_TRANSFER_MINOR,
  /** Largest page of ledger entries. */
  maxEntryPageSize: MAX_ENTRY_PAGE_SIZE,
} as const;

/** GET /whoami. */
async function whoami(ctx: RequestContext): Promise<Response> {
  const [config, budget, suspended] = await Promise.all([
    loadConfig(ctx.env),
    budgetViews(ctx),
    suspensionOfCaller(ctx),
  ]);
  return jsonResponse(200, {
    client: ctx.client,
    auth: ctx.auth,
    // The scope as enforced (ClientScope, clients.ts): keys, ledger,
    // accounts and readOnly, each filled in.
    scope: ctx.scope,
    // The operator's guard rails (ClientPolicy): approvals, budget and
    // delegation; for a child token, its parent's, delegating nothing.
    policy: ctx.policy,
    // Where each budget stands now: the client's, and a child token's own.
    budget,
    // For a child token (delegation.ts): its parent, id, label and expiry.
    delegatedFrom: ctx.delegation === null ? null : ctx.client,
    token:
      ctx.delegation === null
        ? null
        : {
            id: ctx.delegation.id,
            label: ctx.delegation.label,
            expiresAt: ctx.delegation.expiresAt,
            budget: ctx.delegation.budget,
          },
    expiresAt: ctx.delegation?.expiresAt ?? null,
    limits: LIMITS,
    readOnly: config.readOnly,
    // Since when an operator suspended this client (every other request
    // of it is refused, 403 `client_suspended`), or null; never the
    // operator's reason.
    suspended,
    // What this server is and serves (src/core/version.ts), so that a
    // client can tell before it calls a route an older server lacks.
    serverVersion: SERVER_VERSION,
    features: SERVER_FEATURES,
  });
}

/** Routes /whoami. */
export function handleWhoami(
  ctx: RequestContext,
): Promise<Response> | Response {
  return dispatch(ctx, { GET: whoami });
}
