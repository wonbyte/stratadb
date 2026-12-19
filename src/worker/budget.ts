/**
 * Enforcing a client's budget (`policy.budget`, clients.ts) on the request
 * path: reserving a write or a transfer's amount in the client's Budget
 * object (src/budget/budget.ts) before the request is routed, and giving
 * it back when the request is known to have done nothing.
 *
 * A child token (delegation.ts) is counted twice: against its parent's
 * budget and, when it has one, its own. A write's count in its client's
 * budget is reserved with the write's admission by the client's gate
 * (worker/gate.ts), in the same call; a transfer's amount here. A budget
 * fails closed: if its Budget object cannot be reached, the request is
 * refused, 503 `unavailable`, before it is routed (THREAT-MODEL.md, I34).
 */

import { sha256Hex } from "../core/digest";
import { DomainError, RetryLaterError } from "../core/errors";
import { errorFields, log } from "../core/log";
import { withRetry } from "../core/retry";
import {
  budgetFor,
  budgetName,
  type BudgetKind,
  type Usage,
} from "../budget/budget";
import type { BudgetPolicy } from "./clients";
import type { RequestContext } from "./http";

/** One reservation made, to give back if the request did nothing. */
export interface HeldBudget {
  readonly name: string;
  readonly kind: BudgetKind;
  readonly windowStart: number;
  readonly amount: number;
  readonly ref?: string;
}

function limitOf(budget: BudgetPolicy | null, kind: BudgetKind): number | null {
  if (budget === null) {
    return null;
  }
  return kind === "transfer"
    ? budget.transferMinorPerDay
    : budget.writesPerHour;
}

/** The Budget objects that count `kind` for this caller, with their limits. */
function countersOf(
  ctx: RequestContext,
  kind: BudgetKind,
): { readonly name: string; readonly limit: number }[] {
  const counters: { name: string; limit: number }[] = [];
  const parent = limitOf(ctx.policy.budget, kind);
  if (parent !== null) {
    counters.push({ name: budgetName(ctx.client), limit: parent });
  }
  const child =
    ctx.delegation === null ? null : limitOf(ctx.delegation.budget, kind);
  if (ctx.delegation !== null && child !== null) {
    counters.push({
      name: budgetName(ctx.client, ctx.delegation.id),
      limit: child,
    });
  }
  return counters;
}

/** Whether this caller has a budget for `kind` at all. */
export function hasBudget(ctx: RequestContext, kind: BudgetKind): boolean {
  return countersOf(ctx, kind).length > 0;
}

/**
 * Reserves `amount` of `kind` in every budget that counts it. A transfer
 * names its id (`ref`): its reservation is idempotent, so a retry of the
 * transfer is not counted twice in a window, and is retried itself; a
 * write's is not, and is sent once.
 * @returns what was newly counted, to give back with `releaseBudget`.
 * @throws RetryLaterError `budget_exceeded` (429, Retry-After until the
 *   window resets) when a budget is used up; DomainError `unavailable`
 *   when a Budget object cannot be reached (fail closed).
 */
export async function reserveBudget(
  ctx: RequestContext,
  kind: BudgetKind,
  amount: number,
  ref?: string,
): Promise<HeldBudget[]> {
  return reserveIn(ctx, countersOf(ctx, kind), kind, amount, ref);
}

/**
 * Reserves `amount` of `kind` in a minted token's own budget only, when
 * it has one: its client's write budget is reserved by the client's gate,
 * with the admission of the write (worker/gate.ts `admitWrite`).
 * @throws as reserveBudget.
 */
export async function reserveTokenBudget(
  ctx: RequestContext,
  kind: BudgetKind,
  amount: number,
): Promise<HeldBudget[]> {
  const own =
    ctx.delegation === null ? null : limitOf(ctx.delegation.budget, kind);
  if (ctx.delegation === null || own === null) {
    return [];
  }
  return reserveIn(
    ctx,
    [{ name: budgetName(ctx.client, ctx.delegation.id), limit: own }],
    kind,
    amount,
  );
}

/**
 * The `ref` a transfer's reservation is counted under: its id with what
 * it moves. The ledger remembers a transfer id per account, so the same
 * id between other accounts, or for another amount, is another transfer:
 * under the id alone it would ride, uncounted, on the first one's count.
 */
export async function transferBudgetRef(transfer: {
  readonly transferId: string;
  readonly fromAccount: string;
  readonly toAccount: string;
  readonly amount: number;
}): Promise<string> {
  const digest = await sha256Hex(
    JSON.stringify([
      transfer.transferId,
      transfer.fromAccount,
      transfer.toAccount,
      transfer.amount,
    ]),
  );
  return `t:${digest}`;
}

async function reserveIn(
  ctx: RequestContext,
  counters: readonly { readonly name: string; readonly limit: number }[],
  kind: BudgetKind,
  amount: number,
  ref?: string,
): Promise<HeldBudget[]> {
  const held: HeldBudget[] = [];
  for (const counter of counters) {
    let reservation;
    try {
      const asked = {
        kind,
        limit: counter.limit,
        amount,
        ...(ref === undefined ? {} : { ref }),
      };
      const stub = budgetFor(ctx.env, counter.name);
      // semguard: -typescript/no-await-in-loop -- the parent's budget, then the child's: a refusal by the first spares the second
      reservation = await (ref === undefined
        ? stub.reserve(asked)
        : withRetry(() => stub.reserve(asked)));
    } catch (error) {
      // semguard: -typescript/no-await-in-loop -- gives back what the earlier counters took, then fails closed
      await releaseBudget(ctx, held);
      log("warn", "budget unavailable", {
        requestId: ctx.requestId,
        ...errorFields(error),
      });
      throw new DomainError(
        "unavailable",
        "this client's budget could not be checked, so nothing was done; retry later",
      );
    }
    if (!reservation.granted) {
      // semguard: -typescript/no-await-in-loop -- gives back what the earlier counters took, then refuses
      await releaseBudget(ctx, held);
      const what =
        kind === "transfer"
          ? "transfers may move out no more today (UTC)"
          : "may make no more writes this hour (UTC)";
      throw new RetryLaterError(
        "budget_exceeded",
        `this ${counter.name.includes("/") ? "token" : "client"}'s budget is used up: it ${what}; it resets at ${new Date(reservation.resetAt).toISOString()}`,
        (reservation.resetAt - Date.now()) / 1_000,
      );
    }
    if (reservation.counted) {
      held.push({
        name: counter.name,
        kind,
        windowStart: reservation.windowStart,
        amount,
        ...(ref === undefined ? {} : { ref }),
      });
    }
  }
  return held;
}

/**
 * Gives back reservations of a request that did nothing. Best effort: a
 * failure leaves them counted, which errs on the side of the budget.
 */
export async function releaseBudget(
  ctx: RequestContext,
  held: readonly HeldBudget[],
): Promise<void> {
  await Promise.all(
    held.map(async (one) => {
      try {
        await budgetFor(ctx.env, one.name).release({
          kind: one.kind,
          windowStart: one.windowStart,
          amount: one.amount,
          ...(one.ref === undefined ? {} : { ref: one.ref }),
        });
      } catch (error) {
        log("warn", "budget not given back", {
          requestId: ctx.requestId,
          ...errorFields(error),
        });
      }
    }),
  );
}

/** One budget as `GET /whoami` shows it. */
export interface BudgetView {
  readonly limit: number;
  /** null when the Budget object could not be read. */
  readonly used: number | null;
  readonly remaining: number | null;
  readonly resetAt: number | null;
}

/**
 * Where one Budget object's budget stands, per kind its policy limits;
 * null for no budget. A kind whose object could not be read shows null
 * figures. Read-only (`usage`).
 */
export async function budgetView(
  env: Cloudflare.Env,
  budget: BudgetPolicy | null,
  name: string,
): Promise<Partial<Record<BudgetKind, BudgetView>> | null> {
  if (budget === null) {
    return null;
  }
  const kinds = (["transfer", "write"] as const).filter(
    (kind) => limitOf(budget, kind) !== null,
  );
  let usage: Usage[] | null = null;
  try {
    usage = await withRetry(() => budgetFor(env, name).usage(kinds));
  } catch {
    usage = null;
  }
  const views: Partial<Record<BudgetKind, BudgetView>> = {};
  for (const kind of kinds) {
    const limit = limitOf(budget, kind) ?? 0;
    const now = usage?.find((one) => one.kind === kind);
    views[kind] = {
      limit,
      used: now?.used ?? null,
      remaining: now === undefined ? null : Math.max(0, limit - now.used),
      resetAt: now?.resetAt ?? null,
    };
  }
  return views;
}

/**
 * Where the caller's budgets stand: its client's and, for a child token
 * with a budget of its own, the token's. Null for no budget.
 */
export async function budgetViews(ctx: RequestContext): Promise<{
  readonly client: Partial<Record<BudgetKind, BudgetView>> | null;
  readonly token: Partial<Record<BudgetKind, BudgetView>> | null;
}> {
  const [client, token] = await Promise.all([
    budgetView(ctx.env, ctx.policy.budget, budgetName(ctx.client)),
    ctx.delegation === null
      ? Promise.resolve(null)
      : budgetView(
          ctx.env,
          ctx.delegation.budget,
          budgetName(ctx.client, ctx.delegation.id),
        ),
  ]);
  return { client, token };
}
