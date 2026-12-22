/**
 * Operator routes.
 *
 *   GET  /admin/shard-map    the authoritative map and moves in progress
 *   POST /admin/rebalance    spread slots evenly over { "shardCount": n }
 *   DELETE /admin/rebalance  abort the moves that have not committed yet
 *   POST /admin/cluster-restore          { "suffix", "time" }: restore every
 *                                        shard, consistently (cluster-restore.ts)
 *   POST /admin/restore-keys             { "from", "keys" | "prefix", ... }:
 *                                        copy keys from a restored copy into
 *                                        the live cluster (restore-keys.ts)
 *   POST /admin/cluster-restore/promote  { "suffix" }: put those copies into service
 *   DELETE /admin/cluster-restore?suffix=  delete those copies
 *   GET  /admin/config       the runtime configuration this Worker is using
 *   PUT  /admin/config       replace the runtime configuration
 *   PATCH /admin/config      change some of its fields, on the stored one
 *   GET  /admin/audit        cluster-wide invariant check (?deep=true)
 *   GET  /admin/orphan-sweep where the sweep of unreferenced large-value
 *                            objects stands (orphan-sweep.ts)
 *   POST /admin/orphan-sweep run it now for a bounded time, starting a pass
 *                            if none is under way
 *   GET  /admin/clients      named API clients (never their tokens)
 *   POST /admin/clients      create one: { "name", "scope"?, "policy"? }
 *                            -> its token, once
 *   GET  /admin/clients/<name>    one, with its suspension, where its
 *                            budgets stand and the tokens it minted (never
 *                            a token)
 *   DELETE /admin/clients/<name>  revoke one, its child tokens and its
 *                            OAuth grants
 *   POST /admin/clients/<name>/suspend  { "reason"?, "scope"?, "until"? |
 *                            "forSeconds"? }: refuse its writes (at once on
 *                            the exact path, within 10 s otherwise) and,
 *                            scope "all", its reads within 10 s
 *                            (worker/gate.ts), until resumed or until the
 *                            end given -> { since, until, scope, exact,
 *                            drained, inFlight, effectiveBy }
 *   POST /admin/clients/<name>/resume   lift it
 *   GET  /admin/clients/<name>/activity[?cursor&limit&token&grant&route
 *                            &outcome&since]
 *                            its activity log, newest first, and its
 *                            suspension with the reason
 *   GET  /admin/approvals    transfers waiting for an operator's approval
 *   POST /admin/approvals/<id>/approve  let one commit, exactly once
 *   POST /admin/approvals/<id>/reject   abort it: its holds released
 *   GET  /admin/changesets   change sets waiting for review (pending, or
 *                            approved and being applied)
 *   GET  /admin/changesets/<id>  one, with its staged values
 *   POST /admin/changesets/<id>/approve  apply its writes as one commit,
 *                            if no key changed since it was staged
 *   POST /admin/changesets/<id>/reject   drop it; nothing is written
 *   GET  /admin/sagas[?status=]  sagas of every client (stuck ones above
 *                            all), from every pooled coordinator
 *   GET  /admin/sagas/<id>   one, step by step
 *   POST /admin/sagas/<id>/cancel   stop a running one; it compensates
 *   POST /admin/sagas/<id>/retry    a stuck one tries again, attempts reset
 *   POST /admin/sagas/<id>/abandon  end a stuck one; the operator takes
 *                            over what is left ({ "note" } optional)
 *   GET  /admin/schemas      the JSON Schemas per key prefix
 *   PUT  /admin/schemas/<prefix>    store a prefix's schema
 *   DELETE /admin/schemas/<prefix>  remove it
 *   GET  /admin/oidc         Workers OIDC token settings (oidc.ts), or null
 *   PUT  /admin/oidc         replace them: issuer, audience, pinned keys,
 *                            subject bindings
 *   DELETE /admin/oidc       turn OIDC tokens off
 *   GET  /admin/oauth/grants[?client=&cursor=] OAuth grants for the MCP server
 *                            (worker/oauth.ts): who authorized which
 *                            application; never a token
 *   DELETE /admin/oauth/grants/<client>[/<grant>]  revoke one grant, or
 *                            every grant a client's token made
 *   GET  /admin/placements   tenant placements and where each stands
 *   POST /admin/placements   make one: { "prefix", "shards" } (nothing moves)
 *   GET  /admin/placements/<id>     one placement's status
 *   DELETE /admin/placements/<id>   forget one whose keys never moved
 *   POST /admin/placements/<id>/migrate    move its keys to its shards
 *   DELETE /admin/placements/<id>/migrate  abort the moves not committed
 *   ...  /admin/shards/<name>/...   backups of one shard (routes/backup.ts)
 *   GET  /admin/console      the operator console's page, served before
 *                            authentication when ADMIN_CONSOLE is "on"
 *                            (routes/console.ts, src/index.ts); not here
 */

import { PENDING_LIST_LIMIT } from "../core/limits";
import { restoreKeys } from "../operator/restore-keys";
import { auditCluster } from "../operator/audit";
import {
  discardRestoredCluster,
  promoteRestoredCluster,
  restoreCluster,
} from "../operator/cluster-restore";
import type { Directory } from "../directory/directory";
import type { AbortReport, RebalancePlan } from "../directory/moves";
import type {
  PlacementMigration,
  PlacementStatus,
} from "../directory/placements";
import {
  validatePlacementId,
  validatePlacementPrefix,
} from "../cluster/shard-map";
import { DomainError, unwrap, type Result } from "../core/errors";
import {
  dispatch,
  jsonResponse,
  readBodyText,
  readJsonObject,
  type RequestContext,
} from "../worker/http";
import {
  CLIENT_NAME_PATTERN,
  clientByName,
  createClient,
  deleteClient,
  listClients,
  MAX_CREATE_CLIENT_BODY_BYTES,
  validateName,
  type LedgerAccess,
} from "../worker/clients";
import {
  loadConfig,
  patchedConfig,
  saveConfig,
  storedConfig,
  validateConfig,
} from "../core/config";
import { log, logRef } from "../core/log";
import {
  deleteOidcSettings,
  loadOidcSettings,
  publicOidcSettings,
  MAX_OIDC_BODY_BYTES,
  saveOidcSettings,
  validateOidcSettings,
} from "../worker/oidc";
import { listGrants, revokeGrants } from "../worker/oauth";
import {
  activityFilter,
  activityQuery,
  clearSuspension,
  clientActivity,
  factsOf,
  resumeClient,
  suspendClient,
  suspensionOfProposer,
  validateTerms,
} from "../worker/gate";
import type { OrphanSweepStatus } from "../directory/orphan-sweep";
import { directoryStub } from "../cluster/residency";
import { withRetry } from "../core/retry";
import { handleFeedAdmin, handleShardAdmin } from "./backup";
import { adminAnswerOf } from "./changesets";
import { childrenOfRecord, revokeChildren } from "../worker/delegation";
import { budgetView } from "../worker/budget";
import { budgetName } from "../budget/budget";
import {
  COORDINATOR_POOL_SIZE,
  coordinatorOfApproval,
  validateApprovalId,
  type Coordinator,
  type TransferStatus,
} from "../coordinator/coordinator";
import { coordinatorStub } from "../cluster/residency";
import {
  validateChangesetId,
  type ChangesetReview,
  type ChangesetView,
} from "../coordinator/changesets";
import {
  coordinatorOfChangeset,
  coordinatorOfSaga,
} from "../coordinator/coordinator";
import {
  validateSagaId,
  SAGA_STATE_PATTERN,
  SAGA_STATES,
  sagaStateOf,
  type SagaView,
} from "../coordinator/sagas";
import { answerOf as sagaAnswerOf } from "./sagas";
import {
  deleteSchema,
  listedSchemas,
  loadSchemas,
  MAX_SCHEMA_BYTES,
  saveSchema,
  throwViolations,
  type SchemaMode,
  violationsOf,
} from "../worker/schemas";
import { MAX_VIOLATIONS } from "../core/json-schema";
import { utf8ByteLength } from "../core/validation";

function directory(env: Cloudflare.Env): DurableObjectStub<Directory> {
  return directoryStub(env);
}

// Tenant placements (src/directory/placements.ts)

/** Every placement and where it stands. Read-only: retried. */
async function getPlacements(ctx: RequestContext): Promise<Response> {
  const placements = await withRetry(
    async (): Promise<PlacementStatus[]> =>
      await directory(ctx.env).listPlacements(),
  );
  return jsonResponse(200, { placements });
}

/**
 * Makes a placement; nothing moves yet. Safe to retry: the same prefix
 * and count answer the placement made.
 */
async function postPlacement(ctx: RequestContext): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  const prefix = validatePlacementPrefix(body["prefix"]);
  const shards = body["shards"] ?? 1;
  if (typeof shards !== "number") {
    throw new DomainError("invalid_request", "shards must be a number");
  }
  const status = unwrap(
    await withRetry(
      async (): Promise<Result<PlacementStatus>> =>
        await directory(ctx.env).createPlacement(prefix, shards),
    ),
  );
  return jsonResponse(201, status);
}

/** One placement's status. Read-only: retried. */
async function getPlacement(
  ctx: RequestContext,
  id: number,
): Promise<Response> {
  const status = unwrap(
    await withRetry(
      async (): Promise<Result<PlacementStatus>> =>
        await directory(ctx.env).placementStatus(id),
    ),
  );
  return jsonResponse(200, status);
}

/**
 * Forgets a placement whose keys never moved. Called once, not retried:
 * a repeat after it was removed would answer `not_found`.
 */
async function deletePlacement(
  ctx: RequestContext,
  id: number,
): Promise<Response> {
  const removed = unwrap(await directory(ctx.env).removePlacement(id));
  return jsonResponse(200, removed);
}

/**
 * Starts moving a placement's keys to its shards and answers 202: the
 * Directory's alarm does the work; follow it with GET
 * /admin/placements/<id>. A repeat answers the plan under way.
 */
async function postMigration(
  ctx: RequestContext,
  id: number,
): Promise<Response> {
  const plan = unwrap(
    await withRetry(
      async (): Promise<Result<PlacementMigration>> =>
        await directory(ctx.env).migratePlacement(id),
    ),
  );
  return jsonResponse(202, plan);
}

/** Aborts a placement's migration; the alarm undoes it. Idempotent. */
async function deleteMigration(
  ctx: RequestContext,
  id: number,
): Promise<Response> {
  const report = unwrap(
    await withRetry(
      async (): Promise<Result<PlacementMigration>> =>
        await directory(ctx.env).abortPlacementMigration(id),
    ),
  );
  return jsonResponse(202, report);
}

/** Read-only, so it goes through the retry policy. */
async function getShardMap(ctx: RequestContext): Promise<Response> {
  const status = await withRetry(() => directory(ctx.env).status());
  return jsonResponse(200, status);
}

/**
 * Starts a rebalance and answers 202: the move itself runs in the
 * Directory's alarm. Safe to retry: while the first request's moves are in
 * progress a repeat is refused with 409, and once they are done a repeat
 * plans zero moves.
 */
async function postRebalance(ctx: RequestContext): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  // Validated by the Directory, which owns the limits.
  const shardCount = body["shardCount"] as number;
  // The stub types an async method that returns a Result as a union of
  // promises, which TypeScript cannot unify with Promise<Result>. Awaiting
  // inside an async function with a declared return type collapses it.
  const plan = unwrap(
    await withRetry(
      async (): Promise<Result<RebalancePlan>> =>
        await directory(ctx.env).rebalance(shardCount),
    ),
  );
  return jsonResponse(202, plan);
}

/**
 * Aborts the rebalance in progress and answers 202: the alarm undoes the
 * moves. Poll GET /admin/shard-map until `moves` is empty.
 */
async function deleteRebalance(ctx: RequestContext): Promise<Response> {
  const report = await withRetry(
    async (): Promise<AbortReport> => await directory(ctx.env).abortMoves(),
  );
  return jsonResponse(202, report);
}

/**
 * Restores the whole cluster into copies. NOT retried: a retry would find
 * the copies already restored and refuse. Long: it restores every shard.
 */
async function postClusterRestore(ctx: RequestContext): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  return jsonResponse(
    200,
    await restoreCluster(ctx.env, body["suffix"], body["time"]),
  );
}

async function postClusterPromote(ctx: RequestContext): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  return jsonResponse(
    200,
    await promoteRestoredCluster(ctx.env, body["suffix"]),
  );
}

async function deleteClusterRestore(ctx: RequestContext): Promise<Response> {
  const deleted = await discardRestoredCluster(
    ctx.env,
    // semguard: -validated-query-params -- discardRestoredCluster validates the suffix first (validateSuffix, cluster-restore.ts)
    ctx.url.searchParams.get("suffix"),
  );
  return jsonResponse(200, { deleted });
}

/**
 * Runs the cluster-wide invariant checker. `?deep=true` also checks that
 * every transfer has a matching debit and credit, which reads every entry.
 * Always 200: the verdict is the `consistent` field of the body.
 */
async function getAudit(ctx: RequestContext): Promise<Response> {
  const deep = ctx.url.searchParams.get("deep") === "true";
  return jsonResponse(200, await auditCluster(ctx.env, deep));
}

/** Read-only, so it goes through the retry policy. */
async function getOrphanSweep(ctx: RequestContext): Promise<Response> {
  const status = await withRetry(
    async (): Promise<OrphanSweepStatus> =>
      await directory(ctx.env).orphanSweepStatus(),
  );
  return jsonResponse(200, status);
}

/**
 * Runs the sweep for a bounded time and answers what the run did. Always
 * 200: read-only mode, the switch, or a run already under way show in
 * `outcome`. Not retried; sending it again just runs the sweep again.
 */
async function postOrphanSweep(ctx: RequestContext): Promise<Response> {
  const run = await directory(ctx.env).sweepOrphans(true);
  return jsonResponse(200, run);
}

async function getConfig(ctx: RequestContext): Promise<Response> {
  return jsonResponse(200, await loadConfig(ctx.env));
}

/**
 * Replaces the whole configuration. Other Workers pick the change up as KV
 * propagates and their in-memory copies expire: allow about a minute.
 * Idempotent: storing the same configuration twice changes nothing.
 */
async function putConfig(ctx: RequestContext): Promise<Response> {
  const config = validateConfig(await readJsonObject(ctx.request));
  await saveConfig(ctx.env, config);
  return jsonResponse(200, config);
}

/**
 * Changes the fields the body names, on the configuration read from KV
 * directly (not this isolate's cached copy or the defaults it falls back
 * on: 503 `unavailable` when it cannot be read, `misconfigured` when it is
 * invalid). The fields not named are written back as KV shows them at this
 * location, possibly up to about 60 s old (KV's edge cache), so a change
 * made elsewhere within that time can be overwritten; KV has no
 * conditional write. Answers the configuration stored. Other Workers pick
 * it up as for PUT.
 */
async function patchConfig(ctx: RequestContext): Promise<Response> {
  const patch = await readJsonObject(ctx.request);
  const config = patchedConfig(await storedConfig(ctx.env), patch);
  await saveConfig(ctx.env, config);
  const fields: number = Object.keys(patch).length;
  log("info", "configuration patched", { requestId: ctx.requestId, fields });
  return jsonResponse(200, config);
}

async function getOidc(ctx: RequestContext): Promise<Response> {
  return jsonResponse(200, {
    oidc: publicOidcSettings(await loadOidcSettings(ctx.env)),
  });
}

/**
 * Replaces the OIDC settings, binding each subject to its client as it is
 * now (a client must exist first). Other Workers pick the change up within
 * about 90 seconds, as for the configuration. Idempotent.
 */
async function putOidc(ctx: RequestContext): Promise<Response> {
  const settings = await saveOidcSettings(
    ctx.env,
    await validateOidcSettings(
      await readJsonObject(ctx.request, MAX_OIDC_BODY_BYTES),
    ),
  );
  // How many, not which: subjects name Workers, keys are public anyway.
  const pinnedKeys: number = settings.keys.length;
  const subjects: number = settings.subjects.length;
  log("info", "oidc settings replaced", {
    requestId: ctx.requestId,
    pinnedKeys,
    subjects,
  });
  return jsonResponse(200, { oidc: publicOidcSettings(settings) });
}

async function deleteOidc(ctx: RequestContext): Promise<Response> {
  await deleteOidcSettings(ctx.env);
  log("info", "oidc settings deleted", { requestId: ctx.requestId });
  return new Response(null, { status: 204 });
}

async function getClients(ctx: RequestContext): Promise<Response> {
  const clients = await listClients(ctx.env);
  return jsonResponse(200, { clients });
}

/** The token is in this response only; it is not stored and not logged. */
async function postClient(ctx: RequestContext): Promise<Response> {
  const body = await readJsonObject(ctx.request, MAX_CREATE_CLIENT_BODY_BYTES);
  // A client created under the name of a deleted one starts free: the
  // deleted one's suspension, kept past its deletion, is cleared before
  // the record is written, so a failure to clear creates nothing (and
  // shows no token it would lose). Only once the request is valid and the
  // name is free: a refused create must not lift the suspension of the
  // client that holds the name (review: it did, undoing the kill switch).
  const created = await createClient(
    ctx.env,
    body["name"],
    body["scope"],
    body["policy"],
    (name) => clearSuspension(ctx.env, name),
  );
  // Not the prefixes, which are key and account id prefixes (G1): how many
  // there are, 0 for every key or account (a scope's list is never empty).
  const keyPrefixes: number = created.scope.keys?.length ?? 0;
  const accountPrefixes: number = created.scope.accounts?.length ?? 0;
  const client: string = created.name;
  const ledger: LedgerAccess = created.scope.ledger;
  const approvals: boolean = created.policy.approval !== null;
  const budget: boolean = created.policy.budget !== null;
  const delegation: boolean = created.policy.delegation;
  log("info", "api client created", {
    requestId: ctx.requestId,
    client,
    ledger,
    keyPrefixes,
    accountPrefixes,
    approvals,
    budget,
    delegation,
  });
  return jsonResponse(201, created);
}

/**
 * GET /admin/clients/<name>: the client as GET /admin/clients lists it,
 * its suspension with the reason (null when free), where its budgets
 * stand (null for none) and its live minted tokens (minted under this
 * record, not an earlier client of the name), each with where its own
 * budget stands: never a token or a hash. Read-only; 404 for a name with
 * no client. At most 2 + MAX_CHILDREN object calls (the suspension, one
 * per budget) and 1 + MAX_CHILDREN KV reads past the list.
 */
async function getClientRoute(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const client: string = validateName(name);
  const record = await clientByName(ctx.env, client);
  if (record === null) {
    throw new DomainError("not_found", "no such client");
  }
  const [suspension, budget, children] = await Promise.all([
    suspensionOfProposer(ctx.env, client),
    budgetView(ctx.env, record.policy.budget, budgetName(client)),
    childrenOfRecord(ctx.env, client, record),
  ]);
  const tokens = await Promise.all(
    children.map(async (child) => ({
      ...child,
      usage: await budgetView(
        ctx.env,
        child.budget,
        budgetName(client, child.id),
      ),
    })),
  );
  return jsonResponse(200, {
    client: {
      name: record.name,
      createdAt: record.createdAt,
      scope: record.scope,
      policy: record.policy,
    },
    suspension,
    budget,
    tokens,
  });
}

async function deleteClientRoute(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  await deleteClient(ctx.env, name);
  // Its child tokens stop working with it anyway (their parent's record
  // is gone); their records are deleted too, so none lingers in KV.
  const childTokens: number = await revokeChildren(ctx.env, name);
  // Its OAuth grants, now: their tokens are refused by this isolate's
  // next request and by every other within GRANT_CACHE_MS (I48), not
  // once the client record's deletion has propagated.
  const grants: number = await revokeGrants(ctx.env, name, null);
  // Its suspension stays: other isolates accept its token for up to two
  // minutes more (N4), and a suspended client deleted to stop it must
  // stay stopped meanwhile (found by the security audit). A client
  // created again under the name starts free (postClient).
  const client: string = name;
  log("info", "api client revoked", {
    requestId: ctx.requestId,
    client,
    childTokens,
    grants,
  });
  return new Response(null, { status: 204 });
}

/** The largest body POST /admin/clients/<name>/suspend reads. */
const MAX_SUSPEND_BODY_BYTES = 4_096;

/**
 * POST /admin/clients/<name>/suspend: the kill switch (worker/gate.ts).
 * For a client on the exact path, no write is admitted once it answers,
 * and `drained` says whether its writes admitted before have all ended
 * (when false, send it again: it waits again); for any other, its writes
 * and reads stop within 10 seconds, and `effectiveBy` says by when those
 * running will have ended. 404 for a name with no client. The reason is
 * stored for operators and never logged: it may name anything.
 */
async function suspendRoute(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const client: string = validateName(name);
  // An empty body is no reason.
  const raw = await readJsonObject(ctx.request, MAX_SUSPEND_BODY_BYTES);
  const terms = validateTerms(raw);
  const outcome = await suspendClient(ctx.env, client, terms);
  const drained: boolean = outcome.drained;
  const exact: boolean = outcome.exact;
  const inFlight: number = outcome.inFlight;
  const withReason: boolean = terms.reason !== null;
  const writesOnly: boolean = terms.scope === "writes";
  const withEnd: boolean = terms.until !== null;
  log("info", "api client suspended", {
    requestId: ctx.requestId,
    client,
    exact,
    drained,
    inFlight,
    withReason,
    writesOnly,
    withEnd,
  });
  return jsonResponse(200, { client, suspended: true, ...outcome });
}

/** POST /admin/clients/<name>/resume. Idempotent. */
async function resumeRoute(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const client: string = validateName(name);
  const lifted = await resumeClient(ctx.env, client);
  const wasSuspended: boolean = lifted.was;
  log("info", "api client resumed", {
    requestId: ctx.requestId,
    client,
    wasSuspended,
  });
  return jsonResponse(200, {
    client,
    suspended: false,
    wasSuspended,
    shards: lifted.shards,
  });
}

/** GET /admin/clients/<name>/activity: its log, and its suspension. */
async function activityRoute(
  ctx: RequestContext,
  name: string,
): Promise<Response> {
  const client = validateName(name);
  const query = activityQuery(ctx.url);
  const token = ctx.url.searchParams.get("token");
  const grant = ctx.url.searchParams.get("grant");
  if (token !== null && !/^[0-9a-f]{16}$/.test(token)) {
    throw new DomainError("invalid_request", "token must be a token id");
  }
  if (grant !== null && !/^[A-Za-z0-9_-]{22}$/.test(grant)) {
    throw new DomainError("invalid_request", "grant must be a grant id");
  }
  const page = await clientActivity(ctx.env, client, {
    ...query,
    ...activityFilter(ctx.url),
    tokenId: token,
    grantId: grant,
  });
  return jsonResponse(200, { client, ...page });
}

/** GET /admin/oauth/grants: every OAuth grant, or one client's. */
async function getOAuthGrants(ctx: RequestContext): Promise<Response> {
  const client = ctx.url.searchParams.get("client");
  const cursor = ctx.url.searchParams.get("cursor");
  if (client !== null && !CLIENT_NAME_PATTERN.test(client)) {
    throw new DomainError("invalid_request", "client must be a client name");
  }
  if (cursor !== null && !/^[A-Za-z0-9+/=_.-]{1,1024}$/.test(cursor)) {
    throw new DomainError(
      "invalid_request",
      "cursor must be one an earlier page gave",
    );
  }
  return jsonResponse(200, await listGrants(ctx.env, client, cursor));
}

/** Revokes one OAuth grant, or every grant of a client (`grant` null). */
async function deleteOAuthGrants(
  ctx: RequestContext,
  client: string,
  grant: string | null,
): Promise<Response> {
  const revoked: number = await revokeGrants(ctx.env, client, grant);
  log("info", "oauth grants revoked", {
    requestId: ctx.requestId,
    client,
    revoked,
  });
  return jsonResponse(200, { revoked });
}

/**
 * Asks every pooled coordinator (where approvals, change sets and sagas
 * are kept) at once, each call retried as idempotent reads are.
 */
function everyPoolCoordinator<T>(
  env: Cloudflare.Env,
  ask: (coordinator: DurableObjectStub<Coordinator>) => Promise<T>,
): Promise<T[]> {
  return Promise.all(
    Array.from({ length: COORDINATOR_POOL_SIZE }, (_, index) =>
      withRetry(() => ask(coordinatorStub(env, `pool#${index}`))),
    ),
  );
}

/**
 * GET /admin/approvals: the transfers waiting for approval, from every
 * pooled coordinator (where approvals are kept), oldest first, 100 at
 * most (each coordinator answers its oldest 100).
 */
async function getApprovals(ctx: RequestContext): Promise<Response> {
  const lists = await everyPoolCoordinator(
    ctx.env,
    async (coordinator): Promise<TransferStatus[]> =>
      await coordinator.listApprovals(),
  );
  const approvals = lists
    .flat()
    .sort((a, b) => (a.requestedAt ?? 0) - (b.requestedAt ?? 0))
    .slice(0, PENDING_LIST_LIMIT);
  return jsonResponse(200, { approvals });
}

/**
 * Refuses an operator decision that writes while the service is in
 * read-only mode for maintenance (docs/api.md: every write answers
 * `read_only` then): an approval commits a transfer's legs or a change
 * set's writes, a saga's retry or cancel writes as its client. A
 * decision that writes nothing (a reject, a saga's abandon) is not
 * refused. Every admin route that calls a coordinator decision that can
 * write calls this first (semguard `admin-decisions-refuse-read-only`).
 * @throws DomainError `read_only`.
 */
async function refuseWhenReadOnly(
  ctx: RequestContext,
  later: string,
): Promise<void> {
  if ((await loadConfig(ctx.env)).readOnly) {
    throw new DomainError(
      "read_only",
      `the service is in read-only mode for maintenance; ${later} later`,
    );
  }
}

/**
 * POST /admin/approvals/<id>/approve or /reject: the operator's decision.
 * Admin token only (route, src/index.ts): no data token reaches it
 * (THREAT-MODEL.md, I32). An approval commits the transfer, so it is
 * refused in maintenance mode; a rejection is not. Sent once, not
 * retried: a repeat is harmless (it answers `decided: false`), but the
 * first answer says who decided.
 */
async function decideApprovalRoute(
  ctx: RequestContext,
  approvalId: string,
  decision: "approve" | "reject",
): Promise<Response> {
  if (decision === "approve") {
    await refuseWhenReadOnly(ctx, "approve the transfer");
  }
  const coordinator = coordinatorOfApproval(ctx.env, approvalId);
  const result = unwrap(
    await coordinator.decideApproval(approvalId, decision, ctx.requestId),
  );
  const decided: boolean = result.decided;
  const outcome: string = result.transfer.status;
  log("info", "approval decided", {
    requestId: ctx.requestId,
    decision,
    decided,
    outcome,
  });
  return jsonResponse(200, result);
}

/**
 * GET /admin/changesets: the change sets waiting for review (or being
 * applied), from every pooled coordinator, oldest first, 100 at most
 * (each coordinator answers its oldest 100). Previews only.
 */
async function getChangesets(ctx: RequestContext): Promise<Response> {
  const lists = await everyPoolCoordinator(
    ctx.env,
    async (coordinator): Promise<ChangesetView[]> =>
      await coordinator.listChangesets(),
  );
  const changesets = lists
    .flat()
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, PENDING_LIST_LIMIT);
  return jsonResponse(200, { changesets: changesets.map(adminAnswerOf) });
}

/** GET /admin/changesets/<id>: one, with its staged values. */
async function getChangeset(
  ctx: RequestContext,
  id: string,
): Promise<Response> {
  const coordinator = coordinatorOfChangeset(ctx.env, id);
  const review = await withRetry(
    async (): Promise<ChangesetReview | null> =>
      await coordinator.changesetForReview(id),
  );
  if (review === null) {
    throw new DomainError("not_found", "no such change set");
  }
  return jsonResponse(200, { changeset: adminAnswerOf(review) });
}

/**
 * POST /admin/changesets/<id>/approve or /reject: the operator's
 * decision. Admin token only (route, src/index.ts): no data token, MCP
 * tool or minted token reaches it (THREAT-MODEL.md, I50). An approval
 * writes, so it is refused in maintenance mode, and its values are
 * checked against the schemas as they are now (a schema may have
 * changed since they were staged): a violation decides nothing. Sent
 * once, not retried: a repeat answers `decided: false`. The body may
 * carry `{ "note": "..." }` (at most MAX_DECISION_NOTE_CHARS), shown to
 * the agent with the change set; never logged.
 */
async function decideChangesetRoute(
  ctx: RequestContext,
  id: string,
  decision: "approve" | "reject",
): Promise<Response> {
  const note = noteOf(await readJsonObject(ctx.request));
  const coordinator = coordinatorOfChangeset(ctx.env, id);
  let proposer: string | null = null;
  let keys = 0;
  if (decision === "approve") {
    await refuseWhenReadOnly(ctx, "approve the change set");
    const review = await withRetry(
      async (): Promise<ChangesetReview | null> =>
        await coordinator.changesetForReview(id),
    );
    if (review === null) {
      throw new DomainError("not_found", "no such change set");
    }
    // A suspended agent's staged writes are not applied by accident: the
    // operator resumes it first, or rejects the change set (I45). This
    // answers early; the apply itself is admitted by the proposer's gate,
    // so a suspension after this check is not missed (changesets.ts).
    if ((await suspensionOfProposer(ctx.env, review.client)) !== null) {
      throw new DomainError(
        "client_suspended",
        "the client that proposed this change set is suspended: resume it first to apply its writes, or reject the change set",
      );
    }
    proposer = review.client;
    keys = review.writes.length;
    const schemas = await loadSchemas(ctx.env);
    throwViolations(
      review.writes
        .flatMap((write) =>
          write.value === null
            ? []
            : violationsOf(schemas, {
                key: write.key,
                text: write.value,
                size: utf8ByteLength(write.value),
              }),
        )
        .slice(0, MAX_VIOLATIONS),
    );
  }
  // The writes are the proposer's (`by`): its activity log records the
  // apply, as an operator's applying of its change set, through the
  // ticket the coordinator takes at its gate.
  const result = unwrap(
    await coordinator.decideChangeset(
      id,
      decision,
      ctx.requestId,
      note,
      proposer === null ? null : factsOf(ctx, keys),
    ),
  );
  const decided: boolean = result.decided;
  const outcome: string = result.changeset.state;
  log("info", "change set decided", {
    requestId: ctx.requestId,
    changesetRef: logRef(id),
    decision,
    decided,
    outcome,
  });
  return jsonResponse(200, {
    ...result,
    changeset: adminAnswerOf(result.changeset),
  });
}

/** The most sagas GET /admin/sagas answers. */
const ADMIN_SAGA_LIST_LIMIT = 100;

/**
 * GET /admin/sagas[?status=]: the sagas of every client, from every
 * pooled coordinator: the stuck ones first, then the newest, 100 at most.
 * `status=stuck` lists only those waiting for an operator.
 */
async function getSagas(ctx: RequestContext): Promise<Response> {
  const raw = ctx.url.searchParams.get("status");
  if (raw !== null && !SAGA_STATE_PATTERN.test(raw)) {
    throw new DomainError(
      "invalid_request",
      `status must be one of: ${SAGA_STATES.join(", ")}`,
    );
  }
  const state = sagaStateOf(raw);
  const lists = await everyPoolCoordinator(
    ctx.env,
    async (coordinator): Promise<SagaView[]> =>
      await coordinator.listAllSagas(state),
  );
  const sagas = lists
    .flat()
    .sort(
      (a, b) =>
        Number(b.state === "stuck") - Number(a.state === "stuck") ||
        // semguard: -clock-orders-nothing -- a listing's display order across objects, which share no sequence; nothing is decided by it
        b.createdAt - a.createdAt,
    )
    .slice(0, ADMIN_SAGA_LIST_LIMIT);
  return jsonResponse(200, { sagas: sagas.map(sagaAnswerOf) });
}

/** GET /admin/sagas/<id>: any saga, step by step. */
async function getSagaRoute(
  ctx: RequestContext,
  id: string,
): Promise<Response> {
  const saga = await withRetry(
    async (): Promise<SagaView | null> =>
      await coordinatorOfSaga(ctx.env, id).sagaForReview(id),
  );
  if (saga === null) {
    throw new DomainError("not_found", "no such saga");
  }
  return jsonResponse(200, { saga: sagaAnswerOf(saga) });
}

/**
 * POST /admin/sagas/<id>/cancel, /retry or /abandon: the operator's
 * hand on a saga. Cancel stops a running one (it compensates what it
 * applied); retry puts a stuck one back where it stood, its attempts
 * reset; abandon ends a stuck one, the operator taking over what is left
 * (the body may carry `{ "note" }`, kept with it). Sent once, not
 * retried; a repeat answers `changed: false`. A retry or a cancel writes
 * as the saga's client, through its gate (a suspended client's saga
 * still waits), so it is refused in maintenance mode.
 */
async function sagaActionRoute(
  ctx: RequestContext,
  id: string,
  action: "cancel" | "retry" | "abandon",
): Promise<Response> {
  const note = noteOf(await readJsonObject(ctx.request));
  if (action !== "abandon") {
    await refuseWhenReadOnly(ctx, "act on the saga");
  }
  const coordinator = coordinatorOfSaga(ctx.env, id);
  if (action === "cancel") {
    const result = unwrap(
      await coordinator.cancelSagaAsOperator(id, ctx.requestId),
    );
    return jsonResponse(200, {
      changed: result.cancelled,
      saga: sagaAnswerOf(result.saga),
    });
  }
  const result = unwrap(
    await coordinator.resolveSaga(id, action, note, ctx.requestId),
  );
  const changed: boolean = result.changed;
  log("info", "saga resolved", {
    requestId: ctx.requestId,
    sagaRef: logRef(id),
    action,
    changed,
  });
  return jsonResponse(200, {
    changed: result.changed,
    saga: sagaAnswerOf(result.saga),
  });
}

/** Longest note an operator may give with a decision, in characters. */
export const MAX_DECISION_NOTE_CHARS = 1_000;

/** A decision's body: nothing, or `{ note }`. */
function noteOf(body: Record<string, unknown>): string | null {
  const { note, ...rest } = body;
  if (Object.keys(rest).length > 0) {
    throw new DomainError("invalid_request", "a decision takes only a note");
  }
  if (note === undefined || note === null) {
    return null;
  }
  if (
    typeof note !== "string" ||
    note.length > MAX_DECISION_NOTE_CHARS ||
    !note.isWellFormed()
  ) {
    throw new DomainError(
      "invalid_request",
      `note must be text of at most ${MAX_DECISION_NOTE_CHARS} characters`,
    );
  }
  return note === "" ? null : note;
}

async function getSchemas(ctx: RequestContext): Promise<Response> {
  return jsonResponse(200, {
    schemas: listedSchemas(await loadSchemas(ctx.env)),
  });
}

/**
 * PUT /admin/schemas/<prefix>[?mode=enforce|warn]: stores the body as
 * the prefix's schema (`enforce`, the default) or as its candidate
 * (`warn`: checked, violations reported to writers, nothing refused),
 * after compiling it (an unsupported keyword is refused). Other Workers
 * apply it within about a minute.
 */
async function putSchema(
  ctx: RequestContext,
  prefix: string,
): Promise<Response> {
  const mode = schemaModeOf(ctx);
  const schema = await readJsonValue(ctx);
  const schemas = await saveSchema(ctx.env, prefix, schema, mode);
  const count: number = schemas.length;
  log("info", "key schema stored", { requestId: ctx.requestId, count });
  return jsonResponse(200, { schemas });
}

/** `?mode=`: `enforce` (the default) or `warn` (the candidate). */
function schemaModeOf(ctx: RequestContext): SchemaMode {
  const params = ctx.url.searchParams;
  if (params.get("mode") === "warn") {
    return "warn";
  }
  if (params.get("mode") === null || params.get("mode") === "enforce") {
    return "enforce";
  }
  throw new DomainError("invalid_request", "mode must be enforce or warn");
}

/** The body of PUT /admin/schemas/<prefix>: any JSON (true, false, an object). */
async function readJsonValue(ctx: RequestContext): Promise<unknown> {
  // Room for whitespace; the schema itself is measured as stored.
  const text = await readBodyText(ctx.request, MAX_SCHEMA_BYTES * 2);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DomainError("invalid_request", "the body is not valid JSON");
  }
}

async function deleteSchemaRoute(
  ctx: RequestContext,
  prefix: string,
): Promise<Response> {
  const mode = schemaModeOf(ctx);
  const deleted: boolean = await deleteSchema(ctx.env, prefix, mode);
  log("info", "key schema deleted", { requestId: ctx.requestId, deleted });
  return jsonResponse(200, { deleted });
}

/**
 * Routes a path below /admin. Returns null when no admin route matches.
 */
export function handleAdmin(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response | null {
  const [first, name, action, ...rest] = segments;
  if (first === "shards" && name !== undefined && action !== undefined) {
    return rest.length === 0 ? handleShardAdmin(ctx, name, action) : null;
  }
  if (first === "oauth" && name === "grants") {
    const [grant, ...more] = rest;
    if (action === undefined) {
      return dispatch(ctx, { GET: getOAuthGrants });
    }
    if (more.length > 0) {
      return null;
    }
    // semguard: -validated-path-params -- revokeGrants validates the client name and grant id (worker/oauth.ts) before it touches KV
    const revoke = () => deleteOAuthGrants(ctx, action, grant ?? null);
    return dispatch(ctx, { DELETE: revoke });
  }
  if (
    first === "approvals" &&
    name !== undefined &&
    (action === "approve" || action === "reject") &&
    rest.length === 0
  ) {
    const approvalId = validateApprovalId(name);
    const decision = action === "approve" ? "approve" : "reject";
    return dispatch(ctx, {
      POST: () => decideApprovalRoute(ctx, approvalId, decision),
    });
  }
  if (
    first === "clients" &&
    name !== undefined &&
    action !== undefined &&
    rest.length === 0
  ) {
    // semguard: -validated-path-params -- each route validates the name (clients.ts, validateName) first
    const client = name;
    if (action === "suspend") {
      return dispatch(ctx, { POST: () => suspendRoute(ctx, client) });
    }
    if (action === "resume") {
      return dispatch(ctx, { POST: () => resumeRoute(ctx, client) });
    }
    if (action === "activity") {
      return dispatch(ctx, { GET: () => activityRoute(ctx, client) });
    }
    return null;
  }
  if (first === "changesets" && name !== undefined) {
    const id = validateChangesetId(name);
    if (action === undefined) {
      return dispatch(ctx, { GET: () => getChangeset(ctx, id) });
    }
    if ((action === "approve" || action === "reject") && rest.length === 0) {
      const decision = action === "approve" ? "approve" : "reject";
      return dispatch(ctx, {
        POST: () => decideChangesetRoute(ctx, id, decision),
      });
    }
    return null;
  }
  if (first === "sagas" && name !== undefined && rest.length === 0) {
    const id = validateSagaId(name);
    if (action === undefined) {
      return dispatch(ctx, { GET: () => getSagaRoute(ctx, id) });
    }
    if (action === "cancel" || action === "retry" || action === "abandon") {
      const chosen = action;
      return dispatch(ctx, {
        POST: () => sagaActionRoute(ctx, id, chosen),
      });
    }
    return null;
  }
  if (first === "placements" && name !== undefined && rest.length === 0) {
    const id = validatePlacementId(name);
    if (action === undefined) {
      return dispatch(ctx, {
        GET: () => getPlacement(ctx, id),
        DELETE: () => deletePlacement(ctx, id),
      });
    }
    if (action === "migrate") {
      return dispatch(ctx, {
        POST: () => postMigration(ctx, id),
        DELETE: () => deleteMigration(ctx, id),
      });
    }
    return null;
  }
  if (first === "search" || first === "push") {
    // The feeds (search index, change push): routes/backup.ts.
    return handleFeedAdmin(ctx, first, segments.slice(1));
  }
  if (first === "schemas" && name !== undefined) {
    // A prefix may hold slashes: everything after /admin/schemas/.
    const prefix = segments.slice(1).join("/");
    // semguard: -validated-path-params -- saveSchema and deleteSchema validate the prefix (validateSchemaPrefix, worker/schemas.ts) before anything else
    const target = prefix;
    return dispatch(ctx, {
      PUT: () => putSchema(ctx, target),
      DELETE: () => deleteSchemaRoute(ctx, target),
    });
  }
  if (first === "clients" && name !== undefined && action === undefined) {
    // semguard: -validated-path-params -- deleteClient and getClientRoute validate the name (clients.ts, validateName) before they touch KV
    const client = name;
    return dispatch(ctx, {
      GET: () => getClientRoute(ctx, client),
      DELETE: () => deleteClientRoute(ctx, client),
    });
  }
  if (
    first === "cluster-restore" &&
    name === "promote" &&
    action === undefined
  ) {
    return dispatch(ctx, { POST: postClusterPromote });
  }
  if (segments.length !== 1) {
    return null;
  }
  if (segments[0] === "cluster-restore") {
    return dispatch(ctx, {
      POST: postClusterRestore,
      DELETE: deleteClusterRestore,
    });
  }
  if (segments[0] === "clients") {
    return dispatch(ctx, { GET: getClients, POST: postClient });
  }
  if (segments[0] === "approvals") {
    return dispatch(ctx, { GET: getApprovals });
  }
  if (segments[0] === "changesets") {
    return dispatch(ctx, { GET: getChangesets });
  }
  if (segments[0] === "sagas") {
    return dispatch(ctx, { GET: getSagas });
  }
  if (segments[0] === "schemas") {
    return dispatch(ctx, { GET: getSchemas });
  }
  if (segments[0] === "restore-keys") {
    return dispatch(ctx, {
      POST: async () => jsonResponse(200, await restoreKeys(ctx)),
    });
  }
  if (segments[0] === "shard-map") {
    return dispatch(ctx, { GET: getShardMap });
  }
  if (segments[0] === "placements") {
    return dispatch(ctx, { GET: getPlacements, POST: postPlacement });
  }
  if (segments[0] === "rebalance") {
    return dispatch(ctx, { POST: postRebalance, DELETE: deleteRebalance });
  }
  if (segments[0] === "audit") {
    return dispatch(ctx, { GET: getAudit });
  }
  if (segments[0] === "orphan-sweep") {
    return dispatch(ctx, { GET: getOrphanSweep, POST: postOrphanSweep });
  }
  if (segments[0] === "config") {
    return dispatch(ctx, {
      GET: getConfig,
      PUT: putConfig,
      PATCH: patchConfig,
    });
  }
  if (segments[0] === "oidc") {
    return dispatch(ctx, { GET: getOidc, PUT: putOidc, DELETE: deleteOidc });
  }
  return null;
}
