/**
 * Branches: a copy-on-write overlay of a key prefix an agent experiments
 * in, then proposes as a change set for a person to approve, or throws
 * away (kv/branches.ts holds them; docs/api.md "Branches").
 *
 *   POST   /branches                         { prefix, ttlSeconds? } -> 201 the branch
 *   GET    /branches/<id>?prefix=<p>         the branch and its diff
 *   DELETE /branches/<id>?prefix=<p>         throw it away
 *   POST   /branches/<id>/changeset?prefix=<p>  propose it (Idempotency-Key required)
 *   GET, HEAD, PUT, DELETE /branches/<id>/kv/<key>   a key, through the branch
 *   GET    /branches/<id>/kv?prefix=<p>      a listing, through the branch
 *   POST   /branches/<id>/batch/get          { keys }, through the branch
 *
 * A branch is read and written under its own paths, which no release
 * from before branches serves: such a release answers 404 there, never a
 * write of the live keys, so a rollback fails closed. The header of the
 * first design, X-Stratadb-Branch, is refused on every route
 * (routes/data.ts). A branch covers keys, not the ledger, leases,
 * queues, transactions, undo, search or the change feed.
 *
 * A management request names the branch's prefix so that the Worker can
 * check it against the token's scope, and route it, before any shard is
 * called (THREAT-MODEL.md, I5, I7, I9); a key-value request on a branch
 * is checked and routed by its key, as on the base. The shard holding the
 * branch answers only its own client's (and that client's minted tokens',
 * each within its own scope; I65).
 *
 * Every request here but the reads is a write in routes/data.ts's sense:
 * it goes through the client's gate (suspension, the kill switch, write
 * budgets), is refused for a read-only client and in maintenance, and
 * has no dry run (a branch is a rehearsal already). A branch write is
 * checked against its key's schema as a PUT is; it is not refused by the
 * policy's `requireChangesets`, since what it writes reaches the base
 * only as a change set (I66).
 *
 * Versions: a branch numbers its own writes, so its ETags read `"b<n>"`,
 * never `"<n>"`, the base's form, and a branch read is never cached.
 * `If-Match: "b<n>"` on a branch write names the branch's version of the
 * key; `If-Match: "<n>"` names the base's version now and rebases the key
 * on it (kv/branches.ts).
 */

import { bindingOf } from "../core/client-id";
import { sha256Hex } from "../core/digest";
import { randomHex } from "../core/ids";
import { DomainError, unwrap, type Result } from "../core/errors";
import { withRetry } from "../core/retry";
import {
  MAX_BATCH_KEYS,
  MAX_KEY_BYTES,
  MAX_VALUE_BYTES,
  maxJsonArray,
  validateKey,
  validatePrefix,
} from "../core/validation";
import {
  callOwner,
  callSharedOwner,
  NOT_COLOCATED,
  routingMap,
} from "../cluster/router";
import { slotPartOf } from "../cluster/shard-map";
import {
  coordinatorFor,
  coordinatorOfChangeset,
} from "../coordinator/coordinator";
import {
  DEFAULT_CHANGESET_TTL_SECONDS,
  MAX_CHANGESET_TTL_SECONDS,
  MIN_CHANGESET_TTL_SECONDS,
  type ChangesetView,
  type DiffEntry,
  type StagedWrite,
} from "../coordinator/changesets";
import {
  DEFAULT_BRANCH_TTL_SECONDS,
  MAX_BRANCH_TTL_SECONDS,
  MIN_BRANCH_TTL_SECONDS,
  validateBranchId,
  type BranchContents,
  type BranchItem,
  type BranchCondition,
  type BranchView,
  type BranchWrite,
} from "../kv/branches";
import {
  AUTO_KEY_PREFIX,
  MAX_SCAN_LIMIT,
  prefixSlot,
  type KvItem,
} from "../kv/kv";
import {
  dispatch,
  jsonResponse,
  readBodyBytes,
  readJsonObject,
  tryDecodeUtf8,
  type RequestContext,
} from "../worker/http";
import {
  requireValidValues,
  withSchemaWarnings,
  type KeyViolation,
} from "../worker/schemas";
import {
  optionalIdempotencyKey,
  requiredIdempotencyKey,
  requireKeys,
  requirePrefix,
} from "../worker/scope";
import { answerOf, diffEntryOf } from "./changesets";
import {
  answerRead,
  itemJson,
  TTL_HEADER,
  ttlMsOf,
  writeConditionOf,
} from "./kv";
import { REPLAYED_HEADER } from "./ledger";
import { FENCE_HEADER } from "./leases";

/** Response header of a read on a branch: whether the value is the branch's. */
export const BRANCHED_HEADER = "x-stratadb-branched";

const MILLISECONDS_PER_SECOND = 1_000;

/** Items one listing page returns when the client does not say. */
const DEFAULT_LIST_LIMIT = 100;

/** Largest batch read body: the keys at their longest, and wrapper. */
const MAX_BATCH_BODY_BYTES = 256 + maxJsonArray(MAX_BATCH_KEYS, MAX_KEY_BYTES);

function invalid(reason: string): DomainError {
  return new DomainError("invalid_request", reason);
}

/** A new branch id: "br_" and 24 random hex digits. */
function newBranchId(): string {
  return `br_${randomHex(12)}`;
}

/**
 * A branch's prefix: well-formed, with a whole {hash tag}. The caller
 * checks it against the token's scope (requirePrefix) next.
 * @throws DomainError `invalid_request`.
 */
function branchPrefix(raw: unknown): string {
  if (typeof raw !== "string" || raw === "") {
    throw invalid("prefix is required: the branch's key prefix");
  }
  validatePrefix(raw);
  prefixSlot(raw);
  return raw;
}

/** The `prefix` query parameter of a request on one branch. */
function prefixParam(ctx: RequestContext): string {
  const raw = ctx.url.searchParams.get("prefix");
  if (raw === null) {
    throw invalid("prefix is required: the branch's key prefix");
  }
  validatePrefix(raw);
  return branchPrefix(raw);
}

function secondsOf(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  const seconds = raw ?? fallback;
  if (
    typeof seconds !== "number" ||
    !Number.isSafeInteger(seconds) ||
    seconds < min ||
    seconds > max
  ) {
    throw invalid(`${name} must be an integer from ${min} to ${max}`);
  }
  return seconds;
}

/** A branch as the routes answer it. */
function branchJson(view: BranchView): Record<string, unknown> {
  return {
    id: view.id,
    prefix: view.prefix,
    status: view.state,
    createdAt: view.createdAt,
    expiresAt: view.expiresAt,
    keys: view.keys,
    changeset: view.changeset,
  };
}

/** POST /branches: makes a branch of a prefix in the token's scope. */
async function postBranch(ctx: RequestContext): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  const { prefix: rawPrefix, ttlSeconds, ...rest } = body;
  if (Object.keys(rest).length > 0) {
    throw invalid("a branch takes only prefix and ttlSeconds");
  }
  const prefix = branchPrefix(rawPrefix);
  requirePrefix(ctx, prefix);
  const ttl = secondsOf(
    ttlSeconds,
    DEFAULT_BRANCH_TTL_SECONDS,
    MIN_BRANCH_TTL_SECONDS,
    MAX_BRANCH_TTL_SECONDS,
    "ttlSeconds",
  );
  // A random id per branch made; the shard answers the branch an earlier
  // request with the same Idempotency-Key made, if any.
  const id = newBranchId();
  // A key made for this request (none sent) is never sent again: no record.
  const stored = await optionalIdempotencyKey(ctx);
  const idempotencyKey = stored.startsWith(AUTO_KEY_PREFIX) ? null : stored;
  const view = await callOwner(ctx.env, [prefix], (shard) =>
    shard.createBranch({
      id,
      client: ctx.client,
      prefix,
      ttlMs: ttl * MILLISECONDS_PER_SECOND,
      clientId: ctx.clientId ?? null,
      clientCreatedAt: ctx.clientCreatedAt ?? null,
      ...(idempotencyKey === null
        ? {}
        : {
            idempotencyKey,
            fingerprint: JSON.stringify([prefix, ttl]),
          }),
    }),
  );
  // A replay answers the branch as it stands (an old shard does not say).
  return view.replayed === true
    ? jsonResponse(200, branchJson(view), { [REPLAYED_HEADER]: "true" })
    : jsonResponse(201, branchJson(view));
}

/**
 * The diff of a branch: each key it wrote, as a change set's diff shows
 * it, against the base now. `version` is the base version the branch's
 * write was made over, which a proposal requires; where the base has
 * moved on since, `baseChanged` is true and `now` its version now.
 */
function diffOf(
  contents: BranchContents,
  warnings: readonly KeyViolation[],
): DiffEntry[] {
  return contents.entries.map((entry, index) => {
    const now = contents.base[index] as KvItem;
    const shown = diffEntryOf(
      entry,
      entry.ttlMs,
      now.version === null ? undefined : now,
      warnings,
    );
    return entry.baseVersion === now.version && entry.baseWritten !== true
      ? shown
      : {
          ...shown,
          version: entry.baseVersion,
          baseChanged: true,
          now: now.version,
        };
  });
}

/** GET /branches/<id>?prefix=: the caller's branch and its diff. */
async function getBranch(ctx: RequestContext, id: string): Promise<Response> {
  const prefix = prefixParam(ctx);
  requirePrefix(ctx, prefix);
  const contents = await callOwner(ctx.env, [prefix], (shard) =>
    shard.branchDiff(
      id,
      ctx.client,
      prefix,
      ctx.clientCreatedAt ?? null,
      ctx.clientId ?? null,
    ),
  );
  return jsonResponse(200, {
    ...branchJson(contents.branch),
    diff: diffOf(contents, []),
  });
}

/** DELETE /branches/<id>?prefix=: throws the branch away. */
async function deleteBranch(
  ctx: RequestContext,
  id: string,
): Promise<Response> {
  const prefix = prefixParam(ctx);
  requirePrefix(ctx, prefix);
  let discarded: boolean;
  try {
    discarded = await callOwner(ctx.env, [prefix], (shard) =>
      shard.discardBranch(
        id,
        ctx.client,
        prefix,
        undefined,
        ctx.clientCreatedAt ?? null,
        ctx.clientId ?? null,
      ),
    );
  } catch (error) {
    if (!(error instanceof DomainError && error.code === "branch_closed")) {
      throw error;
    }
    discarded = await discardUnstaged(ctx, id, prefix, error);
  }
  return jsonResponse(200, { id, discarded });
}

/**
 * A branch being proposed, which a proposal left stuck (its coordinator
 * refused it, and will again): it may go only if nothing of this
 * client's was staged under its proposal's key. The key's coordinator
 * answers that and, in the same step, holds the key against staging
 * (`reserveBranchDiscard`), so a proposal still in flight is refused
 * rather than staging a change set after the discard answered. Anything
 * staged: refused, `closed`, as before. A coordinator from before the
 * RPC throws, and the discard is refused.
 */
async function discardUnstaged(
  ctx: RequestContext,
  id: string,
  prefix: string,
  closed: DomainError,
): Promise<boolean> {
  const key = await callOwner(ctx.env, [prefix], (shard) =>
    shard.branchProposalKey(
      id,
      ctx.client,
      prefix,
      ctx.clientCreatedAt ?? null,
      ctx.clientId ?? null,
    ),
  );
  if (key === null) {
    // Proposed (or no longer proposing): its refusal stands.
    throw closed;
  }
  // A reservation, not a check: once it answers, a proposal still in
  // flight under the key can no longer stage.
  const reserved = await withRetry(
    async (): Promise<boolean> =>
      await coordinatorFor(ctx.env, key).reserveBranchDiscard(
        key,
        ctx.client,
        id,
        bindingOf(ctx.clientId, ctx.clientCreatedAt),
      ),
  );
  if (!reserved) {
    throw new DomainError(
      "branch_closed",
      "the branch's proposal staged a change set: send the proposal again with its Idempotency-Key to follow it",
    );
  }
  return callOwner(ctx.env, [prefix], (shard) =>
    shard.discardBranch(
      id,
      ctx.client,
      prefix,
      key,
      ctx.clientCreatedAt ?? null,
      ctx.clientId ?? null,
    ),
  );
}

/**
 * POST /branches/<id>/changeset?prefix=: proposes what the branch wrote
 * as a change set (routes/changesets.ts), each key required to be still
 * at the base version the branch's write was made over. The branch is
 * closed to writes first, so the change set holds exactly what it wrote;
 * a refusal (a base write since, a schema violation, nothing to propose,
 * a coordinator's limit) opens it again, and the same request again (its
 * Idempotency-Key) finishes or answers what the first did.
 */
async function proposeBranch(
  ctx: RequestContext,
  id: string,
): Promise<Response> {
  const prefix = prefixParam(ctx);
  requirePrefix(ctx, prefix);
  const proposalKey = await requiredIdempotencyKey(ctx);
  const body = await readJsonObject(ctx.request);
  const { ttlSeconds, ...rest } = body;
  if (Object.keys(rest).length > 0) {
    throw invalid("a branch's proposal takes only ttlSeconds");
  }
  const ttl = secondsOf(
    ttlSeconds,
    DEFAULT_CHANGESET_TTL_SECONDS,
    MIN_CHANGESET_TTL_SECONDS,
    MAX_CHANGESET_TTL_SECONDS,
    "ttlSeconds",
  );
  const contents = await callOwner(ctx.env, [prefix], (shard) =>
    shard.freezeBranch(
      id,
      ctx.client,
      prefix,
      proposalKey,
      ctx.clientCreatedAt ?? null,
      ctx.clientId ?? null,
    ),
  );
  const proposed = contents.branch.changeset;
  if (proposed !== null) {
    return replayProposal(ctx, contents.branch, proposed);
  }
  let planned: Proposal;
  try {
    planned = await plan(ctx, id, contents, ttl);
  } catch (error) {
    // Refused before the coordinator was asked: nothing can have been
    // staged, so the branch takes writes again. Once it was asked, only
    // its definite refusal opens it (below): after an unknown outcome the
    // same request again finishes the proposal or answers what the first
    // did.
    if (error instanceof DomainError && error.code !== "unavailable") {
      await callOwner(ctx.env, [prefix], (shard) =>
        shard.reopenBranch(
          id,
          ctx.client,
          prefix,
          proposalKey,
          ctx.clientCreatedAt ?? null,
          ctx.clientId ?? null,
        ),
      );
    }
    throw error;
  }
  let changeset: ChangesetView;
  let replayed: boolean;
  try {
    ({ changeset, replayed } = await submit(ctx, id, proposalKey, planned));
  } catch (error) {
    // A definite refusal by the coordinator (a limit, a malformed
    // proposal): it staged nothing, so the branch takes writes again
    // (review: it stayed closed). Not an unknown outcome, which may have
    // staged it; nor `idempotency_conflict`, whose change set under the
    // key may be this branch's own, proposed before with another
    // ttlSeconds: a discard settles that one (by where it was proposed
    // from, which the coordinator compares).
    if (
      error instanceof DomainError &&
      error.code !== "unavailable" &&
      error.code !== "idempotency_conflict"
    ) {
      await callOwner(ctx.env, [prefix], (shard) =>
        shard.reopenBranch(
          id,
          ctx.client,
          prefix,
          proposalKey,
          ctx.clientCreatedAt ?? null,
          ctx.clientId ?? null,
        ),
      );
    }
    throw error;
  }
  let view: BranchView | null;
  try {
    view = await callOwner(ctx.env, [prefix], (shard) =>
      shard.markBranchProposed(
        id,
        ctx.client,
        prefix,
        proposalKey,
        changeset.id,
        ctx.clientCreatedAt ?? null,
        ctx.clientId ?? null,
      ),
    );
  } catch (error) {
    if (!(error instanceof DomainError && error.code === "branch_not_found")) {
      throw error;
    }
    // Gone since it was frozen (a promotion or a restore dropped it): the
    // change set was staged all the same, and is what to follow.
    view = null;
  }
  // Staged by an earlier attempt that did not get as far as marking the
  // branch: answered as the replay it is (review: as 201, a new one).
  return jsonResponse(
    replayed ? 200 : 201,
    {
      ...answerOf(changeset),
      branch: view === null ? null : branchJson(view),
    },
    replayed ? { [REPLAYED_HEADER]: "true" } : {},
  );
}

/** A proposal, checked and ready for the coordinator. */
interface Proposal {
  readonly writes: readonly StagedWrite[];
  readonly diff: readonly DiffEntry[];
  readonly fingerprint: string;
  readonly ttlSeconds: number;
}

/**
 * Checks a frozen branch's writes as a change set (base versions, scope,
 * schemas), before the coordinator is asked.
 */
async function plan(
  ctx: RequestContext,
  id: string,
  contents: BranchContents,
  ttlSeconds: number,
): Promise<Proposal> {
  const changed = contents.entries.flatMap((entry, index) => {
    const now = (contents.base[index] as KvItem).version;
    // Absent now, but created (and deleted) on the base since the branch
    // read it absent: changed all the same (kv/branches.ts baseWritten).
    return entry.baseVersion === now && entry.baseWritten !== true
      ? []
      : [{ key: entry.key, branched: entry.baseVersion, now }];
  });
  if (changed.length > 0) {
    throw new DomainError(
      "transaction_conflict",
      "keys the branch wrote have changed on the base since: read each on the base, write it on the branch with If-Match set to that version (for a key the base does not have, delete it on the branch, then write it with If-None-Match: *), then propose again",
      { changed },
    );
  }
  // A delete of a key the base does not have changes nothing.
  const kept = contents.entries
    .map((entry, index) => ({ entry, now: contents.base[index] as KvItem }))
    .filter(({ entry, now }) => entry.value !== null || now.version !== null);
  if (kept.length === 0) {
    throw invalid(
      "the branch changes nothing on the base: there is nothing to propose",
    );
  }
  const keys = kept.map(({ entry }) => entry.key);
  // Within the prefix, already in scope; a minted token's own scope may
  // be narrower than the prefix the branch was made with.
  requireKeys(ctx, keys);
  const warnings = await requireValidValues(
    ctx,
    kept.flatMap(({ entry }) =>
      entry.value === null
        ? []
        : [
            {
              key: entry.key,
              text: entry.value,
              size: new TextEncoder().encode(entry.value).byteLength,
            },
          ],
    ),
  );
  const snapshot = contents.snapshot;
  const writes: StagedWrite[] = kept.map(({ entry }) => ({
    key: entry.key,
    value: entry.value,
    ttlMs: entry.ttlMs,
    version: entry.baseVersion,
    // Held absent since the branch read it so (kv/branches.ts
    // writeBranch), or, for a row from before that, since the freeze
    // (holdProposed): the commit requires it never written since.
    ...(entry.baseVersion === null && (entry.baseSeq ?? snapshot) !== undefined
      ? { since: entry.baseSeq ?? snapshot }
      : {}),
  }));
  const diff = diffOf(
    {
      ...contents,
      entries: kept.map(({ entry }) => entry),
      base: kept.map(({ now }) => now),
    },
    warnings,
  );
  const fingerprint = await sha256Hex(
    JSON.stringify([
      "branch",
      id,
      ttlSeconds,
      writes.map((write) => [
        write.key,
        write.value,
        write.ttlMs,
        write.version,
      ]),
    ]),
  );
  return { writes, diff, fingerprint, ttlSeconds };
}

/** Stages a planned proposal as a change set, or finds it staged. */
async function submit(
  ctx: RequestContext,
  id: string,
  proposalKey: string,
  proposal: Proposal,
): Promise<{ changeset: ChangesetView; replayed: boolean }> {
  return unwrap(
    await withRetry(
      async (): Promise<
        Result<{ changeset: ChangesetView; replayed: boolean }>
      > =>
        await coordinatorFor(ctx.env, proposalKey).proposeChangeset({
          proposedFrom: `branch:${id}`,
          client: ctx.client,
          credential: {
            clientId: ctx.clientId ?? null,
            clientCreatedAt: ctx.clientCreatedAt ?? null,
            tokenId: ctx.delegation?.id ?? null,
            grantId: ctx.grantId ?? null,
            secretFingerprint: ctx.secretFingerprint ?? null,
          },
          idempotencyKey: proposalKey,
          fingerprint: proposal.fingerprint,
          ttlMs: proposal.ttlSeconds * MILLISECONDS_PER_SECOND,
          writes: proposal.writes,
          diff: proposal.diff,
        }),
    ),
  );
}

/** A proposal sent again once the branch was proposed: its change set. */
async function replayProposal(
  ctx: RequestContext,
  branch: BranchView,
  changesetId: string,
): Promise<Response> {
  const changeset = await withRetry(
    async (): Promise<ChangesetView | null> =>
      // semguard: -scoped-data-routes -- the branch's prefix was checked against the token's scope (requirePrefix, proposeBranch) before the shard was called, and the coordinator answers only the caller's own client's change set
      await coordinatorOfChangeset(ctx.env, changesetId).changesetStatus(
        changesetId,
        ctx.client,
        bindingOf(ctx.clientId, ctx.clientCreatedAt),
      ),
  );
  if (changeset === null) {
    throw new DomainError(
      "branch_closed",
      `the branch was proposed as change set ${changesetId}, which is no longer kept; discard the branch`,
    );
  }
  return jsonResponse(
    200,
    { ...answerOf(changeset), branch: branchJson(branch) },
    { [REPLAYED_HEADER]: "true" },
  );
}

// Key-value requests on a branch.

/** A branch version's ETag: `"b<n>"`, never a base version's `"<n>"`. */
function branchTag(version: number): string {
  return `"b${version}"`;
}

/** If-Match `"b<n>"`: a branch version. */
const BRANCH_ETAG_PATTERN = /^"?b(\d{1,15})"?$/;

/**
 * The condition of a write on a branch: If-None-Match `*` (absent from
 * the branch's view), If-Match `"b<n>"` (the branch's version of the
 * key) or If-Match `"<n>"` (the base's version now: a rebase).
 * @throws DomainError `invalid_request`.
 */
function branchConditionOf(request: Request): BranchCondition {
  const ifMatch = request.headers.get("if-match");
  const version =
    ifMatch === null
      ? undefined
      : BRANCH_ETAG_PATTERN.exec(ifMatch.trim())?.[1];
  if (version !== undefined) {
    if (request.headers.get("if-none-match") !== null) {
      throw invalid("send either If-Match or If-None-Match, not both");
    }
    return { kind: "branchVersion", version: Number(version) };
  }
  return writeConditionOf(request);
}

/** GET or HEAD /kv/<key> on a branch: never cached. */
async function readOnBranch(
  ctx: RequestContext,
  id: string,
  key: string,
): Promise<Response> {
  if (ctx.url.searchParams.has("snapshot")) {
    throw invalid("a read on a branch is of now: it takes no snapshot");
  }
  const read = await callOwner(ctx.env, [key], (shard) =>
    shard.branchRead(
      id,
      ctx.client,
      [key],
      ctx.clientCreatedAt ?? null,
      ctx.clientId ?? null,
    ),
  );
  const item = read.items[0] as BranchItem;
  const branched = item.branched === true;
  return answerRead(
    ctx,
    { item, snapshot: read.snapshot, cache: "bypass" },
    {
      [BRANCHED_HEADER]: branched ? "true" : "false",
      "cache-control": "private, no-store",
    },
    // The base's own value keeps its base ETag: an If-Match with it
    // rebases the key on a write.
    branched ? branchTag : (version) => `"${version}"`,
  );
}

/** PUT or DELETE /kv/<key> on a branch. */
async function writeOnBranch(
  ctx: RequestContext,
  id: string,
  key: string,
  deletes: boolean,
): Promise<Response> {
  if (ctx.request.headers.get(FENCE_HEADER) !== null) {
    throw invalid("a write on a branch takes no lease fence");
  }
  const condition = branchConditionOf(ctx.request);
  const idempotencyKey = await optionalIdempotencyKey(ctx);
  let write: BranchWrite;
  let warnings: KeyViolation[] = [];
  if (deletes) {
    write = { key, value: null, ttlMs: null, condition };
  } else {
    const ttlMs = ttlMsOf(ctx.request.headers.get(TTL_HEADER));
    const bytes = await readBodyBytes(ctx.request, MAX_VALUE_BYTES);
    const text = tryDecodeUtf8(bytes);
    if (text === null) {
      throw invalid(
        "a branch holds text values of up to 64 KiB, what a change set can stage",
      );
    }
    warnings = await requireValidValues(ctx, [
      { key, text, size: bytes.byteLength },
    ]);
    write = { key, value: text, ttlMs, condition };
  }
  const outcome = await callOwner(ctx.env, [key], (shard) =>
    shard.branchWrite(
      id,
      ctx.client,
      write,
      idempotencyKey,
      ctx.clientCreatedAt ?? null,
      ctx.clientId ?? null,
    ),
  );
  return withSchemaWarnings(
    jsonResponse(
      outcome.outcome === "created" && !outcome.replayed ? 201 : 200,
      {
        key,
        outcome: outcome.outcome,
        version: outcome.version,
        branch: id,
      },
      {
        etag: branchTag(outcome.version),
        ...(outcome.replayed ? { [REPLAYED_HEADER]: "true" } : {}),
      },
    ),
    warnings,
  );
}

/** A listed item of a branch: as the base lists one, marked if branched. */
function branchItemJson(
  item: BranchItem,
  values: boolean,
): Record<string, unknown> {
  const json = itemJson(item);
  return {
    ...json,
    ...(values ? {} : { value: undefined }),
    ...(item.branched === true ? { branched: true } : {}),
  };
}

/** GET /kv?prefix= on a branch. */
async function listOnBranch(
  ctx: RequestContext,
  id: string,
): Promise<Response> {
  const params = ctx.url.searchParams;
  if (params.has("snapshot")) {
    throw invalid("a listing on a branch is of now: it takes no snapshot");
  }
  const prefix = params.get("prefix");
  if (prefix === null) {
    throw invalid("a prefix parameter is required");
  }
  validatePrefix(prefix);
  requirePrefix(ctx, prefix);
  const slot = prefixSlot(prefix);
  const rawLimit = params.get("limit");
  if (rawLimit !== null && !/^\d{1,15}$/.test(rawLimit)) {
    throw invalid("limit must be a non-negative integer");
  }
  const limit = rawLimit === null ? DEFAULT_LIST_LIMIT : Number(rawLimit);
  if (limit < 1 || limit > MAX_SCAN_LIMIT) {
    throw invalid(`limit must be between 1 and ${MAX_SCAN_LIMIT}`);
  }
  const values = params.get("values") !== "false";
  const after = params.get("after");
  if (after !== null && after !== "") {
    validateKey(after);
  }
  const page = await callOwner(ctx.env, [prefix], (shard) =>
    shard.branchScan(
      id,
      ctx.client,
      {
        prefix,
        after: after === "" ? null : after,
        limit,
        withValues: values,
      },
      ctx.clientCreatedAt ?? null,
      ctx.clientId ?? null,
    ),
  );
  return jsonResponse(200, {
    slot,
    snapshot: page.snapshot,
    items: page.items.map((item) => branchItemJson(item, values)),
    next: page.next,
    branch: id,
  });
}

/** POST /batch/get on a branch: keys under its prefix, one shard. */
async function batchOnBranch(
  ctx: RequestContext,
  id: string,
): Promise<Response> {
  const body = await readJsonObject(ctx.request, MAX_BATCH_BODY_BYTES);
  const keys = body["keys"];
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    keys.length > MAX_BATCH_KEYS ||
    !keys.every((key): key is string => typeof key === "string")
  ) {
    throw invalid(`keys must be an array of 1 to ${MAX_BATCH_KEYS} strings`);
  }
  keys.forEach(validateKey);
  requireKeys(ctx, keys);
  const unique = [...new Set(keys)];
  const read = await callSharedOwner(ctx.env, unique, (shard) =>
    shard.branchRead(
      id,
      ctx.client,
      unique,
      ctx.clientCreatedAt ?? null,
      ctx.clientId ?? null,
    ),
  );
  if (read === NOT_COLOCATED) {
    throw invalid(
      "a batch read on a branch names keys under the branch's prefix",
    );
  }
  const found = new Map(read.items.map((item) => [item.key, item]));
  const first = unique[0] as string;
  return jsonResponse(200, {
    items: keys.map((key) => {
      const item = found.get(key);
      return item === undefined || item.version === null
        ? { key, value: null, version: null }
        : branchItemJson(item, true);
    }),
    snapshots: {
      [slotPartOf(await routingMap(ctx.env), first)]: read.snapshot,
    },
    branch: id,
  });
}

/** POST /branches/<id>/batch/get: a read, not a write (routes/data.ts). */
const BRANCH_READ_PATTERN = /^\/branches\/br_[0-9a-f]{24}\/batch\/get$/;

/** Whether a POST path is a read on a branch (its batch read). */
export function isBranchRead(path: string): boolean {
  return BRANCH_READ_PATTERN.test(path);
}

/**
 * Routes /branches and everything under it: the branches themselves, and
 * the key-value reads and writes through one. Null when no route here
 * matches.
 */
export function handleBranches(
  ctx: RequestContext,
  path: string,
  decodedPath: (encoded: string) => string,
): Promise<Response> | Response | null {
  if (path === "/branches") {
    return dispatch(ctx, { POST: () => postBranch(ctx) });
  }
  const rest = path.slice("/branches/".length);
  const slash = rest.indexOf("/");
  const id = validateBranchId(
    decodedPath(slash === -1 ? rest : rest.slice(0, slash)),
  );
  if (slash === -1) {
    return dispatch(ctx, {
      GET: () => getBranch(ctx, id),
      DELETE: () => deleteBranch(ctx, id),
    });
  }
  const sub = rest.slice(slash);
  if (sub === "/changeset") {
    return dispatch(ctx, { POST: () => proposeBranch(ctx, id) });
  }
  if (sub === "/kv") {
    return dispatch(ctx, { GET: () => listOnBranch(ctx, id) });
  }
  if (sub === "/batch/get") {
    return dispatch(ctx, { POST: () => batchOnBranch(ctx, id) });
  }
  if (sub.startsWith("/kv/") && sub.length > "/kv/".length) {
    const key = decodedPath(sub.slice("/kv/".length));
    validateKey(key);
    requireKeys(ctx, [key]);
    return dispatch(ctx, {
      GET: () => readOnBranch(ctx, id, key),
      PUT: () => writeOnBranch(ctx, id, key, false),
      DELETE: () => writeOnBranch(ctx, id, key, true),
    });
  }
  return null;
}
