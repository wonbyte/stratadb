/**
 * The kill switch and the activity log on the request path: every request
 * of a named client passes its client's gate, kept in the client's Budget
 * object (src/budget/gate.ts). Two paths, by what the client already pays
 * for:
 *
 * The exact path: a client with a write budget (whose writes already go
 * through its object to be counted), or one whose policy asks for it
 * (`exactSuspension`). Each write is admitted by the object before it is
 * routed (`admitWrite`): one RPC that refuses it if the client is
 * suspended, counts it against the write budget, and takes a ticket. So a
 * suspension is seen by the next write, everywhere, with no cache in
 * between; and since `suspend` waits for the tickets of writes admitted
 * before it, no write lands after it answers `drained: true`
 * (THREAT-MODEL.md, I45). It fails closed: if the object cannot be
 * reached, the write is refused, 503 `unavailable`, nothing done (as a
 * budget always has). The ticket is ended with the write's answer after
 * the response (`finishWrite`, through `waitUntil`): the activity entry.
 *
 * The cached path: every other named client. Its writes, like every
 * client's reads, check the suspension through this isolate's answer for
 * the client, asked of the object at most every `SUSPENSION_CACHE_MS`
 * (`refuseSuspended`): so its writes and reads stop within that time of a
 * suspension, and go on within it of a resume. No RPC is on its write path
 * but that one every 10 seconds; its activity entry is sent once after the
 * response, and dropped (counted and logged) if it does not arrive. It
 * fails open: if the object cannot be reached and this isolate has no
 * answer, the request goes on and `client gate unavailable` is logged, so
 * the gate adds no availability dependency to a client that did not ask
 * for one. An operator's way to stop a client regardless is to delete it.
 *
 * Behind both, the shards: `suspend` hands the suspension to every shard
 * before it answers (src/directory/suspensions.ts), and each refuses the
 * client's writes inside the write's own transaction, from memory, at no
 * cost per write (src/shard/suspensions.ts, I63). So on either path no
 * write of a suspended client is applied on a shard that holds it; the
 * gate's cache bounds only the writes on a shard not reached yet, and the
 * reads, which the shards do not check.
 *
 * Reads (and dry runs) of every client take the cached path, and fail
 * open; a suspension of writes only (`scope: "writes"`) lets them through.
 * One with an end (`until`) stops nothing once it has passed. A request
 * that only lets go of what the client holds (a lease release, a queue
 * ack or release, revoking a token it minted) is let through a suspension:
 * it stops new effects, not cleanup.
 *
 * Who passes it: every client but the shared `API_TOKEN` ("default"), which
 * cannot be suspended (rotate the secret instead) and whose requests are
 * not recorded. A minted token passes its client's gate; an OAuth access
 * token and a Workers OIDC token too: they act as their client.
 */

import { budgetFor, budgetName, type Budget } from "../budget/budget";
import {
  DRAIN_WAIT_MS,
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
import type { SuspensionFanout } from "../directory/suspensions";
import { SUSPENDED_MESSAGE } from "../shard/suspensions";
import {
  DomainError,
  isMissingMethod,
  RetryLaterError,
  type ErrorCode,
} from "../core/errors";
import { errorFields, log, logRef } from "../core/log";
import { routeNameOf } from "../core/observability";
import {
  OverloadedError,
  RetriesExhaustedError,
  withRetry,
} from "../core/retry";
import { validateId } from "../core/validation";
import {
  ADMIN_CLIENT,
  clientByName,
  DEFAULT_CLIENT,
  type ClientPolicy,
} from "./clients";
import {
  clientRequestIdOf,
  errorCodeOf,
  STATUS_BY_CODE,
  type RequestContext,
} from "./http";
import type { HeldBudget } from "./budget";

/** How long an isolate trusts its client's last suspension answer. */
export const SUSPENSION_CACHE_MS = 10_000;
/** How long an isolate waits to ask again after the object did not answer. */
export const FAILED_LOOKUP_MS = 1_000;
/**
 * The longest a write is expected to run once let through: the longest
 * long poll (25 s) and the router's retries. Not a hard bound: a write
 * whose outcome is unknown may be settled later by a coordinator, as for
 * any client.
 */
export const LONGEST_WRITE_MS = 30_000;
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

function remember(
  name: string,
  suspension: SuspensionView | null,
  forMs: number = SUSPENSION_CACHE_MS,
): void {
  answers.delete(name);
  if (answers.size >= MAX_CACHED) {
    const oldest = answers.keys().next().value;
    if (oldest !== undefined) {
      answers.delete(oldest);
    }
  }
  answers.set(name, { suspension, fresh: Date.now() + forMs });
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

/**
 * For tests: this isolate answers, for `SUSPENSION_CACHE_MS`, that the
 * client is free, as one that asked just before a suspension another
 * isolate served.
 */
export function rememberFreeForTests(
  client: string,
  forMs: number = SUSPENSION_CACHE_MS,
): void {
  remember(budgetName(client), null, Math.min(forMs, SUSPENSION_CACHE_MS));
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

/** Whether a client's writes take the exact path (see the module comment). */
export function exactPolicy(policy: ClientPolicy): boolean {
  return (
    (policy.budget?.writesPerHour ?? null) !== null ||
    policy.exactSuspension === true
  );
}

/** Whether this caller's writes take the exact path. */
export function onExactPath(ctx: RequestContext): boolean {
  return exactPolicy(ctx.policy);
}

const LEASE_RELEASE = /^\/leases\/[^/]+\/release$/;
const QUEUE_LET_GO = /^\/queues\/[^/]+\/items\/[^/]+\/(ack|release)$/;
const TOKEN_REVOKE = /^\/tokens\/[^/]+$/;

/**
 * Whether a write only lets go of what the client holds: a lease release,
 * a queue item's ack or release, a minted token's revocation. A
 * suspension lets these through (I45): it stops new effects, not cleanup.
 */
export function isCleanup(ctx: RequestContext): boolean {
  const method = ctx.request.method;
  const path = ctx.url.pathname;
  return (
    (method === "POST" &&
      (LEASE_RELEASE.test(path) || QUEUE_LET_GO.test(path))) ||
    (method === "DELETE" && TOKEN_REVOKE.test(path))
  );
}

function gateOf(ctx: RequestContext): DurableObjectStub<Budget> {
  return budgetFor(ctx.env, budgetName(ctx.client));
}

/**
 * The refusal of a suspended client's request. A write that carried an
 * Idempotency-Key is told that this attempt did nothing, but an earlier
 * one with the same key may have landed.
 */
export function suspendedError(ctx?: RequestContext): DomainError {
  const keyed = ctx !== undefined && idempotencyKeyRefOf(ctx) !== null;
  return new DomainError(
    "client_suspended",
    keyed
      ? "an operator suspended this client: this request did nothing, but an earlier attempt with the same Idempotency-Key may already have landed; nothing more will be done until an operator resumes it or the suspension ends (GET /whoami says when)"
      : SUSPENDED_MESSAGE,
  );
}

function unreachable(): DomainError {
  return new DomainError(
    "unavailable",
    "this client's gate could not be checked, so nothing was done; retry later",
  );
}

/** `logRef` of the request's Idempotency-Key when it is valid, else null. */
function idempotencyKeyRefOf(ctx: RequestContext): string | null {
  const sent = ctx.request.headers.get(IDEMPOTENCY_HEADER);
  if (sent === null) {
    return null;
  }
  try {
    validateId(sent, "Idempotency-Key");
    return logRef(sent);
  } catch {
    // The route refuses it; the entry says the request had none usable.
    return null;
  }
}

/**
 * What an activity entry records of this request, from fixed names and
 * ids only (src/budget/gate.ts, I46): never the path, a key or a value.
 */
export function factsOf(
  ctx: RequestContext,
  keys: number | null = null,
): ActivityFacts {
  const route = routeNameOf(ctx.url.pathname);
  const idempotencyKeyRef = idempotencyKeyRefOf(ctx);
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
    // path, and their bodies are not read twice (a caller that knows
    // the count says it).
    keys: keys ?? (route === "/kv" ? 1 : null),
  };
}

/** One write admitted on the exact path: its ticket, and the budget it reserved. */
export interface AdmittedWrite {
  readonly ticket: number;
  readonly held: HeldBudget[];
}

/**
 * Admits a write of this caller's client on the exact path, or refuses
 * it. A cleanup write (`isCleanup`) is admitted while suspended.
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
    admission = await gateOf(ctx).gateAdmit({
      facts: factsOf(ctx),
      writeLimit,
      cleanup: isCleanup(ctx),
      client: ctx.client,
    });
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
      throw suspendedError(ctx);
    }
    const resetAt = admission.resetAt ?? Date.now();
    throw new RetryLaterError(
      "budget_exceeded",
      `this client's budget is used up: it may make no more writes this hour (UTC); it resets at ${new Date(resetAt).toISOString()}`,
      (resetAt - Date.now()) / 1_000,
    );
  }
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
 * The outcome of a route that answered: its status and, for an error, its
 * code, as errorResponse noted it, or else as its body names it (read
 * from a copy, after the response is sent).
 */
export function outcomeOfResponse(response: Response): Promise<WriteOutcome> {
  const status = response.status;
  if (status < 400) {
    return Promise.resolve({ status, error: null });
  }
  // Most errors were built here by errorResponse, which notes their code:
  // no copy of the body to parse.
  const noted = errorCodeOf(response);
  if (noted !== "") {
    return Promise.resolve({ status, error: noted });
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

/** Activity entries this isolate could not deliver (the cached path). */
let droppedEntries = 0;

/**
 * Records a write's outcome in its client's log, after the response:
 * on the exact path by ending its ticket (retried: ending one is
 * idempotent; if it never arrives the ticket lapses into an unknown
 * outcome); on the cached path (`ticket` null) as one entry, sent once
 * (an entry is not idempotent), and dropped, counted and logged if it
 * does not arrive. The write itself is never affected.
 */
export async function finishWrite(
  ctx: RequestContext,
  ticket: number | null,
  facts: ActivityFacts,
  at: number,
  outcome: Promise<WriteOutcome>,
): Promise<void> {
  try {
    const ended = await outcome;
    const stub = gateOf(ctx);
    if (ticket !== null) {
      await withRetry(() => stub.gateFinish(ticket, ended));
    } else {
      await stub.gateRecord({ facts, at, outcome: ended });
    }
  } catch (error) {
    droppedEntries += 1;
    const dropped: number = droppedEntries;
    log("warn", "activity entry not recorded", {
      requestId: ctx.requestId,
      dropped,
      ...errorFields(error),
    });
  }
}

/**
 * This caller's client's suspension: this isolate's answer when it is
 * fresh, else the object's. If the object cannot be reached, the last
 * answer this isolate had (however old), else none: the cached path fails
 * open, and logs `client gate unavailable`.
 */
async function cachedSuspension(
  ctx: RequestContext,
): Promise<SuspensionView | null> {
  const name = budgetName(ctx.client);
  const known = answers.get(name);
  if (known !== undefined && known.fresh > Date.now()) {
    return known.suspension;
  }
  try {
    const stub = gateOf(ctx);
    const suspension = viewOf(
      await withRetry(() => stub.gateSuspension(undefined, ctx.client)),
    );
    remember(name, suspension);
    return suspension;
  } catch (error) {
    log("warn", "client gate unavailable", {
      requestId: ctx.requestId,
      ...errorFields(error),
    });
    const last = known?.suspension ?? null;
    remember(name, last, FAILED_LOOKUP_MS);
    return last;
  }
}

/**
 * Refuses a request of a suspended client on the cached path: a write
 * while any suspension stands (but a cleanup), a read while one of
 * everything (`scope: "all"`) stands.
 * @throws DomainError `client_suspended`.
 */
export async function refuseSuspended(
  ctx: RequestContext,
  kind: "read" | "write",
): Promise<void> {
  if (kind === "write" && isCleanup(ctx)) {
    return;
  }
  const suspension = await cachedSuspension(ctx);
  if (
    suspension !== null &&
    stands(suspension, Date.now()) &&
    (kind === "write" || suspension.scope === "all")
  ) {
    throw suspendedError(ctx);
  }
}

/**
 * Whether the caller's client is suspended (for `GET /whoami`, which a
 * suspended client may still call): since when, until when, and what it
 * stops; or null. Asked of the object now; if it cannot be reached, this
 * isolate's last answer, else null. Never the reason, which is for
 * operators. Null for "default".
 */
export async function suspensionOfCaller(
  ctx: RequestContext,
): Promise<SuspensionView | null> {
  if (!gated(ctx)) {
    return null;
  }
  const name = budgetName(ctx.client);
  try {
    const stub = gateOf(ctx);
    const suspension = viewOf(
      await withRetry(() => stub.gateSuspension(undefined, ctx.client)),
    );
    remember(name, suspension);
    return suspension;
  } catch (error) {
    log("warn", "client gate unavailable", {
      requestId: ctx.requestId,
      ...errorFields(error),
    });
    return answers.get(name)?.suspension ?? null;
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
    stub.gateActivity({
      ...query,
      tokenId: ctx.delegation?.id ?? null,
      grantId: ctx.auth === "oauth" ? (ctx.grantId ?? null) : null,
    }),
  );
}

// Operator actions (/admin/clients/<name>/..., routes/admin.ts).

/**
 * The client of that name, which must exist: an operator action on a
 * name with no client answers 404 and reaches no object.
 * @throws DomainError `not_found`.
 */
async function existing(
  env: Cloudflare.Env,
  name: string,
): Promise<{ readonly policy: ClientPolicy }> {
  const client = await clientByName(env, name);
  if (client === null) {
    throw new DomainError("not_found", "no such client");
  }
  return client;
}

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
  if (
    rawUntil !== undefined &&
    rawUntil !== null &&
    rawFor !== undefined &&
    rawFor !== null
  ) {
    throw new DomainError(
      "invalid_request",
      "give until or forSeconds, not both",
    );
  }
  let until: number | null = null;
  // null is "none", for either (review: only `until` took it).
  if (rawFor !== undefined && rawFor !== null) {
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
 * Suspends a client. Its object hands the suspension to every shard
 * before it answers (`shards`, src/directory/suspensions.ts), and each
 * shard then refuses the client's writes inside the write's own
 * transaction: from the moment it answers, no write of the client is
 * applied on a shard it reached but the commit of a two-phase write
 * prepared there before (`shards.inDoubt`), whose coordinator decided it
 * (I45, I63). On the exact path, none of its writes is admitted at all
 * once this returns, whichever isolate serves it. It waits for the writes
 * admitted with a ticket before it (the exact path's, an operator's
 * apply of a change set) to end (`inFlight`). `drained`: on the exact
 * path, none of those is left; otherwise, every shard was reached, none
 * holds a part of the client in doubt, and none of those is left. Short
 * of that, its reads and the writes on a shard not yet reached stop
 * within `SUSPENSION_CACHE_MS` in every isolate, and `effectiveBy` says
 * by when those already running will have ended. Not retried here: the
 * operator sends it again (it is idempotent) when `drained` is false.
 * @throws DomainError `not_found` for a name with no client.
 */
export async function suspendClient(
  env: Cloudflare.Env,
  name: string,
  terms: SuspensionTerms,
): Promise<SuspendOutcome> {
  const exact = exactPolicy((await existing(env, name)).policy);
  const outcome = await budgetFor(env, budgetName(name)).gateSuspend(
    terms,
    DRAIN_WAIT_MS,
    name,
  );
  remember(budgetName(name), {
    since: outcome.since,
    until: outcome.until,
    scope: outcome.scope,
  });
  const now = Date.now();
  const shards = outcome.shards ?? null;
  const everyShard =
    shards !== null && shards.pending === 0 && shards.inDoubt === 0;
  const drained = outcome.drained && (exact || everyShard);
  return {
    ...outcome,
    shards,
    exact,
    drained,
    // Drained, the shards stop every write; what an isolate's cached
    // answer still lets through for SUSPENSION_CACHE_MS is reads, and
    // writes that land on no shard (a change set's staging, a mint).
    effectiveBy: exact
      ? drained
        ? now
        : null
      : now + SUSPENSION_CACHE_MS + (drained ? 0 : LONGEST_WRITE_MS),
  };
}

/**
 * Lifts a client's suspension, and hands the lifting to every shard
 * (`shards`; one that missed it goes on refusing the client's writes
 * until the Directory's alarm reaches it, I63). Idempotent. Other
 * isolates go on refusing for up to `SUSPENSION_CACHE_MS` on the cached
 * path (N13).
 * @returns whether it had one, and how far the hand-over got.
 * @throws DomainError `not_found` for a name with no client.
 */
export async function resumeClient(
  env: Cloudflare.Env,
  name: string,
): Promise<{
  readonly was: boolean;
  readonly shards: SuspensionFanout | null;
}> {
  await existing(env, name);
  return clearSuspension(env, name);
}

/**
 * Clears a client's suspension, whether or not a client of that name
 * exists (creating a client clears it, so one created again under the
 * name of a deleted one starts free, on the shards too; deleting one
 * keeps it, while its token may still be accepted). Creates nothing in an object that
 * holds nothing.
 */
export async function clearSuspension(
  env: Cloudflare.Env,
  name: string,
): Promise<{
  readonly was: boolean;
  readonly shards: SuspensionFanout | null;
}> {
  const stub = budgetFor(env, budgetName(name));
  let lifted: {
    readonly was: boolean;
    readonly shards: SuspensionFanout | null;
  };
  try {
    lifted = await withRetry(() => stub.gateLift(name));
  } catch (error) {
    if (!isMissingMethod(error)) {
      throw error;
    }
    // An object of the release before the shards' check, during a deploy:
    // it hands nothing to the shards, and none of them holds its
    // suspension, so lifting it in the object is enough.
    lifted = { was: await withRetry(() => stub.gateResume()), shards: null };
  }
  remember(budgetName(name), null);
  return lifted;
}

/**
 * The suspension of the client that proposed a change set, asked of its
 * object now (an operator's approval must not apply a suspended agent's
 * staged writes by accident, I45). Null for "default" and "admin".
 * @throws DomainError `unavailable` when the object cannot be reached
 *   (an approval fails closed).
 */
export async function suspensionOfProposer(
  env: Cloudflare.Env,
  client: string,
): Promise<Suspension | null> {
  if (client === DEFAULT_CLIENT || client === ADMIN_CLIENT) {
    return null;
  }
  try {
    const stub = budgetFor(env, budgetName(client));
    return await withRetry(() => stub.gateSuspension(undefined, client));
  } catch (error) {
    log("warn", "client gate unavailable", errorFields(error));
    throw unreachable();
  }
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

/**
 * A client's suspension with its reason, and a page of its log.
 * @throws DomainError `not_found` for a name with no client.
 */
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
  await existing(env, name);
  const stub = budgetFor(env, budgetName(name));
  const [suspension, page] = await Promise.all([
    withRetry(() => stub.gateSuspension(undefined, name)),
    withRetry(() => stub.gateActivity(query)),
  ]);
  return { ...page, suspension };
}
