/**
 * Child tokens, minted by a client for its sub-agents (worker/delegation.ts).
 *
 *   POST   /tokens        mint one: { label?, ttlSeconds?, scope?, budget? }
 *                        -> its token, once (201)
 *   GET    /tokens        the caller's live child tokens (never a token)
 *   DELETE /tokens/<id>   revoke one (204, idempotent)
 *
 * Only a client token, or an OIDC token, of a client whose policy allows
 * delegation may use them; a child token or an OAuth access token may not
 * (no chains). Nothing
 * here reaches a Durable Object: the records are in Workers KV.
 */

import { log } from "../core/log";
import {
  listChildren,
  MAX_MINT_BODY_BYTES,
  mintChild,
  requireDelegation,
  requireMintingCredential,
  revokeChild,
  validateChildId,
} from "../worker/delegation";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "../worker/http";

/** The token is in this response only; it is not stored and not logged. */
async function postToken(ctx: RequestContext): Promise<Response> {
  requireDelegation(ctx.delegation, ctx.policy, ctx.auth);
  requireMintingCredential(ctx.auth);
  const body = await readJsonObject(ctx.request, MAX_MINT_BODY_BYTES);
  const minted = await mintChild(
    ctx.env,
    {
      name: ctx.client,
      scope: ctx.scope,
      policy: ctx.policy,
      id: ctx.clientId ?? null,
      createdAt: ctx.clientCreatedAt ?? null,
    },
    body,
  );
  const tokenId: string = minted.id;
  const client: string = ctx.client;
  log("info", "child token minted", {
    requestId: ctx.requestId,
    client,
    tokenId,
  });
  return jsonResponse(201, minted);
}

async function getTokens(ctx: RequestContext): Promise<Response> {
  requireDelegation(ctx.delegation, ctx.policy, ctx.auth);
  return jsonResponse(200, {
    tokens: await listChildren(
      ctx.env,
      ctx.client,
      ctx.clientId === null ||
        ctx.clientId === undefined ||
        ctx.clientCreatedAt === null ||
        ctx.clientCreatedAt === undefined
        ? null
        : { id: ctx.clientId, createdAt: ctx.clientCreatedAt },
    ),
  });
}

async function deleteToken(ctx: RequestContext, id: string): Promise<Response> {
  requireDelegation(ctx.delegation, ctx.policy, ctx.auth);
  await revokeChild(ctx.env, ctx.client, id);
  const tokenId: string = id;
  const client: string = ctx.client;
  log("info", "child token revoked", {
    requestId: ctx.requestId,
    client,
    tokenId,
  });
  return new Response(null, { status: 204 });
}

/** Routes /tokens and /tokens/<id>; null when neither matches. */
export function handleTokens(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response | null {
  if (segments.length === 0) {
    return dispatch(ctx, { GET: getTokens, POST: postToken });
  }
  if (segments.length !== 1) {
    return null;
  }
  const id = validateChildId(segments[0] ?? "");
  return dispatch(ctx, { DELETE: () => deleteToken(ctx, id) });
}
