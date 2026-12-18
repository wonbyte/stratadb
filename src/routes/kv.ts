/**
 * Key-value routes: GET, PUT and DELETE on /kv/<key>.
 *
 * Every value has a version, sent as an ETag. Writes can be made
 * conditional on it with the standard HTTP headers:
 *
 *   If-Match: "<version>"   write only if the key is still at that version
 *   If-None-Match: *        create only; never overwrite an existing key
 *
 * A failed condition answers 412 and changes nothing. That is how a client
 * avoids a lost update: read, remember the ETag, write back with If-Match.
 *
 * Reads go through the cached read path (read-cache.ts). Every read and
 * write also reports the slot snapshot it was served at, in
 * `x-stratadb-snapshot`; a client that sends it back as
 * `x-stratadb-min-snapshot` on a later stale-tolerant read is guaranteed to
 * see its own write.
 */

import { ownedBucket } from "../core/bucket-owner";
import {
  requireDirectWrites,
  requireKeys,
  requirePrefix,
  storedIdempotencyKey,
} from "../worker/scope";
import {
  jsonMediaType,
  loadSchemas,
  MAX_VALIDATED_BYTES,
  candidateFor,
  checkValues,
  throwViolations,
  schemaFor,
  withSchemaWarningsInBody,
  type KeyViolation,
} from "../worker/schemas";
import { loadConfig } from "../core/config";
import { DomainError } from "../core/errors";
import {
  dispatch,
  errorResponse,
  jsonResponse,
  isUtf8,
  readBodyBytes,
  tryDecodeUtf8,
  type RequestContext,
} from "../worker/http";
import {
  AUTO_KEY_PREFIX,
  MAX_CHANGES_LIMIT,
  MAX_SCAN_LIMIT,
  prefixSlot,
  validateClientIdempotencyKey,
  type KvChange,
  type KvItem,
} from "../kv/kv";
import { isDryRun } from "../worker/dry-run";
import { validateClientName } from "../worker/clients";
import {
  blobObjectKey,
  blobSize,
  describeBlob,
  discardBlob,
  MAX_LARGE_VALUE_BYTES,
  readBlob,
  TEXT_TYPE,
  uploadBlob,
} from "../kv/large-values";
import { log } from "../core/log";
import {
  defaultCacheStore,
  readThroughCache,
  type CachedRead,
  type CacheStatus,
} from "../kv/read-cache";
import { jurisdictionOf } from "../core/jurisdiction";
import { callOwner, callSharedOwner, NOT_COLOCATED } from "../cluster/router";
import { IDEMPOTENCY_KEY_HEADER, REPLAYED_HEADER } from "./ledger";
import { fenceOf } from "./leases";
import type { Fence } from "../kv/leases";
import { slotOf } from "../slots/partition";
import {
  MAX_CHANGES_WAIT_MS,
  type PutOutcome,
  type WriteCondition,
} from "../shard/data-rpcs";
import {
  MAX_VALUE_BYTES,
  validateKey,
  validatePrefix,
} from "../core/validation";

/** Query parameter selecting a snapshot for GET. */
const SNAPSHOT_PARAM = "snapshot";

/** Response header: the slot snapshot a request was served at. */
export const SNAPSHOT_HEADER = "x-stratadb-snapshot";

/** Request header: the oldest snapshot a stale read may be served from. */
export const MIN_SNAPSHOT_HEADER = "x-stratadb-min-snapshot";

/** Response header: how the read used the cache. */
export const CACHE_STATUS_HEADER = "x-stratadb-cache";

/** Request header of a write: the value's time-to-live, in seconds. */
export const TTL_HEADER = "x-stratadb-ttl";

/** Response header: when the value expires, in milliseconds since the epoch. */
export const EXPIRES_AT_HEADER = "x-stratadb-expires-at";

/** The longest time-to-live accepted, in seconds: ten years. */
export const MAX_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;

/** Items one listing page returns when the client does not say. */
const DEFAULT_LIST_LIMIT = 100;

/** Matches an entity tag holding a version: "17", or 17 without quotes. */
const VERSION_ETAG_PATTERN = /^"?(\d{1,15})"?$/;

/** Matches the max-stale directive of a request's Cache-Control header. */
const MAX_STALE_PATTERN = /(?:^|,)\s*max-stale\s*=\s*(\d{1,6})\s*(?:,|$)/i;

const MILLISECONDS_PER_SECOND = 1_000;

function etag(version: number): string {
  return `"${version}"`;
}

/** Matches an If-None-Match header against an ETag per RFC 9110 §13.1.2. */
function etagMatchesIfNoneMatch(
  header: string | null,
  currentEtag: string,
): boolean {
  if (header === null) {
    return false;
  }
  const trimmed = header.trim();
  if (trimmed === "*") {
    return true;
  }
  return trimmed.split(",").some((part) => {
    const candidate = part.trim();
    const strong = candidate.startsWith("W/") ? candidate.slice(2) : candidate;
    return strong === currentEtag;
  });
}

/**
 * Reads the write condition from the request headers.
 * @throws DomainError `invalid_request` for a malformed or unsupported one.
 */
export function writeConditionOf(request: Request): WriteCondition {
  const ifMatch = request.headers.get("if-match");
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifMatch !== null && ifNoneMatch !== null) {
    throw new DomainError(
      "invalid_request",
      "send either If-Match or If-None-Match, not both",
    );
  }
  if (ifNoneMatch !== null) {
    if (ifNoneMatch.trim() !== "*") {
      throw new DomainError(
        "invalid_request",
        "If-None-Match only supports the value *",
      );
    }
    return { kind: "absent" };
  }
  if (ifMatch !== null) {
    const version = VERSION_ETAG_PATTERN.exec(ifMatch.trim())?.[1];
    if (version === undefined) {
      throw new DomainError(
        "invalid_request",
        'If-Match must be a version, for example "17"',
      );
    }
    return { kind: "version", version: Number(version) };
  }
  return { kind: "any" };
}

/**
 * A time-to-live in seconds, from a header or a transaction write.
 * @throws DomainError `invalid_request` unless 1 to MAX_TTL_SECONDS.
 */
export function ttlMsOf(raw: unknown): number | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const seconds =
    typeof raw === "string" && /^\d{1,10}$/.test(raw) ? Number(raw) : raw;
  if (
    typeof seconds !== "number" ||
    !Number.isSafeInteger(seconds) ||
    seconds < 1 ||
    seconds > MAX_TTL_SECONDS
  ) {
    throw new DomainError(
      "invalid_request",
      `a time-to-live must be a whole number of seconds from 1 to ${MAX_TTL_SECONDS}`,
    );
  }
  return seconds * MILLISECONDS_PER_SECOND;
}

/** Parses an optional non-negative integer from a header or parameter. */
function optionalInteger(raw: string | null, name: string): number | null {
  if (raw === null) {
    return null;
  }
  if (!/^\d{1,15}$/.test(raw)) {
    throw new DomainError(
      "invalid_request",
      `${name} must be a non-negative integer`,
    );
  }
  return Number(raw);
}

/**
 * How stale an answer the client accepts, in seconds: the max-stale
 * directive of its Cache-Control header, capped by the operator's limit.
 * Zero (the default) means the shard confirms every read.
 */
function acceptedStalenessSeconds(request: Request, limit: number): number {
  const requested = MAX_STALE_PATTERN.exec(
    request.headers.get("cache-control") ?? "",
  )?.[1];
  return requested === undefined ? 0 : Math.min(Number(requested), limit);
}

/** A read of one key as of an explicit snapshot. Never cached. */
async function readAtSnapshot(
  ctx: RequestContext,
  key: string,
  snapshot: number,
): Promise<CachedRead> {
  const item = await callOwner(ctx.env, [key], (shard) =>
    shard.getValue(key, snapshot),
  );
  return { item, snapshot, cache: "bypass" };
}

/**
 * The namespace of this deployment's cache entries. Fixed per deployment
 * (not taken from the request URL, which the caller chooses), so that
 * every caller shares one cache, and two deployments in the same zone can
 * never read each other's entries.
 */
export function cacheOrigin(env: Cloudflare.Env): string {
  return `https://stratadb-cache/${encodeURIComponent(env.DEPLOYMENT)}`;
}

/**
 * A read of the latest value, through the cache when it is enabled. Never
 * while the deployment has a jurisdiction (residency.ts): the Cache API
 * keeps its entries, values included, in whichever data centre served the
 * read, inside the jurisdiction or not.
 */
async function readLatest(
  ctx: RequestContext,
  key: string,
): Promise<CachedRead> {
  const config = await loadConfig(ctx.env);
  const loadLatest = (knownVersion: number | null) =>
    callOwner(ctx.env, [key], (shard) => shard.readLatest(key, knownVersion));
  if (!config.cacheEnabled || jurisdictionOf(ctx.env) !== null) {
    const latest = await loadLatest(null);
    return { item: latest.item, snapshot: latest.snapshot, cache: "bypass" };
  }
  const minSnapshot = optionalInteger(
    ctx.request.headers.get(MIN_SNAPSHOT_HEADER),
    MIN_SNAPSHOT_HEADER,
  );
  return readThroughCache(
    {
      store: defaultCacheStore(),
      loadLatest,
      origin: cacheOrigin(ctx.env),
      now: Date.now,
      background: ctx.waitUntil,
    },
    key,
    {
      maxStaleMs:
        acceptedStalenessSeconds(ctx.request, config.maxStaleSeconds) *
        MILLISECONDS_PER_SECOND,
      minSnapshot: minSnapshot ?? 0,
      pointerTtlSeconds: config.maxStaleSeconds,
    },
  );
}

/**
 * Answers 200 with the value, 304 when the client's `If-None-Match` names
 * the current version, or 404. Responses are marked `no-cache`: a browser
 * or proxy may keep them but must revalidate (which the 304 makes cheap).
 */
async function getValue(ctx: RequestContext, key: string): Promise<Response> {
  const snapshot = optionalInteger(
    ctx.url.searchParams.get(SNAPSHOT_PARAM),
    SNAPSHOT_PARAM,
  );
  const read =
    snapshot === null
      ? await readLatest(ctx, key)
      : await readAtSnapshot(ctx, key, snapshot);
  return answerRead(ctx, read);
}

/**
 * The answer to a read of one key: its value (from R2 for a large one)
 * with its ETag, 304 for a matching If-None-Match, or 404. Also how a
 * read through a branch answers (routes/branches.ts), with `extra`
 * headers.
 */
export async function answerRead(
  ctx: RequestContext,
  read: CachedRead,
  extra: Readonly<Record<string, string>> = {},
  tagOf: (version: number) => string = etag,
): Promise<Response> {
  const cache: CacheStatus = read.cache;
  log("info", "kv read", {
    requestId: ctx.requestId,
    cache,
    found: read.item.version !== null,
  });

  const headers: Record<string, string> = {
    [SNAPSHOT_HEADER]: String(read.snapshot),
    [CACHE_STATUS_HEADER]: read.cache,
    "cache-control": "private, no-cache",
    ...extra,
  };
  const { value, version } = read.item;
  if (value === null || version === null) {
    return errorResponse(
      "not_found",
      "key does not exist",
      ctx.requestId,
      headers,
    );
  }
  headers["etag"] = tagOf(version);
  const expiresAt = read.item.expiresAt ?? null;
  if (expiresAt !== null) {
    headers[EXPIRES_AT_HEADER] = String(expiresAt);
  }
  if (
    etagMatchesIfNoneMatch(
      ctx.request.headers.get("if-none-match"),
      tagOf(version),
    )
  ) {
    return new Response(null, { status: 304, headers });
  }
  headers["content-type"] = TEXT_TYPE;
  const blob = read.item.blob ?? null;
  if (blob !== null) {
    if (ctx.request.method === "HEAD") {
      const head = await ctx.env.BACKUPS.head(blobObjectKey(blob));
      if (head === null) {
        throw new DomainError("internal", "a large value's bytes are missing");
      }
      headers["content-length"] = String(head.size);
      headers["content-type"] = head.httpMetadata?.contentType ?? TEXT_TYPE;
      return new Response(null, { status: 200, headers });
    }
    const object = await readBlob(ctx.env.BACKUPS, blob);
    headers["content-length"] = String(object.size);
    headers["content-type"] = object.httpMetadata?.contentType ?? TEXT_TYPE;
    return new Response(object.body, { status: 200, headers });
  }
  return new Response(value, { status: 200, headers });
}

/**
 * Returns the idempotency key a single-key write is sent to the shard with.
 *
 * A client may supply one in `Idempotency-Key`; its own retries (after a
 * 503, say) are then safe for a day. Without one, the write gets a key that
 * is unique to this HTTP request. That protects the retries the Worker
 * itself makes after a transient failure, so that one HTTP request is never
 * applied twice.
 */
async function writeIdempotencyKey(ctx: RequestContext): Promise<string> {
  const supplied = ctx.request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (supplied === null) {
    return `${AUTO_KEY_PREFIX}${crypto.randomUUID()}`;
  }
  validateClientIdempotencyKey(supplied);
  return storedIdempotencyKey(ctx, supplied);
}

/**
 * Answers 201 or 200 with the new version. A retried write (same
 * `Idempotency-Key`) answers 200 with `Idempotent-Replayed: true`. A
 * value that fails its prefix's candidate schema is written, and the
 * answer counts the warnings (worker/schemas.ts).
 */
async function putValue(ctx: RequestContext, key: string): Promise<Response> {
  const warnings: KeyViolation[] = [];
  return withSchemaWarningsInBody(
    await writeValue(ctx, key, warnings),
    warnings,
  );
}

/**
 * A fenced write is checked with its lease on one shard: the key and the
 * lease must be in one part of their slot (shard-map.ts
 * requireWholeSlotParts), checked by each map the write routes with.
 */
function fencedRouting(
  key: string,
  fence: Fence | null,
): { together?: readonly string[] } {
  return fence === null ? {} : { together: [key, fence.name] };
}

async function writeValue(
  ctx: RequestContext,
  key: string,
  warnings: KeyViolation[],
): Promise<Response> {
  requireDirectWrites(ctx, [key]);
  const condition = writeConditionOf(ctx.request);
  const fence = fenceOf(ctx, slotOf(key));
  const routing = fencedRouting(key, fence);
  const idempotencyKey = await writeIdempotencyKey(ctx);
  const ttlMs = ttlMsOf(ctx.request.headers.get(TTL_HEADER));
  const bytes = await readBodyBytes(ctx.request, MAX_LARGE_VALUE_BYTES);
  // A value too large for a shard row goes to R2 first (large-values.ts),
  // and so does one that is not text, whatever its size: rows hold text.
  // A large one is only checked for UTF-8 (for its content type), never
  // held as a string as well as bytes.
  const large = bytes.byteLength > MAX_VALUE_BYTES;
  const text = large ? null : tryDecodeUtf8(bytes);
  const binary = large ? !isUtf8(bytes) : text === null;
  warnings.push(...(await requireSchema(ctx, key, bytes, text)));
  if (isDryRun(ctx.request)) {
    // Nothing is uploaded: the shard is sent the digest the request is
    // fingerprinted by, and a reference that names no object.
    const described = large || binary ? await describeBlob(bytes) : null;
    const result = await callOwner(
      ctx.env,
      [key],
      (shard) =>
        shard.dryRunPut(key, text ?? "", condition, idempotencyKey, {
          ttlMs,
          by: ctx.client,
          ...(fence === null ? {} : { fence }),
          ...(described === null
            ? {}
            : { blob: { ref: described.blob, digest: described.digest } }),
        }),
      routing,
    );
    return dryRunAnswer({
      key,
      outcome: result.replayed ? "would_replay" : result.outcome,
      version: result.version,
    });
  }
  const uploaded =
    large || binary
      ? await uploadBlob(
          await ownedBucket(ctx.env.BACKUPS, ctx.env.DEPLOYMENT),
          bytes,
          binary,
        )
      : null;
  let result;
  // callOwner retries; an attempt whose outcome is unknown (a thrown
  // infrastructure error) may have been applied, and then the version
  // references this upload. Definitive non-mutating retries (stale_map,
  // slot_migrating, key_locked) never apply the write.
  let anyUnknownAttempt = false;
  try {
    result = await callOwner(
      ctx.env,
      [key],
      async (shard) => {
        try {
          return await shard.putValue(
            key,
            uploaded === null ? (text as string) : "",
            condition,
            idempotencyKey,
            {
              ttlMs,
              by: ctx.client,
              ...(fence === null ? {} : { fence }),
              ...(uploaded === null
                ? {}
                : { blob: { ref: uploaded.blob, digest: uploaded.digest } }),
            },
          );
        } catch (err) {
          anyUnknownAttempt = true;
          throw err;
        }
      },
      routing,
    );
  } catch (error) {
    // Only when no earlier attempt had an unknown outcome and the final error
    // is a definitive refusal: otherwise an earlier attempt may have applied
    // and its version reference this upload (if not, orphan-sweep.ts collects it).
    if (uploaded !== null && !anyUnknownAttempt && !outcomeUnknown(error)) {
      ctx.waitUntil(discardBlob(ctx.env.BACKUPS, uploaded.blob));
    }
    throw error;
  }
  if (uploaded !== null && result.blob !== uploaded.blob) {
    // A replay of an earlier request: its upload is the one kept.
    ctx.waitUntil(discardBlob(ctx.env.BACKUPS, uploaded.blob));
  }
  const outcome: PutOutcome = result.outcome;
  const replayed: boolean = result.replayed;
  const version = result.version;
  log("info", "kv write", { requestId: ctx.requestId, outcome, replayed });
  return jsonResponse(
    outcome === "created" && !replayed ? 201 : 200,
    { key, outcome, version },
    {
      etag: etag(version),
      [SNAPSHOT_HEADER]: String(version),
      ...(replayed ? { [REPLAYED_HEADER]: "true" } : {}),
    },
  );
}

/**
 * Checks a PUT's value against its key's JSON Schema (worker/schemas.ts),
 * before anything is uploaded or written, dry runs too. Under a schema
 * the body must be JSON text (Content-Type absent, application/json, a
 * `+json` type, or text/plain, which `fetch` sends for a string body) of
 * at most MAX_VALIDATED_BYTES. A candidate schema's violations (and a
 * wrong Content-Type under one) are returned as warnings.
 * @throws DomainError `schema_violation`.
 */
async function requireSchema(
  ctx: RequestContext,
  key: string,
  bytes: Uint8Array,
  text: string | null,
): Promise<KeyViolation[]> {
  const schemas = await loadSchemas(ctx.env);
  const enforced = schemaFor(schemas, key) !== null;
  if (!enforced && candidateFor(schemas, key) === null) {
    return [];
  }
  if (!jsonMediaType(ctx.request.headers.get("content-type"))) {
    const violation: KeyViolation = {
      key,
      path: "",
      keyword: "contentType",
      message:
        "a value under a schema is sent as JSON (Content-Type application/json)",
    };
    if (enforced) {
      throwViolations([violation]);
    }
    return [violation];
  }
  const decoded =
    text ??
    (bytes.byteLength > MAX_VALUE_BYTES &&
    bytes.byteLength <= MAX_VALIDATED_BYTES
      ? tryDecodeUtf8(bytes)
      : null);
  return checkValues(schemas, [{ key, text: decoded, size: bytes.byteLength }]);
}

/**
 * The answer to a dry run: 200 with `dryRun: true` and what the write
 * would have done. No ETag, no snapshot header: nothing was written.
 */
export function dryRunAnswer(body: Record<string, unknown>): Response {
  return jsonResponse(200, { dryRun: true, ...body });
}

/**
 * Whether a failed write may still have been applied: then the object it
 * uploaded may be referenced, and must stay.
 */
function outcomeUnknown(error: unknown): boolean {
  return !(error instanceof DomainError) || error.code === "unavailable";
}

/** A listed item as the API returns it. */
export function itemJson(item: KvItem): Record<string, unknown> {
  const blob = item.blob ?? null;
  return {
    key: item.key,
    version: item.version,
    ...(blob === null
      ? { value: item.value }
      : { large: true, size: blobSize(blob) }),
    ...((item.expiresAt ?? null) === null ? {} : { expiresAt: item.expiresAt }),
  };
}

/**
 * GET /kv?prefix=...: lists the keys that start with `prefix`, which must
 * include a whole {hash tag}, in key order. Paged: `next` is the key to
 * pass as `after`, with the same `snapshot`, for the next page.
 */
async function listKeys(ctx: RequestContext): Promise<Response> {
  const params = ctx.url.searchParams;
  const prefix = params.get("prefix");
  if (prefix === null) {
    throw new DomainError("invalid_request", "a prefix parameter is required");
  }
  validatePrefix(prefix);
  requirePrefix(ctx, prefix);
  const slot = prefixSlot(prefix);
  const limit =
    optionalInteger(params.get("limit"), "limit") ?? DEFAULT_LIST_LIMIT;
  if (limit < 1 || limit > MAX_SCAN_LIMIT) {
    throw new DomainError(
      "invalid_request",
      `limit must be between 1 and ${MAX_SCAN_LIMIT}`,
    );
  }
  const values = params.get("values") !== "false";
  // A cursor is a key the previous page ended at ("" starts at the top).
  const after = params.get("after");
  if (after !== null && after !== "") {
    validateKey(after);
  }
  const page = await callSharedOwner(ctx.env, [prefix], (shard) =>
    shard.scanKeys({
      prefix,
      after,
      limit,
      snapshot: optionalInteger(params.get(SNAPSHOT_PARAM), SNAPSHOT_PARAM),
      withValues: values,
    }),
  );
  if (page === NOT_COLOCATED) {
    throw new Error("a prefix lives in one slot");
  }
  return jsonResponse(
    200,
    {
      slot,
      snapshot: page.snapshot,
      items: page.items.map((item) =>
        values ? itemJson(item) : { ...itemJson(item), value: undefined },
      ),
      next: page.next,
    },
    { [SNAPSHOT_HEADER]: String(page.snapshot) },
  );
}

/** Handles /kv itself: the listing. */
export function handleKvCollection(
  ctx: RequestContext,
): Promise<Response> | Response {
  return dispatch(ctx, { GET: () => listKeys(ctx) });
}

/** Changes one feed page returns when the client does not say. */
const DEFAULT_CHANGES_LIMIT = 100;

/**
 * A change-feed cursor as the API hands it out: a format version, the
 * slot and the slot sequence the feed has reached, the numbers in base
 * 36 ("1.2f.k3"). Opaque to clients; the version lets a later format
 * (several slots, say) be told apart.
 */
export const CHANGE_CURSOR_PATTERN = /^1\.[0-9a-z]{1,2}\.[0-9a-z]{1,11}$/;

/** Encodes a change-feed cursor (see CHANGE_CURSOR_PATTERN). */
export function encodeChangeCursor(slot: number, seq: number): string {
  return `1.${slot.toString(36)}.${seq.toString(36)}`;
}

/**
 * Decodes a change-feed cursor that matched CHANGE_CURSOR_PATTERN.
 * @returns the slot sequence it reached.
 * @throws DomainError `invalid_request` when it names another slot than
 *   the prefix's (a cursor of another prefix) or no safe integer.
 */
export function decodeChangeCursor(cursor: string, slot: number): number {
  const [, slotPart = "", seqPart = ""] = cursor.split(".");
  const seq = parseInt(seqPart, 36);
  if (parseInt(slotPart, 36) !== slot || !Number.isSafeInteger(seq)) {
    throw new DomainError(
      "invalid_request",
      "the cursor is not one this prefix's feed gave out",
    );
  }
  return seq;
}

/** A change as the API returns it. */
export function changeJson(change: KvChange): Record<string, unknown> {
  const blob = change.blob ?? null;
  return {
    key: change.key,
    version: change.version,
    ...(change.value === null
      ? { deleted: true }
      : blob === null
        ? { value: change.value }
        : { large: true, size: blobSize(blob) }),
    ...(change.expiresAt === undefined ? {} : { expiresAt: change.expiresAt }),
    // Who wrote it (attribution): null for a change from before it was
    // recorded, or from a shard that does not record it yet.
    by: change.by ?? null,
  };
}

/**
 * GET /kv-changes?prefix=...: the changes committed under `prefix`, which
 * must include a whole {hash tag}, in commit order. Without `cursor` it
 * answers the cursor of now and no changes; with one, the changes after
 * it, and the cursor to ask with next. `wait` (seconds, at most 25) holds
 * the request until a change arrives when there is none yet.
 *
 * The wait is the shard's (Shard.kvChanges): the Worker passes on what is
 * left of it on each routing attempt, so a slot that moves mid-wait is
 * followed to its new owner for the rest of the time.
 */
async function listChanges(ctx: RequestContext): Promise<Response> {
  const params = ctx.url.searchParams;
  const prefix = params.get("prefix");
  if (prefix === null) {
    throw new DomainError("invalid_request", "a prefix parameter is required");
  }
  validatePrefix(prefix);
  requirePrefix(ctx, prefix);
  const slot = prefixSlot(prefix);
  const limit =
    optionalInteger(params.get("limit"), "limit") ?? DEFAULT_CHANGES_LIMIT;
  if (limit < 1 || limit > MAX_CHANGES_LIMIT) {
    throw new DomainError(
      "invalid_request",
      `limit must be between 1 and ${MAX_CHANGES_LIMIT}`,
    );
  }
  const waitSeconds = optionalInteger(params.get("wait"), "wait") ?? 0;
  const maxWaitSeconds = MAX_CHANGES_WAIT_MS / MILLISECONDS_PER_SECOND;
  if (waitSeconds > maxWaitSeconds) {
    throw new DomainError(
      "invalid_request",
      `wait must be between 0 and ${maxWaitSeconds} seconds`,
    );
  }
  const cursor = params.get("cursor");
  if (cursor !== null && !CHANGE_CURSOR_PATTERN.test(cursor)) {
    throw new DomainError(
      "invalid_request",
      "the cursor is not one this API gave out",
    );
  }
  const from = cursor === null ? null : decodeChangeCursor(cursor, slot);
  const rawBy = params.get("by");
  const by = rawBy === null ? null : validateClientName(rawBy);
  // Date.now() is used for the wait's length only, never for ordering.
  const deadline = Date.now() + waitSeconds * MILLISECONDS_PER_SECOND;
  const page = await callSharedOwner(ctx.env, [prefix], (shard) =>
    shard.kvChanges({
      prefix,
      from,
      limit,
      waitMs: Math.max(0, deadline - Date.now()),
      by,
    }),
  );
  if (page === NOT_COLOCATED) {
    throw new Error("a prefix lives in one slot");
  }
  return jsonResponse(200, {
    slot,
    cursor: encodeChangeCursor(slot, page.cursor),
    // Filtered here as well: a shard of code from before the filter
    // ignores it, and sends every change (with no `by`).
    changes: page.changes
      .filter((change) => by === null || change.by === by)
      .map(changeJson),
    more: page.more,
  });
}

/** Handles /kv-changes: the change feed. */
export function handleKvChanges(
  ctx: RequestContext,
): Promise<Response> | Response {
  return dispatch(ctx, { GET: () => listChanges(ctx) });
}

/**
 * Always answers 204 when the delete was allowed, whether or not the key
 * existed. A client that retries a delete after a lost response must not
 * get a confusing 404 for an operation that in fact succeeded.
 */
async function deleteValue(
  ctx: RequestContext,
  key: string,
): Promise<Response> {
  requireDirectWrites(ctx, [key]);
  const condition = writeConditionOf(ctx.request);
  const fence = fenceOf(ctx, slotOf(key));
  const routing = fencedRouting(key, fence);
  const idempotencyKey = await writeIdempotencyKey(ctx);
  const extras = { by: ctx.client, ...(fence === null ? {} : { fence }) };
  if (isDryRun(ctx.request)) {
    const rehearsed = await callOwner(
      ctx.env,
      [key],
      (shard) => shard.dryRunDelete(key, condition, idempotencyKey, extras),
      routing,
    );
    return dryRunAnswer({
      key,
      outcome: rehearsed.replayed
        ? "would_replay"
        : rehearsed.existed
          ? "deleted"
          : "absent",
    });
  }
  const result = await callOwner(
    ctx.env,
    [key],
    (shard) => shard.deleteValue(key, condition, idempotencyKey, extras),
    routing,
  );
  const existed: boolean = result.existed;
  const replayed: boolean = result.replayed;
  log("info", "kv delete", { requestId: ctx.requestId, existed, replayed });
  return new Response(null, {
    status: 204,
    headers: { [SNAPSHOT_HEADER]: String(result.snapshot) },
  });
}

/** Handles every method on /kv/<key>. */
export function handleKv(
  ctx: RequestContext,
  key: string,
): Promise<Response> | Response {
  validateKey(key);
  requireKeys(ctx, [key]);
  return dispatch(ctx, {
    GET: () => getValue(ctx, key),
    PUT: () => putValue(ctx, key),
    DELETE: () => deleteValue(ctx, key),
  });
}
