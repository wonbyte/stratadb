/**
 * Change sets: key-value writes staged for an operator's review.
 *
 *   POST /changesets        stage writes (Idempotency-Key required)
 *                           -> 201 { id, status: "pending", expiresAt, diff }
 *   GET  /changesets/<id>   where the caller's own change set stands
 *
 * An agent stages the writes it means to make (puts, with an optional
 * time-to-live, and deletes; at most a commit's 16) and nothing is
 * written or locked. The answer's `diff` shows, per key, its version now
 * and a bounded preview of its value now and of the proposed one. The
 * operator reviews and decides (`/admin/changesets`, routes/admin.ts);
 * approved, the writes are applied as ONE commit conditioned on every key
 * still being at the version the diff showed, so a key written since
 * makes the change set `conflicted` and nothing is written
 * (coordinator/changesets.ts). The staged state lives in the coordinator
 * the Idempotency-Key names, as a transfer's does.
 *
 * Like every write: scope before any shard or coordinator call (every
 * key staged must be one the token may write), refused for read-only
 * clients and in maintenance (routes/data.ts), counted once against a
 * write budget (staging is the write; the approval is not counted
 * again), each value checked against its prefix's JSON Schema
 * (worker/schemas.ts), and a dry run (`X-Stratadb-Dry-Run: true`) that
 * validates and builds the diff without staging (no coordinator is
 * reached). Values are at most 64 KiB, as in a commit: large values are
 * not staged. A client whose policy reserves prefixes for change sets
 * (`requireChangesets`, clients.ts) writes them only this way.
 */

import { bindingOf } from "../core/client-id";
import { sha256Hex } from "../core/digest";
import {
  DomainError,
  isMissingMethod,
  unwrap,
  type Result,
} from "../core/errors";
import { withRetry } from "../core/retry";
import { callEachSlotPart, requireWholeParts } from "../cluster/router";
import {
  coordinatorFor,
  coordinatorOfChangeset,
} from "../coordinator/coordinator";
import {
  DEFAULT_CHANGESET_TTL_SECONDS,
  MAX_CHANGESET_TTL_SECONDS,
  MAX_CHANGESET_WRITES,
  MIN_CHANGESET_TTL_SECONDS,
  validateChangesetId,
  type ChangesetView,
  type DiffEntry,
  type StagedWrite,
  type ValuePreview,
} from "../coordinator/changesets";
import { ABSENT_HOLD_GRACE_MS, type KvItem } from "../kv/kv";
import { blobSize } from "../kv/large-values";
import { utf8ByteLength, validateKey, validateValue } from "../core/validation";
import { isDryRun } from "../worker/dry-run";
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
import { jsonFieldDiff } from "../core/json-diff";
import { requiredIdempotencyKey, requireKeys } from "../worker/scope";
import { dryRunAnswer } from "./kv";
import { REPLAYED_HEADER } from "./ledger";
import {
  MAX_COMMIT_BODY_BYTES,
  parseWrite,
  valuesOf,
  type ParsedWrite,
} from "./transactions";

/** How many characters of a value a diff shows. */
export const PREVIEW_CHARS = 200;

const MILLISECONDS_PER_SECOND = 1_000;

function invalid(reason: string): DomainError {
  return new DomainError("invalid_request", reason);
}

/** The first PREVIEW_CHARS of a value, never splitting a surrogate pair. */
export function previewOf(value: string): ValuePreview {
  const size = utf8ByteLength(value);
  if (value.length <= PREVIEW_CHARS) {
    return { size, preview: value, truncated: false };
  }
  let end = PREVIEW_CHARS;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end--;
  }
  return { size, preview: value.slice(0, end), truncated: true };
}

function currentOf(item: KvItem): ValuePreview | null {
  if (item.version === null || item.value === null) {
    return null;
  }
  const blob = item.blob ?? null;
  return blob === null
    ? previewOf(item.value)
    : { size: blobSize(blob), large: true };
}

/** The parsed body. */
interface Proposal {
  readonly writes: readonly ParsedWrite[];
  readonly ttlSeconds: number;
}

function parseProposal(body: Record<string, unknown>): Proposal {
  const { writes, ttlSeconds, ...rest } = body;
  if (Object.keys(rest).length > 0) {
    throw invalid("a change set takes only writes and ttlSeconds");
  }
  if (
    !Array.isArray(writes) ||
    writes.length === 0 ||
    writes.length > MAX_CHANGESET_WRITES
  ) {
    throw invalid(
      `writes must be an array of 1 to ${MAX_CHANGESET_WRITES} writes`,
    );
  }
  const ttl = ttlSeconds ?? DEFAULT_CHANGESET_TTL_SECONDS;
  if (
    typeof ttl !== "number" ||
    !Number.isSafeInteger(ttl) ||
    ttl < MIN_CHANGESET_TTL_SECONDS ||
    ttl > MAX_CHANGESET_TTL_SECONDS
  ) {
    throw invalid(
      `ttlSeconds must be an integer from ${MIN_CHANGESET_TTL_SECONDS} to ${MAX_CHANGESET_TTL_SECONDS}`,
    );
  }
  const now = Date.now();
  const parsed = writes.map((item) => parseWrite(item, now));
  const keys = parsed.map(({ write }) => write.key);
  keys.forEach(validateKey);
  for (const { write } of parsed) {
    if (write.value !== null) {
      validateValue(write.value);
    }
  }
  if (new Set(keys).size !== keys.length) {
    throw invalid("a change set may write each key only once");
  }
  return { writes: parsed, ttlSeconds: ttl };
}

/** A key's item now, and the slot sequence it was read at. */
interface ReadNow {
  readonly item: KvItem;
  readonly snapshot: number;
}

/**
 * Reads every key's item now, one call per slot (per part of one). With
 * `holdUntil`, each key read absent is held on its shard until then
 * (kv.ts holdAbsent), so that the commit can require it never written
 * since (KvRead.since); a dry run holds nothing.
 */
async function currentItems(
  ctx: RequestContext,
  keys: readonly string[],
  holdUntil: number | null,
): Promise<Map<string, ReadNow>> {
  const views = await callEachSlotPart(ctx.env, keys, async (shard, group) => {
    if (holdUntil === null) {
      return shard.readKeys(group, null);
    }
    try {
      return await shard.readKeysHeld(group, holdUntil);
    } catch (error) {
      // A shard of the release before, during a deploy: no hold. The
      // commit's check stays safe without one (kv.ts writtenSince).
      if (isMissingMethod(error)) {
        return shard.readKeys(group, null);
      }
      throw error;
    }
  });
  return new Map(
    views.flatMap(({ value }) =>
      value.items.map((item) => [item.key, { item, snapshot: value.snapshot }]),
    ),
  );
}

async function postChangeset(ctx: RequestContext): Promise<Response> {
  const dryRun = isDryRun(ctx.request);
  const idempotencyKey = await requiredIdempotencyKey(ctx);
  const proposal = parseProposal(
    await readJsonObject(ctx.request, MAX_COMMIT_BODY_BYTES),
  );
  const writes = proposal.writes.map(({ write }) => write);
  const keys = writes.map((write) => write.key);
  requireKeys(ctx, keys);
  // Applied as one commit: keys a tenant placement's prefix splits within
  // one slot cannot be (refused now, not at the approval).
  await requireWholeParts(ctx.env, keys);
  const warnings = await requireValidValues(ctx, valuesOf(writes));
  const reads = await currentItems(
    ctx,
    keys,
    dryRun
      ? null
      : Date.now() +
          proposal.ttlSeconds * MILLISECONDS_PER_SECOND +
          ABSENT_HOLD_GRACE_MS,
  );
  const staged: StagedWrite[] = proposal.writes.map(({ write, ttlMs }) => {
    const read = reads.get(write.key);
    const version = read?.item.version ?? null;
    return {
      key: write.key,
      value: write.value,
      ttlMs,
      version,
      // Absent: the commit requires it never written after this read.
      ...(version === null && read !== undefined
        ? { since: read.snapshot }
        : {}),
    };
  });
  const diff: DiffEntry[] = proposal.writes.map(({ write, ttlMs }) =>
    diffEntryOf(write, ttlMs, reads.get(write.key)?.item, warnings),
  );
  if (dryRun) {
    return withSchemaWarnings(
      dryRunAnswer({ outcome: "would_stage", status: "pending", diff }),
      warnings,
    );
  }
  const fingerprint = await sha256Hex(
    JSON.stringify([
      "changeset",
      proposal.ttlSeconds,
      proposal.writes.map(({ write, ttlMs }) => [
        write.key,
        write.value,
        ttlMs,
      ]),
    ]),
  );
  const outcome = unwrap(
    await withRetry(
      async (): Promise<
        Result<{ changeset: ChangesetView; replayed: boolean }>
      > =>
        await coordinatorFor(ctx.env, idempotencyKey).proposeChangeset({
          proposedFrom: "direct",
          client: ctx.client,
          credential: {
            clientId: ctx.clientId ?? null,
            clientCreatedAt: ctx.clientCreatedAt ?? null,
            tokenId: ctx.delegation?.id ?? null,
            grantId: ctx.grantId ?? null,
            secretFingerprint: ctx.secretFingerprint ?? null,
          },
          idempotencyKey,
          fingerprint,
          ttlMs: proposal.ttlSeconds * MILLISECONDS_PER_SECOND,
          writes: staged,
          diff,
        }),
    ),
  );
  return withSchemaWarnings(
    jsonResponse(
      outcome.replayed ? 200 : 201,
      answerOf(outcome.changeset),
      outcome.replayed ? { [REPLAYED_HEADER]: "true" } : {},
    ),
    warnings,
  );
}

/**
 * One key of a change set's diff: what `write` does to the key as `item`
 * shows it now (undefined: absent), with the value's schema warnings.
 * Also how a branch's diff is shown (routes/branches.ts).
 */
export function diffEntryOf(
  write: { readonly key: string; readonly value: string | null },
  ttlMs: number | null,
  item: KvItem | undefined,
  warnings: readonly KeyViolation[],
): DiffEntry {
  const current = item === undefined ? null : currentOf(item);
  const fields =
    write.value === null ||
    item === undefined ||
    current === null ||
    current.large === true ||
    item.value === null
      ? null
      : jsonFieldDiff(item.value, write.value);
  const keyWarnings = warnings
    .filter((warning) => warning.key === write.key)
    .map(({ path, keyword, message }) => ({ path, keyword, message }));
  return {
    key: write.key,
    op: write.value === null ? "delete" : "put",
    change: changeOf(write.value === null, current !== null),
    version: item?.version ?? null,
    current,
    proposed:
      write.value === null
        ? null
        : {
            ...previewOf(write.value),
            ...(ttlMs === null ? {} : { ttl: ttlMs / MILLISECONDS_PER_SECOND }),
          },
    ...(fields === null ? {} : { fields }),
    ...(keyWarnings.length === 0 ? {} : { schemaWarnings: keyWarnings }),
  };
}

/** What a write does to a key that is (or is not) there. */
function changeOf(deletes: boolean, present: boolean): DiffEntry["change"] {
  if (deletes) {
    return present ? "deleted" : "none";
  }
  return present ? "updated" : "created";
}

/** A change set as the data routes answer it. */
export function answerOf(changeset: ChangesetView): Record<string, unknown> {
  const { state, ...rest } = changeset;
  return { ...rest, status: state };
}

/**
 * A change set as the admin routes answer it: `status`, as the data
 * routes and the docs say, and `state`, its earlier name, kept for one
 * release (deprecated: read `status`).
 */
export function adminAnswerOf(
  changeset: ChangesetView,
): Record<string, unknown> {
  return { ...answerOf(changeset), state: changeset.state };
}

/**
 * GET /changesets/<id>: the caller's own change set (its client's; any
 * other id is 404, as one that does not exist), while it waits and for a
 * day after it is decided.
 */
async function getChangeset(
  ctx: RequestContext,
  id: string,
): Promise<Response> {
  const changeset = await withRetry(
    async (): Promise<ChangesetView | null> =>
      // semguard: -scoped-data-routes -- the coordinator answers only the caller's own client's change set; its keys are checked against the token's scope below, before anything is answered
      await coordinatorOfChangeset(ctx.env, id).changesetStatus(
        id,
        ctx.client,
        bindingOf(ctx.clientId, ctx.clientCreatedAt),
      ),
  );
  if (changeset === null) {
    throw new DomainError("not_found", "no such change set");
  }
  // A minted token of the same client may have a narrower scope: one
  // outside it is answered as one that does not exist, as a saga is
  // (review: 403 told the token that the id is a change set).
  try {
    requireKeys(
      ctx,
      changeset.diff.map((entry) => entry.key),
    );
  } catch (error) {
    if (error instanceof DomainError && error.code === "forbidden") {
      throw new DomainError("not_found", "no such change set");
    }
    throw error;
  }
  return jsonResponse(200, answerOf(changeset));
}

/** Handles /changesets and /changesets/<id>. */
export function handleChangesets(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response | null {
  if (segments.length === 0) {
    return dispatch(ctx, { POST: postChangeset });
  }
  if (segments.length === 1 && segments[0] !== undefined) {
    const id = validateChangesetId(segments[0]);
    return dispatch(ctx, { GET: () => getChangeset(ctx, id) });
  }
  return null;
}
