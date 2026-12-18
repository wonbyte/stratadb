/**
 * The kill switch and the activity log on the request path: every request
 * of a named client passes its client's gate, kept in the client's Budget
 * object (src/budget/gate.ts).
 *
 * Writes. Each write of a named client (every request but a read; a dry
 * run is a read) is admitted by its client's object before it is routed
 * (`admitWrite`): one RPC that refuses it if the client is suspended,
 * counts it against the client's write budget if it has one, and takes a
 * ticket. So a suspension is seen by the next write, everywhere, with no
 * cache in between; and since `suspend` waits for the tickets of writes
 * admitted before it, no write lands after it answers `drained: true`
 * (THREAT-MODEL.md, I45). The gate fails closed: if the object cannot be
 * reached, the write is refused, 503 `unavailable`, nothing done. When
 * the write has its answer, the ticket is ended with it (`finishWrite`,
 * after the response, through `waitUntil`): that is the activity entry.
 *
 * Reads. A read asks the object at most once per `SUSPENSION_CACHE_MS`
 * per client and isolate (`refuseSuspended`): so a suspended client's
 * reads stop within that time of the suspension (at once in the isolate
 * that refused one of its writes since). It fails closed too. A
 * suspension of writes only (`scope: "writes"`) lets reads through; one
 * with an end (`until`) stops nothing once it has passed, here or in the
 * object.
 *
 * Who passes it: every client but the shared `API_TOKEN` ("default"), which
 * cannot be suspended (rotate the secret instead) and whose requests are
 * not recorded, so that the shared token's writes are not ordered through
 * one object. A minted token passes its client's gate; an OAuth access
 * token and a Workers OIDC token too: they act as their client.
 */

import { budgetFor, budgetName, type Budget } from "../budget/budget";
import {
  MAX_ACTIVITY_PAGE,
  MAX_SUSPEND_REASON_LENGTH,
  MAX_SUSPENSION_MS,
  stands,
  type ActivityFacts,
  type ActivityFilter,
  type ActivityPage,
  type Suspension,
  type SuspensionScope,
  type SuspensionTerms,
  type SuspendOutcome,
} from "../budget/gate";
import { DomainError, RetryLaterError, type ErrorCode } from "../core/errors";
import { errorFields, log, logRef } from "../core/log";
import { routeNameOf } from "../core/observability";
import {
  OverloadedError,
  RetriesExhaustedError,
  withRetry,
} from "../core/retry";
import { validateId } from "../core/validation";
import { ADMIN_CLIENT, DEFAULT_CLIENT } from "./clients";
import { clientRequestIdOf, STATUS_BY_CODE, type RequestContext } from "./http";
import type { HeldBudget } from "./budget";

/** How long an isolate trusts its client's last suspension answer, for reads. */
export const SUSPENSION_CACHE_MS = 10_000;
/** Most clients one isolate remembers the answer for. */
const MAX_CACHED = 1_000;

const IDEMPOTENCY_HEADER = "idempotency-key";

/** What a caller is told of its client's suspension: never the reason. */
export interface SuspensionView {
  readonly since: number;
  readonly until: number | null;
  readonly scope: SuspensionScope;
}

/** Per-isolate answers: a client's suspension (null: none), and till when trusted. */
const answers = new Map<
  string,
  { readonly suspension: SuspensionView | null; readonly fresh: number }
>();

function remember(name: string, suspension: SuspensionView | null): void {
  answers.delete(name);
  if (answers.size >= MAX_CACHED) {
    const oldest = answers.keys().next().value;
    if (oldest !== undefined) {
      answers.delete(oldest);
    }
  }
  answers.set(name, { suspension, fresh: Date.now() + SUSPENSION_CACHE_MS });
}

function viewOf(suspension: Suspension | null): SuspensionView | null {
  return suspension === null
    ? null
    : {
        since: suspension.since,
        until: suspension.until,
        scope: suspension.scope,
      };
}

/** For tests: forget the cached answers. */
export function clearSuspensionCache(): void {
  answers.clear();
}

/** Whether this caller passes a client's gate: every client but "default". */
export function gated(ctx: RequestContext): boolean {
  return (
    ctx.auth !== null &&
    ctx.client !== "" &&
    ctx.client !== DEFAULT_CLIENT &&
    ctx.client !== ADMIN_CLIENT
  );
}

function gateOf(ctx: RequestContext): DurableObjectStub<Budget> {
  return budgetFor(ctx.env, budgetName(ctx.client));
}

/** The refusal of a suspended client's request. */
export function suspendedError(): DomainError {
  return new DomainError(
    "client_suspended",
    "an operator suspended this client: nothing was done, and nothing will be until an operator resumes it or the suspension ends (GET /whoami says when)",
  );
}

function unreachable(): DomainError {
  return new DomainError(
    "unavailable",
    "this client's gate could not be checked, so nothing was done; retry later",
  );
}

/**
 * What an activity entry records of this request, from fixed names and
 * ids only (src/budget/gate.ts, I46): never the path, a key or a value.
 */
export function factsOf(ctx: RequestContext): ActivityFacts {
  const route = routeNameOf(ctx.url.pathname);
  const sent = ctx.request.headers.get(IDEMPOTENCY_HEADER);
  let idempotencyKeyRef: string | null = null;
  if (sent !== null) {
    try {
      validateId(sent, "Idempotency-Key");
      idempotencyKeyRef = logRef(sent);
    } catch {
      // The route refuses it; the entry says the request had none usable.
      idempotencyKeyRef = null;
    }
  }
  return {
    route,
    method: ctx.request.method,
    requestId: ctx.requestId,
    clientRequestId: clientRequestIdOf(ctx.request) ?? null,
    idempotencyKeyRef,
    auth: ctx.auth ?? "",
    tokenId: ctx.delegation?.id ?? null,
    grantId: ctx.grantId ?? null,
    // A single-key route names one key; others are not counted from the
    // path, and their bodies are not read twice.
    keys: route === "/kv" ? 1 : null,
  };
}

/** One write admitted: its ticket, and the budget it reserved. */
export interface AdmittedWrite {
  readonly ticket: number;
  readonly held: HeldBudget[];
}

/**
 * Admits a write of this caller's client, or refuses it.
 * @throws DomainError `client_suspended` (403) for a suspended client;
 *   RetryLaterError `budget_exceeded` (429) over the client's write
 *   budget; DomainError `unavailable` (503) when the object cannot be
 *   reached (fail closed). Not retried: an admission counts.
 */
export async function admitWrite(ctx: RequestContext): Promise<AdmittedWrite> {
  const name = budgetName(ctx.client);
  const writeLimit = ctx.policy.budget?.writesPerHour ?? null;
  let admission;
  try {
    admission = await gateOf(ctx).admit({ facts: factsOf(ctx), writeLimit });
  } catch (error) {
    log("warn", "client gate unavailable", {
      requestId: ctx.requestId,
      ...errorFields(error),
    });
    throw unreachable();
  }
  if (!admission.admitted) {
    if (admission.suspendedSince !== null) {
      remember(name, {
        since: admission.suspendedSince,
        until: admission.suspendedUntil ?? null,
        scope: admission.suspendedScope ?? "all",
      });
      throw suspendedError();
    }
    const resetAt = admission.resetAt ?? Date.now();
    throw new RetryLaterError(
      "budget_exceeded",
      `this client's budget is used up: it may make no more writes this hour (UTC); it resets at ${new Date(resetAt).toISOString()}`,
      (resetAt - Date.now()) / 1_000,
    );
  }
  remember(name, null);
  return {
    ticket: admission.ticket,
    held:
      admission.windowStart === null
        ? []
        : [
            {
              name,
              kind: "write",
              windowStart: admission.windowStart,
              amount: 1,
            },
          ],
  };
}

/** How a request ended, as an activity entry records it. */
export interface WriteOutcome {
  readonly status: number;
  readonly error: string | null;
}

/** The outcome of a route that threw: the status and code it is answered with. */
export function outcomeOfError(error: unknown): WriteOutcome {
  if (error instanceof DomainError) {
    const code: ErrorCode = error.code;
    return { status: STATUS_BY_CODE[code], error: code };
  }
  if (error instanceof OverloadedError) {
    return { status: 503, error: "overloaded" };
  }
  if (error instanceof RetriesExhaustedError) {
    return { status: 503, error: "unavailable" };
  }
  return { status: 500, error: "internal" };
}

/**
 * The outcome of a route that answered: its status and, for an error, the
 * code its body names (read from a copy, after the response is sent).
 */
export function outcomeOfResponse(response: Response): Promise<WriteOutcome> {
  const status = response.status;
  if (status < 400) {
    return Promise.resolve({ status, error: null });
  }
  const copy = response.clone();
  return (async () => {
    try {
      const body = await copy.json<{ error?: unknown }>();
      const code = typeof body.error === "string" ? body.error : null;
      return {
        status,
        error:
          code !== null && Object.hasOwn(STATUS_BY_CODE, code) ? code : null,
      };
    } catch {
      return { status, error: null };
    }
  })();
}

/**
 * Ends a write's ticket with its outcome: the activity entry. Best effort,
 * off the response path: if it never arrives, the ticket lapses and the
 * entry says the outcome is unknown (never a made-up one).
 */
export async function finishWrite(
  ctx: RequestContext,
  ticket: number,
  outcome: Promise<WriteOutcome>,
): Promise<void> {
  try {
    const ended = await outcome;
    const stub = gateOf(ctx);
    await withRetry(() => stub.finish(ticket, ended));
  } catch (error) {
    log("warn", "activity entry not recorded", {
      requestId: ctx.requestId,
      ...errorFields(error),
    });
  }
}

/**
 * Refuses a read of a client suspended from everything (`scope: "all"`):
 * by this isolate's answer for the client when it is fresh, else by
 * asking its object.
 * @throws DomainError `client_suspended`, or `unavailable` (fail closed).
 */
export async function refuseSuspended(ctx: RequestContext): Promise<void> {
  const name = budgetName(ctx.client);
  const known = answers.get(name);
  let suspension: SuspensionView | null;
  if (known !== undefined && known.fresh > Date.now()) {
    suspension = known.suspension;
  } else {
    try {
      const stub = gateOf(ctx);
      suspension = viewOf(await withRetry(() => stub.suspension()));
    } catch (error) {
      log("warn", "client gate unavailable", {
        requestId: ctx.requestId,
        ...errorFields(error),
      });
      throw unreachable();
    }
    remember(name, suspension);
  }
  if (
    suspension !== null &&
    suspension.scope === "all" &&
    stands(suspension, Date.now())
  ) {
    throw suspendedError();
  }
}

/**
 * Whether the caller's client is suspended, asked of its object now (for
 * `GET /whoami`, which a suspended client may still call): since when,
 * until when, and what it stops; or null. Never the reason, which is for
 * operators. Null for "default".
 * @throws DomainError `unavailable` when the object cannot be reached.
 */
export async function suspensionOfCaller(
  ctx: RequestContext,
): Promise<SuspensionView | null> {
  if (!gated(ctx)) {
    return null;
  }
  try {
    const stub = gateOf(ctx);
    const suspension = viewOf(await withRetry(() => stub.suspension()));
    remember(budgetName(ctx.client), suspension);
    return suspension;
  } catch (error) {
    log("warn", "client gate unavailable", {
      requestId: ctx.requestId,
      ...errorFields(error),
    });
    throw unreachable();
  }
}

/**
 * A page query of the log, from `?cursor=` and `?limit=`.
 * @throws DomainError `invalid_request`.
 */
export function activityQuery(url: URL): {
  readonly cursor: number | null;
  readonly limit: number;
} {
  const cursor = url.searchParams.get("cursor");
  const limit = url.searchParams.get("limit");
  if (cursor !== null && !/^[1-9]\d{0,14}$/.test(cursor)) {
    throw new DomainError(
      "invalid_request",
      "cursor must be one an earlier page gave",
    );
  }
  if (
    limit !== null &&
    (!/^\d{1,3}$/.test(limit) ||
      Number(limit) < 1 ||
      Number(limit) > MAX_ACTIVITY_PAGE)
  ) {
    throw new DomainError(
      "invalid_request",
      `limit must be an integer from 1 to ${MAX_ACTIVITY_PAGE}`,
    );
  }
  return {
    cursor: cursor === null ? null : Number(cursor),
    limit: limit === null ? 50 : Number(limit),
  };
}

/**
 * The caller's own activity, newest first: its client's whole log for
 * the client's own token (a client token, an OIDC token); a minted
 * token's entries only, for a minted token; a grant's only, for an OAuth
 * caller. Null for "default", whose requests are not recorded.
 */
export async function callerActivity(
  ctx: RequestContext,
  query: { readonly cursor: number | null; readonly limit: number },
): Promise<ActivityPage | null> {
  if (!gated(ctx)) {
    return null;
  }
  const stub = gateOf(ctx);
  return withRetry(() =>
    stub.activity({
      ...query,
      tokenId: ctx.delegation?.id ?? null,
      grantId: ctx.auth === "oauth" ? (ctx.grantId ?? null) : null,
    }),
  );
}

// Operator actions (/admin/clients/<name>/..., routes/admin.ts).

/**
 * An operator's terms for a suspension, from the request body: `reason`
 * (`validateReason`), `scope` ("all", the default, or "writes"), and an
 * end: `until` (epoch ms) or `forSeconds`, not both, in the future and at
 * most `MAX_SUSPENSION_MS` away; none, for a suspension until resumed.
 * @throws DomainError `invalid_request`.
 */
export function validateTerms(
  body: Readonly<Record<string, unknown>>,
  now: number = Date.now(),
): SuspensionTerms {
  const reason = validateReason(body["reason"]);
  const rawScope = body["scope"];
  if (rawScope !== undefined && rawScope !== "all" && rawScope !== "writes") {
    throw new DomainError("invalid_request", 'scope must be "all" or "writes"');
  }
  const scope: SuspensionScope = rawScope === "writes" ? "writes" : "all";
  const rawUntil = body["until"];
  const rawFor = body["forSeconds"];
  if (rawUntil !== undefined && rawFor !== undefined) {
    throw new DomainError(
      "invalid_request",
      "give until or forSeconds, not both",
    );
  }
  let until: number | null = null;
  if (rawFor !== undefined) {
    if (
      typeof rawFor !== "number" ||
      !Number.isSafeInteger(rawFor) ||
      rawFor < 1 ||
      rawFor * 1_000 > MAX_SUSPENSION_MS
    ) {
      throw new DomainError(
        "invalid_request",
        `forSeconds must be an integer from 1 to ${MAX_SUSPENSION_MS / 1_000}`,
      );
    }
    until = now + rawFor * 1_000;
  } else if (rawUntil !== undefined && rawUntil !== null) {
    if (
      typeof rawUntil !== "number" ||
      !Number.isSafeInteger(rawUntil) ||
      rawUntil <= now ||
      rawUntil > now + MAX_SUSPENSION_MS
    ) {
      throw new DomainError(
        "invalid_request",
        "until must be a time in epoch milliseconds, in the future, at most a year away",
      );
    }
    until = rawUntil;
  }
  return { reason, until, scope };
}

/**
 * Validates an operator's reason for a suspension: at most
 * `MAX_SUSPEND_REASON_LENGTH` printable characters, or none.
 * @throws DomainError `invalid_request`.
 */
export function validateReason(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (
    typeof raw !== "string" ||
    raw.length > MAX_SUSPEND_REASON_LENGTH ||
    !/^[^\p{Cc}]*$/u.test(raw)
  ) {
    throw new DomainError(
      "invalid_request",
      `reason must be at most ${MAX_SUSPEND_REASON_LENGTH} printable characters`,
    );
  }
  return raw === "" ? null : raw;
}

/**
 * Suspends a client: none of its writes is admitted once this returns,
 * whichever isolate serves it; and when `drained` is true, none admitted
 * before is still running. Not retried here: the operator sends it again
 * (it is idempotent) when `drained` is false.
 */
export async function suspendClient(
  env: Cloudflare.Env,
  name: string,
  terms: SuspensionTerms,
): Promise<SuspendOutcome> {
  const outcome = await budgetFor(env, budgetName(name)).suspend(terms);
  remember(budgetName(name), {
    since: outcome.since,
    until: outcome.until,
    scope: outcome.scope,
  });
  return outcome;
}

/** Lifts a client's suspension. Idempotent. @returns whether it had one. */
export async function resumeClient(
  env: Cloudflare.Env,
  name: string,
): Promise<boolean> {
  const stub = budgetFor(env, budgetName(name));
  const was = await withRetry(() => stub.resume());
  remember(budgetName(name), null);
  return was;
}

/**
 * The operator's filters of a client's log, from `?route=` (a route's
 * fixed name, as an entry shows it), `?outcome=` ("ok": answered below
 * 400, "failed": 400 or above, "unknown": never reported) and `?since=`
 * (epoch ms: entries admitted at or after it).
 * @throws DomainError `invalid_request`.
 */
export function activityFilter(url: URL): ActivityFilter {
  const route = url.searchParams.get("route");
  const outcome = url.searchParams.get("outcome");
  const since = url.searchParams.get("since");
  if (route !== null && !/^\/[a-z0-9/<>:._-]{0,63}$/.test(route)) {
    throw new DomainError(
      "invalid_request",
      "route must be a route name as an entry shows it, such as /kv",
    );
  }
  if (outcome !== null && !/^(ok|failed|unknown)$/.test(outcome)) {
    throw new DomainError(
      "invalid_request",
      'outcome must be "ok", "failed" or "unknown"',
    );
  }
  if (since !== null && !/^\d{1,15}$/.test(since)) {
    throw new DomainError(
      "invalid_request",
      "since must be a time in epoch milliseconds",
    );
  }
  return {
    route,
    outcome:
      outcome === "ok" || outcome === "failed" || outcome === "unknown"
        ? outcome
        : null,
    since: since === null ? null : Number(since),
  };
}

/** A client's suspension with its reason, and a page of its log. */
export async function clientActivity(
  env: Cloudflare.Env,
  name: string,
  query: {
    readonly cursor: number | null;
    readonly limit: number;
    readonly tokenId: string | null;
    readonly grantId: string | null;
  } & Partial<ActivityFilter>,
): Promise<
  ActivityPage & {
    readonly suspension: Suspension | null;
  }
> {
  const stub = budgetFor(env, budgetName(name));
  const [suspension, page] = await Promise.all([
    withRetry(() => stub.suspension()),
    withRetry(() => stub.activity(query)),
  ]);
  return { ...page, suspension };
}
