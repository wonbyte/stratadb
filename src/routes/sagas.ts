/**
 * Sagas: a plan of key-value commits and ledger transfers, each with its
 * compensation, run by the server to its end (coordinator/sagas.ts).
 *
 *   POST /sagas                 start one (Idempotency-Key required)
 *                               -> 201 { id, status, steps, ... }
 *   GET  /sagas?status=         the caller's client's sagas (100 at most)
 *   GET  /sagas/<id>            where one stands, step by step
 *   POST /sagas/<id>/cancel     stop it and compensate what it applied
 *
 * A body is `{ steps, ttlSeconds? }`. Each step is one of
 *
 *   { "kv": { "writes": [...], "reads": [...] }, "compensation": ... }
 *   { "transfer": { "transferId", "fromAccount", "toAccount", "amount" },
 *     "compensation": ... }
 *
 * `writes` are a commit's (`{key, value, ttl?}` or `{key, delete: true}`),
 * `reads` its conditions (`{key, version}`), where a version may also be
 * `{ "step": n }`: the version step n (an earlier key-value step writing
 * that key) left. A key-value step's compensation is, by default,
 * "restore" (its keys put back as they were, unless written since); or a
 * key-value commit of its own (`{ "kv": {...} }`). A transfer step's is a
 * transfer back (`{ "transfer": { "transferId" } }`: the reverse of the
 * step unless it names other accounts or amount), which it must name. The
 * last step may have `"none"`: once it is applied, the saga is complete.
 *
 * Every check a write route makes, before anything is recorded: the
 * token's scope over every key, account and transfer id of every step and
 * compensation (as their own routes check them), key prefixes the client
 * reserves for review refused (`changeset_required`: a saga is not a way
 * around a change set), values against their schemas, system accounts
 * debited only with ledger "system", every commit's keys in one part of
 * a slot. Each transfer that the client's policy holds for approval waits
 * for it inside the saga. Budgets: the request counts one write, each
 * further key-value step one more, and every transfer (and compensating
 * transfer) its amount, reserved now so that no step or compensation is
 * stopped half-way by a budget; the amounts of transfers that never ran
 * are given back when the saga ends. A dry run checks all of it and
 * records nothing. Branches have no sagas: a saga writes live keys.
 */

import { bindingOf } from "../core/client-id";
import { sha256Hex } from "../core/digest";
import {
  DomainError,
  type ErrorCode,
  unwrap,
  type Result,
} from "../core/errors";
import { withRetry } from "../core/retry";
import { requireWholeParts } from "../cluster/router";
import {
  coordinatorOfSaga,
  sagaCoordinatorFor,
} from "../coordinator/coordinator";
import {
  DEFAULT_SAGA_TTL_SECONDS,
  MAX_SAGA_STEPS,
  MAX_SAGA_TTL_SECONDS,
  MIN_SAGA_TTL_SECONDS,
  validateSagaId,
  type KvAction,
  type SagaAction,
  type SagaCompensation,
  type SagaRead,
  type SagaReservation,
  SAGA_STATE_PATTERN,
  SAGA_STATES,
  sagaStateOf,
  type SagaStepPlan,
  type SagaView,
  type SagaWrite,
  type TransferAction,
} from "../coordinator/sagas";
import { keysOf, MAX_TXN_READS, MAX_TXN_WRITES } from "../kv/kv";
import type { TransferRequest } from "../ledger/ledger";
import {
  isObject,
  validateAmount,
  validateId,
  validateKey,
  validateValue,
} from "../core/validation";
import { DEFAULT_CLIENT, needsApproval } from "../worker/clients";
import {
  releaseBudget,
  reserveBudget,
  transferBudgetRef,
  type HeldBudget,
} from "../worker/budget";
import { isDryRun } from "../worker/dry-run";
import { factsOf } from "../worker/gate";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "../worker/http";
import {
  requireValidValues,
  withSchemaWarnings,
  type KeyViolation,
} from "../worker/schemas";
import {
  requireAccounts,
  requiredIdempotencyKey,
  requireDirectWrites,
  requireKeys,
  requireLedger,
  requireTransferId,
} from "../worker/scope";
import { dryRunAnswer } from "./kv";
import { REPLAYED_HEADER, requireSystemToDebitSystem } from "./ledger";
import { parseWrite, valuesOf } from "./transactions";

/** The largest saga body read, in bytes (every value of every step). */
export const MAX_SAGA_BODY_BYTES = 256 * 1024;

const MILLISECONDS_PER_SECOND = 1_000;

type Values = ReturnType<typeof valuesOf>;

function invalid(reason: string): DomainError {
  return new DomainError("invalid_request", reason);
}

/**
 * A saga item's fields: only `allowed`, or `invalid_request` naming
 * where; and never `branch` (a saga writes live keys only), refused with
 * its own reason.
 */
function onlySagaFields(
  item: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): void {
  if ("branch" in item) {
    throw invalid(
      "a saga writes live keys only: branches have no sagas (propose a branch as a change set instead)",
    );
  }
  const extra = Object.keys(item).filter((name) => !allowed.includes(name));
  if (extra.length > 0) {
    throw invalid(`${where} takes only ${allowed.join(", ")}`);
  }
}

/** A version a condition names: a number, null, or `{ step }`. */
function parseVersion(raw: unknown, limit: number): SagaRead["version"] {
  if (raw === null) {
    return null;
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1) {
    return raw;
  }
  if (isObject(raw)) {
    onlySagaFields(raw, ["step"], "a version naming a step");
    const step = raw["step"];
    if (
      typeof step === "number" &&
      Number.isSafeInteger(step) &&
      step >= 0 &&
      step < limit
    ) {
      return { step };
    }
    throw invalid(
      "a version { step } names an earlier step (its index, from 0)",
    );
  }
  throw invalid(
    "a read version is a positive integer, null for an absent key, or { step } for the version an earlier step left",
  );
}

/**
 * A key-value commit of a step (`limit`: the first step index its
 * conditions may not name).
 */
function parseKv(
  raw: unknown,
  limit: number,
  now: number,
): { readonly action: KvAction; readonly values: Values } {
  if (!isObject(raw)) {
    throw invalid("kv is an object with writes and reads");
  }
  onlySagaFields(raw, ["writes", "reads"], "kv");
  const writes = raw["writes"];
  const reads = raw["reads"] ?? [];
  if (
    !Array.isArray(writes) ||
    writes.length === 0 ||
    writes.length > MAX_TXN_WRITES
  ) {
    throw invalid(
      `kv.writes must be an array of 1 to ${MAX_TXN_WRITES} writes`,
    );
  }
  if (!Array.isArray(reads) || reads.length > MAX_TXN_READS) {
    throw invalid(
      `kv.reads must be an array of at most ${MAX_TXN_READS} reads`,
    );
  }
  const parsed = writes.map((item) => {
    if (isObject(item)) {
      onlySagaFields(item, ["key", "value", "ttl", "delete"], "a write");
    }
    return parseWrite(item, now);
  });
  const sagaWrites: SagaWrite[] = parsed.map(({ write, ttlMs }) => {
    validateKey(write.key);
    if (write.value !== null) {
      validateValue(write.value);
    }
    return { key: write.key, value: write.value, ttlMs };
  });
  if (
    new Set(sagaWrites.map((write) => write.key)).size !== sagaWrites.length
  ) {
    throw invalid("a step may write each key only once");
  }
  const sagaReads: SagaRead[] = reads.map((item: unknown) => {
    if (!isObject(item)) {
      throw invalid("every read is an object { key, version }");
    }
    onlySagaFields(item, ["key", "version"], "a read");
    const key = item["key"];
    if (typeof key !== "string") {
      throw invalid("every read needs a string key");
    }
    validateKey(key);
    return { key, version: parseVersion(item["version"], limit) };
  });
  if (new Set(sagaReads.map((read) => read.key)).size !== sagaReads.length) {
    throw invalid("a step may name each key in reads only once");
  }
  return {
    action: { kind: "kv", reads: sagaReads, writes: sagaWrites },
    values: valuesOf(parsed.map(({ write }) => write)),
  };
}

/** A transfer, with what a compensation leaves out taken from `reverse`. */
function parseTransfer(
  raw: unknown,
  reverse: TransferRequest | null,
): TransferRequest {
  if (!isObject(raw)) {
    throw invalid("transfer is an object");
  }
  onlySagaFields(
    raw,
    ["transferId", "fromAccount", "toAccount", "amount"],
    "transfer",
  );
  const transferId = raw["transferId"];
  const fromAccount = raw["fromAccount"] ?? reverse?.toAccount;
  const toAccount = raw["toAccount"] ?? reverse?.fromAccount;
  const amount = raw["amount"] ?? reverse?.amount;
  validateId(transferId, "transferId");
  validateId(fromAccount, "fromAccount");
  validateId(toAccount, "toAccount");
  validateAmount(amount);
  return { transferId, fromAccount, toAccount, amount };
}

/** What parsing a saga gives: its steps, and the values to check. */
interface ParsedSaga {
  readonly steps: SagaStepPlan[];
  readonly ttlSeconds: number;
  readonly values: Values;
}

function parseSaga(
  ctx: RequestContext,
  body: Record<string, unknown>,
): ParsedSaga {
  onlySagaFields(body, ["steps", "ttlSeconds"], "a saga");
  const { steps, ttlSeconds } = body;
  if (
    !Array.isArray(steps) ||
    steps.length === 0 ||
    steps.length > MAX_SAGA_STEPS
  ) {
    throw invalid(`steps must be an array of 1 to ${MAX_SAGA_STEPS} steps`);
  }
  const ttl = ttlSeconds ?? DEFAULT_SAGA_TTL_SECONDS;
  if (
    typeof ttl !== "number" ||
    !Number.isSafeInteger(ttl) ||
    ttl < MIN_SAGA_TTL_SECONDS ||
    ttl > MAX_SAGA_TTL_SECONDS
  ) {
    throw invalid(
      `ttlSeconds must be an integer from ${MIN_SAGA_TTL_SECONDS} to ${MAX_SAGA_TTL_SECONDS}`,
    );
  }
  const now = Date.now();
  const values: Values = [];
  const plans: SagaStepPlan[] = steps.map((raw: unknown, index) => {
    if (!isObject(raw)) {
      throw invalid("every step is an object");
    }
    onlySagaFields(raw, ["kv", "transfer", "compensation"], "a step");
    const compensation = raw["compensation"];
    if (compensation === "none" && index !== steps.length - 1) {
      throw invalid(
        'only the last step may have compensation "none": every other must be undoable',
      );
    }
    if ((raw["kv"] === undefined) === (raw["transfer"] === undefined)) {
      throw invalid("a step is either kv or transfer");
    }
    if (raw["kv"] !== undefined) {
      const kv = parseKv(raw["kv"], index, now);
      values.push(...kv.values);
      return {
        action: kv.action,
        compensation: parseCompensation(
          ctx,
          compensation,
          index,
          null,
          now,
          values,
        ),
      };
    }
    const transfer = parseTransfer(raw["transfer"], null);
    if (compensation === undefined) {
      throw invalid(
        'a transfer step needs a compensation: { "transfer": { "transferId": "<a new id>" } } sends it back (or "none" on the last step)',
      );
    }
    return {
      action: transferAction(ctx, transfer),
      compensation: parseCompensation(
        ctx,
        compensation,
        index,
        transfer,
        now,
        values,
      ),
    };
  });
  checkSteps(plans);
  return { steps: plans, ttlSeconds: ttl, values };
}

/** A transfer step, with whether the client's policy holds it. */
function transferAction(
  ctx: RequestContext,
  transfer: TransferRequest,
): TransferAction {
  const approval = needsApproval(
    ctx.policy,
    transfer.fromAccount,
    transfer.amount,
  );
  return {
    kind: "transfer",
    transfer,
    approvalTtlMs:
      approval === null ? null : approval.ttlSeconds * MILLISECONDS_PER_SECOND,
  };
}

function parseCompensation(
  ctx: RequestContext,
  raw: unknown,
  index: number,
  transfer: TransferRequest | null,
  now: number,
  values: Values,
): SagaCompensation {
  if (raw === "none") {
    return { kind: "none" };
  }
  if (raw === undefined || raw === "restore") {
    if (transfer !== null) {
      throw invalid("a transfer cannot be restored: name a transfer back");
    }
    return { kind: "restore" };
  }
  if (!isObject(raw)) {
    throw invalid(
      'a compensation is "restore", "none", { "kv": {...} } or { "transfer": {...} }',
    );
  }
  onlySagaFields(raw, ["kv", "transfer"], "a compensation");
  if ((raw["kv"] === undefined) === (raw["transfer"] === undefined)) {
    throw invalid("a compensation is either kv or transfer");
  }
  if (raw["kv"] !== undefined) {
    // Its conditions may name its own step too.
    const kv = parseKv(raw["kv"], index + 1, now);
    values.push(...kv.values);
    return kv.action;
  }
  return transferAction(ctx, parseTransfer(raw["transfer"], transfer));
}

/**
 * Checks across steps: a `{ step }` condition names a key-value step
 * that writes the key; transfer ids are each used once.
 */
function checkSteps(steps: readonly SagaStepPlan[]): void {
  const writes = (index: number, key: string): boolean => {
    const action = steps[index]?.action;
    return (
      action?.kind === "kv" && action.writes.some((write) => write.key === key)
    );
  };
  const ids: string[] = [];
  for (const action of actionsOf(steps)) {
    if (action.kind === "transfer") {
      ids.push(action.transfer.transferId);
      continue;
    }
    for (const read of action.reads) {
      if (
        read.version !== null &&
        typeof read.version === "object" &&
        !writes(read.version.step, read.key)
      ) {
        throw invalid(
          "a version { step } must name a key-value step that writes that key",
        );
      }
    }
  }
  if (new Set(ids).size !== ids.length) {
    throw invalid("each transfer of a saga needs a transfer id of its own");
  }
}

/** Every action of a saga: its steps' and their compensations'. */
function actionsOf(steps: readonly SagaStepPlan[]): SagaAction[] {
  return steps.flatMap((step) =>
    step.compensation.kind === "kv" || step.compensation.kind === "transfer"
      ? [step.action, step.compensation]
      : [step.action],
  );
}

/** A key-value action's keys (written, then read). */
function kvKeys(action: SagaAction): string[] {
  return action.kind === "kv" ? keysOf(action) : [];
}

/**
 * A saga started with a minted token goes forward only while the token
 * stands, and is compensated once it expires: one that would run past
 * the token's end is refused, so that an agent's saga is not undone by
 * a clock it chose.
 * @throws DomainError `invalid_request`.
 */
function requireTokenOutlivesSaga(
  ctx: RequestContext,
  ttlSeconds: number,
): void {
  const delegation = ctx.delegation;
  if (delegation === null) {
    return;
  }
  const left = Math.floor((delegation.expiresAt - Date.now()) / 1_000);
  if (ttlSeconds > left) {
    throw invalid(
      `ttlSeconds runs past this minted token's expiry (${Math.max(left, 0)} seconds from now): give the saga a shorter ttlSeconds, or start it with a token that lives longer`,
    );
  }
}

/** The checks that read: placements, system accounts, schemas. */
async function requireSagaData(
  ctx: RequestContext,
  parsed: ParsedSaga,
): Promise<KeyViolation[]> {
  for (const action of actionsOf(parsed.steps)) {
    if (action.kind === "kv") {
      // semguard: -typescript/no-await-in-loop -- the map is read once and cached: each commit's keys must lie in one part of a slot
      await requireWholeParts(ctx.env, kvKeys(action));
    } else {
      // semguard: -typescript/no-await-in-loop -- at most a saga's transfers, one account read each, refused at the first
      await requireSystemToDebitSystem(ctx, action.transfer.fromAccount);
    }
  }
  return requireValidValues(ctx, parsed.values);
}

/** Each step's kind and compensation, for a dry run. */
function planOf(steps: readonly SagaStepPlan[]): Record<string, unknown>[] {
  return steps.map((step, index) => ({
    index,
    kind: step.action.kind,
    compensation: step.compensation.kind,
    ...(step.action.kind === "transfer"
      ? { wouldPendApproval: step.action.approvalTtlMs !== null }
      : {}),
    ...(step.compensation.kind === "transfer"
      ? {
          compensationWouldPendApproval:
            step.compensation.approvalTtlMs !== null,
        }
      : {}),
  }));
}

/**
 * Reserves the saga's budget: one write per key-value step beyond the
 * request's own, and every transfer's amount (its compensation's too),
 * each counted once per transfer (its id, accounts and amount). What it reserved, to give back if
 * the saga is not started.
 */
async function reserveSagaBudget(
  ctx: RequestContext,
  steps: readonly SagaStepPlan[],
): Promise<{ held: HeldBudget[]; reservations: SagaReservation[] }> {
  const held: HeldBudget[] = [];
  const reservations: SagaReservation[] = [];
  const transfers = steps.flatMap((step, index) =>
    (
      [
        ["action", step.action],
        ["compensation", step.compensation],
      ] as const
    ).flatMap(([part, action]) =>
      action.kind === "transfer"
        ? [{ step: index, part, transfer: action.transfer }]
        : [],
    ),
  );
  try {
    const kvSteps = steps.filter((step) => step.action.kind === "kv").length;
    if (kvSteps > 1) {
      held.push(...(await reserveBudget(ctx, "write", kvSteps - 1)));
    }
    for (const { step, part, transfer } of transfers) {
      // semguard: -typescript/no-await-in-loop -- one reservation per transfer; a refusal gives back the ones before it
      const counted = await reserveBudget(
        ctx,
        "transfer",
        transfer.amount,
        // semguard: -typescript/no-await-in-loop -- a digest, for the reservation after it
        await transferBudgetRef(transfer),
      );
      held.push(...counted);
      reservations.push(
        ...counted.map((one) => ({
          name: one.name,
          kind: one.kind,
          windowStart: one.windowStart,
          amount: one.amount,
          ...(one.ref === undefined ? {} : { ref: one.ref }),
          step,
          part,
        })),
      );
    }
  } catch (error) {
    await releaseBudget(ctx, held);
    throw error;
  }
  return { held, reservations };
}

/** Refusals after which nothing of the saga was recorded. */
const NOT_STARTED: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "invalid_request",
  "idempotency_conflict",
  "rate_limited",
  "forbidden",
  "not_found",
]);

async function postSaga(ctx: RequestContext): Promise<Response> {
  const idempotencyKey = await requiredIdempotencyKey(ctx);
  const parsed = parseSaga(
    ctx,
    await readJsonObject(ctx.request, MAX_SAGA_BODY_BYTES),
  );
  // The token's scope over everything the saga would do, as each step's
  // own route checks it, and the client's reserved prefixes; here, where
  // the rules see it before the coordinator is reached (I72).
  const actions = actionsOf(parsed.steps);
  requireKeys(ctx, actions.flatMap(kvKeys));
  // A restore writes its step's keys again; an explicit compensation its
  // own. No key under a prefix reserved for review is written either way.
  requireDirectWrites(
    ctx,
    actions.flatMap((action) =>
      action.kind === "kv" ? action.writes.map((write) => write.key) : [],
    ),
  );
  const transfers = actions.flatMap((action) =>
    action.kind === "transfer" ? [action.transfer] : [],
  );
  if (transfers.length > 0) {
    requireLedger(ctx, "write");
  }
  for (const transfer of transfers) {
    // Only the account debited must be the token's (routes/ledger.ts).
    requireAccounts(ctx, [transfer.fromAccount]);
    requireTransferId(ctx, transfer.transferId);
  }
  requireTokenOutlivesSaga(ctx, parsed.ttlSeconds);
  const warnings = await requireSagaData(ctx, parsed);
  if (isDryRun(ctx.request)) {
    // Nothing recorded, reserved or run: a check of the plan and scopes.
    return withSchemaWarnings(
      dryRunAnswer({ outcome: "would_run", steps: planOf(parsed.steps) }),
      warnings,
    );
  }
  // The record the request authenticated with: a saga is bound to that
  // client, not to one created again under its name since.
  const clientId = ctx.clientId ?? null;
  const clientCreatedAt = ctx.clientCreatedAt ?? null;
  if (ctx.client !== DEFAULT_CLIENT && clientId === null) {
    throw new DomainError("forbidden", "this client no longer exists");
  }
  const fingerprint = await sha256Hex(
    JSON.stringify(["saga", parsed.ttlSeconds, parsed.steps]),
  );
  const { held, reservations } = await reserveSagaBudget(ctx, parsed.steps);
  let outcome: { saga: SagaView; replayed: boolean };
  // A replay answered to a second send may be of this request's own first
  // send, which started the saga and lost its answer: its count stands.
  let retried = false;
  try {
    outcome = unwrap(
      await withRetry(
        async (
          attempt,
        ): Promise<Result<{ saga: SagaView; replayed: boolean }>> => {
          retried = attempt > 1;
          return await sagaCoordinatorFor(ctx.env, ctx.client).startSaga(
            {
              client: ctx.client,
              idempotencyKey,
              fingerprint,
              ttlMs: parsed.ttlSeconds * MILLISECONDS_PER_SECOND,
              steps: parsed.steps,
              credential: {
                clientId,
                clientCreatedAt,
                tokenId: ctx.delegation?.id ?? null,
                grantId: ctx.grantId ?? null,
                secretFingerprint: ctx.secretFingerprint ?? null,
              },
              facts: factsOf(ctx),
              reservations,
            },
            ctx.requestId,
          );
        },
      ),
    );
  } catch (error) {
    if (error instanceof DomainError && NOT_STARTED.has(error.code)) {
      await releaseBudget(ctx, held);
    }
    throw error;
  }
  if (outcome.replayed && !retried) {
    // Counted when it was started, if in this window.
    await releaseBudget(ctx, held);
  }
  return withSchemaWarnings(
    jsonResponse(
      outcome.replayed ? 200 : 201,
      answerOf(outcome.saga),
      outcome.replayed ? { [REPLAYED_HEADER]: "true" } : {},
    ),
    warnings,
  );
}

/** A saga as the data routes answer it: `status` for its state. */
export function answerOf(saga: SagaView): Record<string, unknown> {
  const { state, ...rest } = saga;
  return { ...rest, status: state };
}

/**
 * The keys and debited accounts of a saga's steps and of their
 * compensations must be the token's: a minted token of the same client
 * may have a narrower scope, and the view names every one of them. A
 * saga with transfers (its own or compensating ones) shows their
 * accounts and amounts, which takes ledger read scope, as reading the
 * ledger does (I72).
 * @throws DomainError `forbidden`.
 */
function requireSagaView(ctx: RequestContext, saga: SagaView): void {
  requireKeys(
    ctx,
    saga.steps.flatMap((step) => [
      ...(step.keys ?? []),
      ...(step.compensationKeys ?? []),
    ]),
  );
  const transfers = saga.steps.flatMap((step) => [
    ...(step.transfer === undefined ? [] : [step.transfer]),
    ...(step.compensationTransfer === undefined
      ? []
      : [step.compensationTransfer]),
  ]);
  if (transfers.length > 0) {
    requireLedger(ctx, "read");
  }
  requireAccounts(
    ctx,
    transfers.map((transfer) => transfer.fromAccount),
  );
}

/**
 * A cancel writes the compensations: their keys and debited accounts
 * must be the token's too, as they were the submitting token's.
 */
function requireSagaCancel(ctx: RequestContext, saga: SagaView): void {
  requireKeys(
    ctx,
    saga.steps.flatMap((step) => step.compensationKeys ?? []),
  );
  const transfers = saga.steps.flatMap((step) =>
    step.compensationTransfer === undefined ? [] : [step.compensationTransfer],
  );
  if (transfers.length > 0) {
    requireLedger(ctx, "write");
  }
  requireAccounts(
    ctx,
    transfers.map((transfer) => transfer.fromAccount),
  );
}

/** Whether the token may see the whole saga (requireSagaView). */
function inScope(ctx: RequestContext, saga: SagaView): boolean {
  try {
    requireSagaView(ctx, saga);
    return true;
  } catch {
    return false;
  }
}

/**
 * The caller's own saga, within the token's scope; or 404, as one that
 * does not exist, so that a narrower token learns nothing of a saga it
 * may not see (not even that it exists), as another client does not.
 */
async function ownSaga(ctx: RequestContext, id: string): Promise<SagaView> {
  const saga = await withRetry(
    async (): Promise<SagaView | null> =>
      // semguard: -scoped-data-routes -- which keys and accounts to check are the saga's own, known only once it is read; the coordinator answers only the caller's own client's saga, and the token's scope is checked below, before anything is answered
      await coordinatorOfSaga(ctx.env, id).sagaStatus(
        id,
        ctx.client,
        bindingOf(ctx.clientId, ctx.clientCreatedAt),
      ),
  );
  if (saga === null || !inScope(ctx, saga)) {
    throw new DomainError("not_found", "no such saga");
  }
  return saga;
}

/** GET /sagas/<id>: kept while it runs and for a day after it ends. */
async function getSaga(ctx: RequestContext, id: string): Promise<Response> {
  return jsonResponse(200, answerOf(await ownSaga(ctx, id)));
}

/** GET /sagas?status=: the caller's client's, those its token may see. */
async function listSagas(ctx: RequestContext): Promise<Response> {
  const raw = ctx.url.searchParams.get("status");
  if (raw !== null && !SAGA_STATE_PATTERN.test(raw)) {
    throw invalid(`status must be one of: ${SAGA_STATES.join(", ")}`);
  }
  const state = sagaStateOf(raw);
  const sagas = await withRetry(
    async (): Promise<SagaView[]> =>
      // semguard: -scoped-data-routes -- which keys and accounts to check are each saga's own, known only once read; the coordinator answers only the caller's own client's sagas, and each is kept only if the token's scope covers it (inScope)
      await sagaCoordinatorFor(ctx.env, ctx.client).listSagas(
        ctx.client,
        state,
        bindingOf(ctx.clientId, ctx.clientCreatedAt),
      ),
  );
  return jsonResponse(200, {
    sagas: sagas.filter((saga) => inScope(ctx, saga)).map(answerOf),
  });
}

/**
 * POST /sagas/<id>/cancel: the caller's own running saga stops going
 * forward and compensates what it applied (once a step in doubt, or one
 * waiting for an approval, is resolved). Answers where it stands;
 * `cancelled: false` when it was not running (or was cancelled already).
 */
async function cancelSaga(ctx: RequestContext, id: string): Promise<Response> {
  requireSagaCancel(ctx, await ownSaga(ctx, id));
  const outcome = unwrap(
    await withRetry(
      async (): Promise<Result<{ cancelled: boolean; saga: SagaView }>> =>
        // semguard: -scoped-data-routes -- ownSaga above checked that the saga is the caller's client's and within the token's scope (404 otherwise), and requireSagaCancel the compensations' write scope; the coordinator refuses another client's
        await coordinatorOfSaga(ctx.env, id).cancelSaga(
          id,
          ctx.client,
          ctx.requestId,
          bindingOf(ctx.clientId, ctx.clientCreatedAt),
        ),
    ),
  );
  return jsonResponse(200, {
    cancelled: outcome.cancelled,
    ...answerOf(outcome.saga),
  });
}

/** Handles /sagas, /sagas/<id> and /sagas/<id>/cancel. */
export function handleSagas(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response | null {
  if (segments.length === 0) {
    return dispatch(ctx, { GET: listSagas, POST: postSaga });
  }
  const [first, action, ...rest] = segments;
  if (first === undefined || rest.length > 0) {
    return null;
  }
  const id = validateSagaId(first);
  if (action === undefined) {
    return dispatch(ctx, { GET: () => getSaga(ctx, id) });
  }
  if (action === "cancel") {
    return dispatch(ctx, { POST: () => cancelSaga(ctx, id) });
  }
  return null;
}
