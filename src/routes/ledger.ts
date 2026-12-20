/**
 * Ledger routes.
 *
 *   PUT  /ledger/accounts/<id>           create an account (idempotent)
 *   GET  /ledger/accounts/<id>           read an account
 *   GET  /ledger/accounts/<id>/entries   page through an account's history
 *   POST /ledger/transfers               move money (Idempotency-Key header);
 *                                        202 when it waits for approval
 *   GET  /ledger/transfers/<id>          where a coordinated transfer stands
 */

import {
  IDEMPOTENCY_KEY_HEADER,
  requireAccounts,
  requireLedger,
  requireTransferId,
} from "../worker/scope";
import { DEFAULT_CLIENT, needsApproval } from "../worker/clients";
import {
  coordinatorFor,
  nextAttempt,
  type ProposeOutcome,
} from "../coordinator/coordinator";
import {
  releaseBudget,
  reserveBudget,
  transferBudgetRef,
} from "../worker/budget";
import { isDryRun } from "../worker/dry-run";
import {
  DomainError,
  type ErrorCode,
  unwrap,
  type Result,
} from "../core/errors";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "../worker/http";
import {
  ACCOUNT_KINDS,
  DEFAULT_ENTRY_PAGE_SIZE,
  MAX_ENTRY_PAGE_SIZE,
  type AccountKind,
  type TransferOutcome,
  type TransferRequest,
  type TransferTiming,
} from "../ledger/ledger";
import { withRetry } from "../core/retry";
import { callOwner, callSharedOwner, NOT_COLOCATED } from "../cluster/router";
import { validateAmount, validateId } from "../core/validation";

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
  // A system account may go negative: opening one mints money.
  requireLedger(ctx, kind === "system" ? "system" : "write");
  requireAccounts(ctx, [accountId]);
  if (isDryRun(ctx.request)) {
    const rehearsed = await callOwner(ctx.env, [accountId], (shard) =>
      shard.dryRunCreateAccount(accountId, kind, ctx.client),
    );
    return jsonResponse(200, {
      dryRun: true,
      outcome: rehearsed.created ? "created" : "existed",
      account: rehearsed.account,
    });
  }
  const outcome = await callOwner(ctx.env, [accountId], (shard) =>
    shard.createAccount(accountId, kind, ctx.client),
  );
  return jsonResponse(outcome.created ? 201 : 200, outcome.account);
}

async function getAccount(
  ctx: RequestContext,
  accountId: string,
): Promise<Response> {
  requireLedger(ctx, "read");
  requireAccounts(ctx, [accountId]);
  const account = await callOwner(ctx.env, [accountId], (shard) =>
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
  requireLedger(ctx, "read");
  requireAccounts(ctx, [accountId]);
  const after = integerParam(ctx.url, "after", 0);
  const limit = integerParam(ctx.url, "limit", DEFAULT_ENTRY_PAGE_SIZE);
  if (limit < 1 || limit > MAX_ENTRY_PAGE_SIZE) {
    throw new DomainError(
      "invalid_request",
      `limit must be between 1 and ${MAX_ENTRY_PAGE_SIZE}`,
    );
  }
  const page = await callOwner(ctx.env, [accountId], (shard) =>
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
 * Whether the RPC that answered a transfer was sent more than once. A
 * replay it answers may then be of this request's own first send, which
 * committed and lost its answer: not an earlier request's, counted then.
 */
interface Sends {
  retried: boolean;
}

/**
 * The fast path: when both accounts live on one shard, the transfer is a
 * single local transaction there. Returns null when that is not possible
 * and the coordinator must run it:
 *  - the accounts are on different shards; or
 *  - the shard reports the same transfer id already in flight through the
 *    coordinator (the accounts were on different shards when it started,
 *    and a rebalance has since brought them together).
 */
async function transferOnOneShard(
  ctx: RequestContext,
  transfer: TransferRequest,
  sends: Sends,
): Promise<TransferOutcome | null> {
  let sent = 0;
  try {
    const outcome = await callSharedOwner(
      ctx.env,
      [transfer.fromAccount, transfer.toAccount],
      (shard) => {
        sent += 1;
        return shard.transfer(transfer, ctx.requestId, ctx.client);
      },
    );
    if (outcome === NOT_COLOCATED) {
      return null;
    }
    sends.retried = sent > 1;
    return outcome;
  } catch (error) {
    if (error instanceof DomainError && error.code === "transfer_in_progress") {
      return null;
    }
    throw error;
  }
}

/**
 * The general path: two-phase commit, run by the Coordinator Durable Object
 * named after the transfer id. `run` is idempotent, so it goes through the
 * shared retry policy like every other call.
 */
async function transferAcrossShards(
  ctx: RequestContext,
  transfer: TransferRequest,
  sends: Sends,
): Promise<TransferOutcome> {
  return unwrap(
    await withRetry(
      // Awaiting inside an async function with a declared return type
      // collapses the union of promise types the RPC stub produces.
      async (attempt): Promise<Result<TransferOutcome>> => {
        sends.retried = attempt > 1;
        return await coordinatorFor(ctx.env, transfer.transferId).run(
          transfer,
          ctx.requestId,
          ctx.client,
        );
      },
    ),
  );
}

/**
 * A system account can go negative, so a transfer out of one creates
 * money: that needs ledger access "system", like opening one (putAccount).
 * An account's kind never changes once it exists, so checking it before
 * the transfer cannot race with the transfer.
 * @throws DomainError `forbidden` when a token below "system" debits a
 *   system account; `account_not_found` when the account does not exist.
 */
export async function requireSystemToDebitSystem(
  ctx: RequestContext,
  fromAccount: string,
): Promise<void> {
  if (ctx.scope.ledger === "system") {
    return;
  }
  const from = await callOwner(ctx.env, [fromAccount], (shard) =>
    shard.getAccount(fromAccount),
  );
  if (from.kind === "system") {
    throw new DomainError(
      "forbidden",
      "this token may not transfer out of a system account: that creates money, which needs ledger access system",
    );
  }
}

/**
 * Failures after which a transfer certainly moved nothing: its budget
 * reservation is given back. Any other (unavailable, internal,
 * transfer_in_progress) may still move money, and keeps it.
 */
const NOTHING_MOVED: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "invalid_request",
  "forbidden",
  "account_not_found",
  "insufficient_funds",
  "balance_limit_exceeded",
  "idempotency_conflict",
  "approval_refused",
]);

/**
 * Answers 201 when the transfer was committed by this request and 200 with
 * `Idempotent-Replayed: true` when it had already been committed by an
 * earlier request with the same key. The body is identical in both cases.
 *
 * A transfer the client's policy holds for approval (clients.ts
 * `needsApproval`) is proposed to its coordinator instead, and answers 202
 * `{ status: "pending_approval", approvalId, transferId, expiresAt }`
 * while it waits: its money held, nothing moved. A client with a spend
 * budget reserves the amount first (worker/budget.ts).
 */
async function postTransfer(ctx: RequestContext): Promise<Response> {
  requireLedger(ctx, "write");
  const transfer = await parseTransferRequest(ctx.request);
  // Only the account debited must be the token's own. Money may be sent to
  // any account, as a payment to another application's customer would be;
  // reading that account still needs it in scope.
  requireAccounts(ctx, [transfer.fromAccount]);
  requireTransferId(ctx, transfer.transferId);
  await requireSystemToDebitSystem(ctx, transfer.fromAccount);
  if (isDryRun(ctx.request)) {
    // Nothing is reserved, proposed or moved: a dry run spends no budget.
    return dryRunResponse(ctx, transfer);
  }
  const held = await reserveBudget(
    ctx,
    "transfer",
    transfer.amount,
    await transferBudgetRef(transfer),
  );
  const sends: Sends = { retried: false };
  let response: Response;
  try {
    response = await executeTransfer(ctx, transfer, sends);
  } catch (error) {
    if (error instanceof DomainError && NOTHING_MOVED.has(error.code)) {
      await releaseBudget(ctx, held);
    }
    throw error;
  }
  if (response.headers.get(REPLAYED_HEADER) === "true" && !sends.retried) {
    // Moved by an earlier request: counted then, if in this window. A
    // replay after a send of this request's own was lost keeps its count.
    await releaseBudget(ctx, held);
  }
  return response;
}

/** Runs, or proposes, a transfer whose scope and budget are checked. */
async function executeTransfer(
  ctx: RequestContext,
  transfer: TransferRequest,
  sends: Sends,
): Promise<Response> {
  const approval = needsApproval(
    ctx.policy,
    transfer.fromAccount,
    transfer.amount,
  );
  if (approval !== null) {
    const outcome = unwrap(
      await withRetry(async (attempt): Promise<Result<ProposeOutcome>> => {
        sends.retried = attempt > 1;
        return await coordinatorFor(ctx.env, transfer.transferId).propose(
          transfer,
          ctx.requestId,
          { client: ctx.client, ttlMs: approval.ttlSeconds * 1_000 },
        );
      }),
    );
    if (outcome.status === "pending_approval") {
      return jsonResponse(202, outcome);
    }
    return outcome.replayed
      ? jsonResponse(200, outcome.transfer, { [REPLAYED_HEADER]: "true" })
      : jsonResponse(201, outcome.transfer);
  }
  const startedAt = Date.now();
  const local = await transferOnOneShard(ctx, transfer, sends);
  const outcome = local ?? (await transferAcrossShards(ctx, transfer, sends));
  // Where the transfer ran says whether two accounts share a shard, and
  // the coordinator's timings describe the cluster: only the deployment's
  // own API_TOKEN (the load test, an operator) is told.
  const headers: Record<string, string> =
    ctx.client === DEFAULT_CLIENT
      ? {
          [SERVER_TIMING_HEADER]: serverTiming(
            local === null ? "2pc" : "local",
            Date.now() - startedAt,
            outcome.timing,
          ),
        }
      : {};
  return outcome.replayed
    ? jsonResponse(200, outcome.transfer, {
        ...headers,
        [REPLAYED_HEADER]: "true",
      })
    : jsonResponse(201, outcome.transfer, headers);
}

/**
 * Answers a dry run of a transfer. A transfer the client's policy would
 * hold for approval is checked as any other (its accounts, balances and
 * limits) and reported `would_pend_approval`: nothing is proposed to a
 * coordinator, nothing is held, and no budget is reserved.
 */
async function dryRunResponse(
  ctx: RequestContext,
  transfer: TransferRequest,
): Promise<Response> {
  const rehearsed = await dryRunTransfer(ctx, transfer);
  const outcome =
    rehearsed === "committed" &&
    needsApproval(ctx.policy, transfer.fromAccount, transfer.amount) !== null
      ? "would_pend_approval"
      : rehearsed;
  return jsonResponse(200, { dryRun: true, outcome, transfer });
}

/**
 * A dry run of a transfer: what `postTransfer` would answer, moving
 * nothing. Two accounts of one shard are rehearsed there whole
 * (`dryRunTransfer`, the single-shard path's own code, rolled back);
 * accounts of two shards each have their leg's prepare rehearsed on its
 * own shard (`dryRunPrepareTransfer`), with no coordinator, no hold and
 * no two-phase commit: a check of each account as it is, not a
 * reservation, so a transfer sent next may still be refused (the money
 * spent meanwhile). A transfer id in flight through a coordinator is
 * checked the same way, leg by leg.
 * @returns "committed" when the transfer would move the money now,
 *   "would_replay" when it was already applied (a retry).
 * @throws DomainError what the transfer would be refused with.
 */
async function dryRunTransfer(
  ctx: RequestContext,
  transfer: TransferRequest,
): Promise<"committed" | "would_replay"> {
  try {
    const local = await callSharedOwner(
      ctx.env,
      [transfer.fromAccount, transfer.toAccount],
      (shard) => shard.dryRunTransfer(transfer, ctx.client),
    );
    if (local !== NOT_COLOCATED) {
      return local.replayed ? "would_replay" : "committed";
    }
  } catch (error) {
    if (!(
      error instanceof DomainError && error.code === "transfer_in_progress"
    )) {
      throw error;
    }
  }
  const attempt = nextAttempt(0);
  const legs = [
    {
      transferId: transfer.transferId,
      accountId: transfer.fromAccount,
      counterparty: transfer.toAccount,
      amount: -transfer.amount,
      attempt,
      by: ctx.client,
    },
    {
      transferId: transfer.transferId,
      accountId: transfer.toAccount,
      counterparty: transfer.fromAccount,
      amount: transfer.amount,
      attempt,
      by: ctx.client,
    },
  ];
  const outcomes = await Promise.all(
    legs.map((leg) =>
      callOwner(ctx.env, [leg.accountId], (shard) =>
        shard.dryRunPrepareTransfer(leg),
      ),
    ),
  );
  return outcomes.every((outcome) => outcome === "applied")
    ? "would_replay"
    : "committed";
}

/** Response header: where a transfer spent its time (API_TOKEN only). */
const SERVER_TIMING_HEADER = "server-timing";

/**
 * A Server-Timing value: the path the transfer took ("local" on one shard,
 * "2pc" through a coordinator) and its total time, plus the coordinator's
 * phases. `transfer` minus their sum is time spent reaching the
 * coordinator, including creating it.
 */
function serverTiming(
  path: "local" | "2pc",
  totalMs: number,
  timing: TransferTiming | undefined,
): string {
  const parts = [`transfer;desc="${path}";dur=${totalMs}`];
  if (timing !== undefined) {
    parts.push(
      `begin;dur=${timing.beginMs}`,
      `prepare;dur=${timing.prepareMs}`,
      `finish;dur=${timing.finishMs}`,
    );
  }
  return parts.join(", ");
}

/**
 * GET /ledger/transfers/<id>: where a transfer run by a coordinator
 * stands: one waiting for approval above all, and for a day after it is
 * decided. A transfer run on one shard leaves no record there: 404, and
 * sending it again with the same id answers its outcome.
 */
async function getTransfer(
  ctx: RequestContext,
  transferId: string,
): Promise<Response> {
  requireLedger(ctx, "read");
  requireTransferId(ctx, transferId);
  const status = await withRetry(
    async () =>
      // semguard: -ledger-account-scope -- requireTransferId above keeps the id within the token's account prefixes; the record's debited account is checked below
      await coordinatorFor(ctx.env, transferId).transferStatus(transferId),
  );
  if (status === null) {
    throw new DomainError(
      "not_found",
      "no coordinated transfer with that id is known now: one run on a single shard, or decided more than a day ago, leaves no record; send it again with the same Idempotency-Key to learn its outcome",
    );
  }
  // Its debited account must be the token's, as for sending it.
  requireAccounts(ctx, [status.fromAccount]);
  return jsonResponse(200, status);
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
  if (collection === "transfers" && id !== undefined && child === undefined) {
    validateId(id, "transferId");
    return dispatch(ctx, { GET: () => getTransfer(ctx, id) });
  }
  if (id === undefined) {
    return null;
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
