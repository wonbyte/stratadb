/**
 * Ledger routes.
 *
 *   PUT  /ledger/accounts/<id>           create an account (idempotent)
 *   GET  /ledger/accounts/<id>           read an account
 *   GET  /ledger/accounts/<id>/entries   page through an account's history
 *   POST /ledger/transfers               move money (Idempotency-Key header)
 *   GET  /ledger/transfers/<id>          read a committed transfer
 */

import { DomainError } from "./errors";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "./http";
import {
  ACCOUNT_KINDS,
  DEFAULT_ENTRY_PAGE_SIZE,
  type AccountKind,
  type TransferRequest,
} from "./ledger";
import { callShard, SINGLE_SHARD_NAME } from "./shard-client";
import { validateAmount, validateId } from "./validation";

/** Request header carrying the client-chosen transfer id. */
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";

/** Response header set to "true" when a transfer was a replayed retry. */
export const REPLAYED_HEADER = "idempotent-replayed";

function parseKind(value: unknown): AccountKind {
  if (value === undefined) {
    return "user";
  }
  const kind = ACCOUNT_KINDS.find((candidate) => candidate === value);
  if (kind === undefined) {
    throw new DomainError(
      "invalid_request",
      `kind must be one of: ${ACCOUNT_KINDS.join(", ")}`,
    );
  }
  return kind;
}

async function putAccount(
  ctx: RequestContext,
  accountId: string,
): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  const kind = parseKind(body["kind"]);
  const outcome = await callShard(ctx.env, SINGLE_SHARD_NAME, (shard) =>
    shard.createAccount(accountId, kind),
  );
  return jsonResponse(outcome.created ? 201 : 200, outcome.account);
}

async function getAccount(
  ctx: RequestContext,
  accountId: string,
): Promise<Response> {
  const account = await callShard(ctx.env, SINGLE_SHARD_NAME, (shard) =>
    shard.getAccount(accountId),
  );
  return jsonResponse(200, account);
}

/** Parses an optional non-negative integer query parameter. */
function integerParam(url: URL, name: string, defaultValue: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) {
    return defaultValue;
  }
  if (!/^\d{1,15}$/.test(raw)) {
    throw new DomainError(
      "invalid_request",
      `${name} must be a non-negative integer`,
    );
  }
  return Number(raw);
}

async function getEntries(
  ctx: RequestContext,
  accountId: string,
): Promise<Response> {
  const after = integerParam(ctx.url, "after", 0);
  const limit = integerParam(ctx.url, "limit", DEFAULT_ENTRY_PAGE_SIZE);
  const page = await callShard(ctx.env, SINGLE_SHARD_NAME, (shard) =>
    shard.listEntries(accountId, after, limit),
  );
  return jsonResponse(200, page);
}

/** Builds a validated transfer request from the header and JSON body. */
async function parseTransferRequest(
  request: Request,
): Promise<TransferRequest> {
  const transferId = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (transferId === null) {
    throw new DomainError(
      "invalid_request",
      "the Idempotency-Key header is required",
    );
  }
  validateId(transferId, "Idempotency-Key");
  const body = await readJsonObject(request);
  const { fromAccount, toAccount, amount } = body;
  validateId(fromAccount, "fromAccount");
  validateId(toAccount, "toAccount");
  validateAmount(amount);
  return { transferId, fromAccount, toAccount, amount };
}

/**
 * Answers 201 when the transfer was committed by this request and 200 with
 * `Idempotent-Replayed: true` when it had already been committed by an
 * earlier request with the same key. The body is identical in both cases.
 */
async function postTransfer(ctx: RequestContext): Promise<Response> {
  const transferRequest = await parseTransferRequest(ctx.request);
  const outcome = await callShard(ctx.env, SINGLE_SHARD_NAME, (shard) =>
    shard.transfer(transferRequest, ctx.requestId),
  );
  return outcome.replayed
    ? jsonResponse(200, outcome.transfer, { [REPLAYED_HEADER]: "true" })
    : jsonResponse(201, outcome.transfer);
}

async function getTransfer(
  ctx: RequestContext,
  transferId: string,
): Promise<Response> {
  const transfer = await callShard(ctx.env, SINGLE_SHARD_NAME, (shard) =>
    shard.getTransfer(transferId),
  );
  return jsonResponse(200, transfer);
}

/**
 * Routes a path below /ledger. `segments` are the decoded path segments
 * after "ledger". Returns null when no ledger route matches.
 */
export function handleLedger(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response | null {
  const [collection, id, child, ...rest] = segments;
  if (rest.length > 0) {
    return null;
  }
  if (collection === "transfers" && id === undefined) {
    return dispatch(ctx, { POST: postTransfer });
  }
  if (id === undefined) {
    return null;
  }
  if (collection === "transfers" && child === undefined) {
    validateId(id, "transferId");
    return dispatch(ctx, { GET: () => getTransfer(ctx, id) });
  }
  if (collection !== "accounts") {
    return null;
  }
  validateId(id, "accountId");
  if (child === undefined) {
    return dispatch(ctx, {
      GET: () => getAccount(ctx, id),
      PUT: () => putAccount(ctx, id),
    });
  }
  if (child === "entries") {
    return dispatch(ctx, { GET: () => getEntries(ctx, id) });
  }
  return null;
}
