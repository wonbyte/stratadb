/**
 * Restoring single keys into the live cluster, from a restored copy.
 *
 * Promotion swaps a whole shard; most mistakes are smaller (a script that
 * deleted the wrong keys, a bad deploy that overwrote a few values). For
 * those: restore the shard into a copy as of before the mistake (POST
 * /admin/shards/<copy>/restore), look at it, then copy the keys back:
 *
 *   POST /admin/restore-keys
 *     { "from": "<copy>", "keys": ["k1", "k2"] }          named keys, or
 *     { "from": "<copy>", "prefix": "{tag}:", "after"? }  a page of a tag
 *     "dryRun": true  reports what would be done, changes nothing
 *
 * Each key is written through the normal write path, as a new version:
 * every guarantee of an ordinary write holds (it is logged, backed up,
 * visible to the cache's version checks), and nothing written to the
 * live cluster since is rewritten in place. A key the copy has is written
 * with the copy's value and remaining time-to-live (a large value's bytes
 * are copied to a new object); a key the copy does not have (absent or
 * expired) is deleted. With a prefix, the live keys of the same range the
 * copy lacks are deleted too, so the page ends up as the copy has it.
 * A key whose slot the copy does not hold is skipped. A request for keys
 * the copy's source does not hold by the current map's placements is
 * refused whole (copySpeaksFor, shard-map.ts): a copy holds its slots
 * whole, so it would read a placement's keys, or the keys outside one,
 * as absent, and they would be deleted.
 *
 * A page answers `next` when the copy has more keys under the prefix:
 * send it as `after` to go on.
 */

import { ADMIN_CLIENT } from "../worker/clients";
import { ownedBucket } from "../core/bucket-owner";
import { DomainError } from "../core/errors";
import { readJsonObject, type RequestContext } from "../worker/http";
import { compareKeys, type KvItem, type KvScanPage } from "../kv/kv";
import {
  BINARY_TYPE,
  blobSize,
  discardBlob,
  readBlob,
  uploadBlob,
} from "../kv/large-values";
import { shardStub } from "../cluster/residency";
import {
  callOwner,
  callSharedOwner,
  mapSourceFor,
  NOT_COLOCATED,
} from "../cluster/router";
import { copySpeaksFor } from "../cluster/shard-map";
import { withRetry } from "../core/retry";
import type { Result } from "../core/errors";
import { unwrap } from "../core/errors";
import {
  MAX_ID_BYTES,
  MAX_KEY_BYTES,
  maxJsonArray,
  maxJsonString,
  validateId,
  validateKey,
  validatePrefix,
} from "../core/validation";

/** Most keys one request restores. */
export const MAX_RESTORE_KEYS = 100;

/**
 * The largest body POST /admin/restore-keys reads: the longest `from`,
 * `keys`, `prefix` and `after`, every string at its longest JSON, plus
 * room for the field names, `limit` and `dryRun`. (The default 4 KiB
 * would refuse 100 keys of more than about 40 bytes.)
 */
export const MAX_RESTORE_KEYS_BODY_BYTES =
  256 +
  maxJsonString(MAX_ID_BYTES) +
  maxJsonArray(MAX_RESTORE_KEYS, MAX_KEY_BYTES) +
  2 * maxJsonString(MAX_KEY_BYTES);

/** What happened, or would happen, to one key. */
export interface KeyRestore {
  readonly key: string;
  readonly action: "write" | "delete" | "skip";
  /** Why a key was skipped. */
  readonly reason?: string;
}

export interface RestoreKeysReport {
  readonly from: string;
  readonly dryRun: boolean;
  readonly written: number;
  readonly deleted: number;
  readonly skipped: number;
  readonly results: readonly KeyRestore[];
  /** With a prefix: pass as `after` for the next page; null when done. */
  readonly next: string | null;
}

/** Either keys or a prefix, never both. */
type Request = {
  readonly from: string;
  readonly after: string | null;
  readonly limit: number;
  readonly dryRun: boolean;
} & (
  | { readonly keys: readonly string[]; readonly prefix: null }
  | { readonly keys: null; readonly prefix: string }
);

function parse(body: Record<string, unknown>): Request {
  const { from, keys, prefix, after, limit, dryRun } = body;
  if (typeof from !== "string") {
    throw new DomainError("invalid_request", "from must name a restored copy");
  }
  validateId(from, "from");
  if ((keys === undefined) === (prefix === undefined)) {
    throw new DomainError("invalid_request", "give either keys or a prefix");
  }
  if (keys !== undefined) {
    if (
      !Array.isArray(keys) ||
      keys.length === 0 ||
      keys.length > MAX_RESTORE_KEYS ||
      !keys.every((key): key is string => typeof key === "string")
    ) {
      throw new DomainError(
        "invalid_request",
        `keys must be 1 to ${MAX_RESTORE_KEYS} strings`,
      );
    }
    keys.forEach((key: string) => validateKey(key));
  }
  if (prefix !== undefined) {
    if (typeof prefix !== "string") {
      throw new DomainError("invalid_request", "prefix must be a string");
    }
    validatePrefix(prefix);
  }
  // As GET /kv's: a cursor is a key, or empty for the start.
  if (after !== undefined && after !== null) {
    if (typeof after !== "string") {
      throw new DomainError("invalid_request", "after must be a string");
    }
    if (after !== "") {
      validateKey(after);
    }
  }
  const pageSize = limit ?? MAX_RESTORE_KEYS;
  if (
    typeof pageSize !== "number" ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_RESTORE_KEYS
  ) {
    throw new DomainError(
      "invalid_request",
      `limit must be between 1 and ${MAX_RESTORE_KEYS}`,
    );
  }
  if (dryRun !== undefined && typeof dryRun !== "boolean") {
    throw new DomainError("invalid_request", "dryRun must be true or false");
  }
  const page = {
    after: after === undefined || after === null || after === "" ? null : after,
    limit: pageSize,
    dryRun: dryRun === true,
  };
  if (keys !== undefined) {
    return {
      from,
      after: page.after,
      limit: page.limit,
      dryRun: page.dryRun,
      keys: [...new Set(keys)],
      prefix: null,
    };
  }
  if (prefix === undefined) {
    throw new DomainError("invalid_request", "give either keys or a prefix");
  }
  return {
    from,
    after: page.after,
    limit: page.limit,
    dryRun: page.dryRun,
    keys: null,
    prefix,
  };
}

/** POST /admin/restore-keys. */
export async function restoreKeys(
  ctx: RequestContext,
): Promise<RestoreKeysReport> {
  const request = parse(
    await readJsonObject(ctx.request, MAX_RESTORE_KEYS_BODY_BYTES),
  );
  const copy = shardStub(ctx.env, request.from);
  await requireCopySpeaksFor(
    ctx,
    request.from,
    request.keys ?? [request.prefix],
  );
  const now = Date.now();

  // What the copy has: the keys asked for, or a page of the prefix.
  let wanted: { key: string; item: KvItem | null; held: boolean }[];
  let next: string | null = null;
  if (request.keys !== null) {
    const keys = request.keys;
    const items = unwrap(
      await withRetry(
        async (): Promise<Result<(KvItem | null)[]>> =>
          await copy.restoredItems(keys),
      ),
    );
    wanted = keys.map((key, index) => {
      const item = items[index] ?? null;
      return { key, item, held: item !== null };
    });
  } else {
    const prefix = request.prefix;
    const page = unwrap(
      await withRetry(
        async (): Promise<Result<KvScanPage>> =>
          await copy.restoredScan({
            prefix,
            after: request.after,
            limit: request.limit,
          }),
      ),
    );
    const live = await liveKeys(
      ctx,
      prefix,
      request.after,
      page.next,
      request.limit,
    );
    // Merge-iterate copy items and live keys in UTF-8 key order so combined
    // writes and deletes stay bounded by request.limit.
    const merged: (
      | { readonly kind: "copy"; readonly item: KvItem }
      | { readonly kind: "delete"; readonly key: string }
    )[] = [];
    let ci = 0;
    let li = 0;
    while (
      merged.length < request.limit &&
      (ci < page.items.length || li < live.keys.length)
    ) {
      const copyItem = page.items[ci];
      const liveKey = live.keys[li];
      if (copyItem !== undefined && liveKey !== undefined) {
        const cmp = compareKeys(copyItem.key, liveKey);
        if (cmp < 0) {
          merged.push({ kind: "copy", item: copyItem });
          ci += 1;
        } else if (cmp === 0) {
          merged.push({ kind: "copy", item: copyItem });
          ci += 1;
          li += 1;
        } else {
          merged.push({ kind: "delete", key: liveKey });
          li += 1;
        }
      } else if (copyItem !== undefined) {
        merged.push({ kind: "copy", item: copyItem });
        ci += 1;
      } else if (liveKey !== undefined) {
        merged.push({ kind: "delete", key: liveKey });
        li += 1;
      }
    }
    const stoppedEarly =
      ci < page.items.length || li < live.keys.length || live.hasMore;
    if (stoppedEarly) {
      const last = merged.at(-1);
      next =
        last === undefined
          ? page.next
          : last.kind === "copy"
            ? last.item.key
            : last.key;
    } else {
      next = page.next;
    }
    wanted = merged.map((entry) =>
      entry.kind === "copy"
        ? { key: entry.item.key, item: entry.item, held: true }
        : { key: entry.key, item: null, held: true },
    );
  }

  const results: KeyRestore[] = [];
  for (const { key, item, held } of wanted) {
    if (!held) {
      results.push({
        key,
        action: "skip",
        reason: "the copy does not hold this key's slot",
      });
      continue;
    }
    if (item === null || item.version === null || !isLive(item, now)) {
      results.push({ key, action: "delete" });
      if (!request.dryRun) {
        // semguard: -typescript/no-await-in-loop -- keys are restored one at a time, in order: an error stops before any later key is changed, and keys under one prefix often share an owner
        await deleteKey(ctx, key);
      }
      continue;
    }
    if (request.dryRun) {
      results.push({ key, action: "write" });
      continue;
    }
    try {
      // semguard: -typescript/no-await-in-loop -- keys are restored one at a time, in order: an error stops before any later key is changed, and keys under one prefix often share an owner
      await writeKey(ctx, key, item, now);
      results.push({ key, action: "write" });
    } catch (error) {
      if (error instanceof DomainError && error.code === "internal") {
        // A large value whose bytes are gone (older than the grace period).
        results.push({ key, action: "skip", reason: error.message });
        continue;
      }
      throw error;
    }
  }
  return {
    from: request.from,
    dryRun: request.dryRun,
    written: results.filter((r) => r.action === "write").length,
    deleted: results.filter((r) => r.action === "delete").length,
    skipped: results.filter((r) => r.action === "skip").length,
    results,
    next,
  };
}

/**
 * Refuses keys, or a prefix, that the copy's source does not hold by the
 * current map's placements (shard-map.ts copySpeaksFor): the copy would
 * read their live keys as absent, and they would be deleted. Read from
 * the Directory, not the hint: a placement migrated since the hint was
 * published must count. A copy that is not a finished one is refused by
 * its own RPCs right after.
 */
async function requireCopySpeaksFor(
  ctx: RequestContext,
  from: string,
  keys: readonly string[],
): Promise<void> {
  const { restoredFrom } = await withRetry(() =>
    shardStub(ctx.env, from).backupStatus(),
  );
  if (restoredFrom === null) {
    return;
  }
  const map = await mapSourceFor(ctx.env).readAuthoritative();
  const foreign = keys.filter((key) => !copySpeaksFor(map, restoredFrom, key));
  if (foreign.length > 0) {
    throw new DomainError(
      "invalid_request",
      `a copy of ${restoredFrom} does not speak for ${foreign.length === 1 ? "this key" : `${foreign.length} of these keys`} by the current map: keys a tenant placement holds are restored from a copy of the placement's shard (GET /admin/placements), all other keys from a copy of their slot's shard`,
    );
  }
}

function isLive(item: KvItem, now: number): boolean {
  return (item.expiresAt ?? null) === null || (item.expiresAt as number) > now;
}

/** Live keys under `prefix`, after `after`, up to and including `upTo` (at most `maxKeys`). */
async function liveKeys(
  ctx: RequestContext,
  prefix: string,
  after: string | null,
  upTo: string | null,
  maxKeys: number,
): Promise<{ readonly keys: string[]; readonly hasMore: boolean }> {
  const keys: string[] = [];
  let cursor = after;
  for (;;) {
    const from = cursor;
    const remaining = maxKeys - keys.length;
    // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page
    const page = await callSharedOwner(ctx.env, [prefix], (shard) =>
      shard.scanKeys({
        prefix,
        after: from,
        limit: Math.min(1000, remaining + 1),
        snapshot: null,
        withValues: false,
      }),
    );
    if (page === NOT_COLOCATED) {
      throw new Error("a prefix lives in one slot");
    }
    for (const item of page.items) {
      // In SQLite's order (UTF-8 bytes), which the pages come in; `>` on
      // strings would stop early, or late, at characters above U+FFFF.
      if (upTo !== null && compareKeys(item.key, upTo) > 0) {
        return { keys, hasMore: false };
      }
      if (keys.length >= maxKeys) {
        return { keys, hasMore: true };
      }
      keys.push(item.key);
    }
    // A page can be empty and still have a `next` (scanKeys stops after
    // so many deleted keys); past `upTo` there is nothing more to collect.
    if (
      page.next === null ||
      (upTo !== null && compareKeys(page.next, upTo) >= 0)
    ) {
      return { keys, hasMore: false };
    }
    if (keys.length >= maxKeys) {
      return { keys, hasMore: true };
    }
    cursor = page.next;
  }
}

async function writeKey(
  ctx: RequestContext,
  key: string,
  item: KvItem,
  now: number,
): Promise<void> {
  const blob = item.blob ?? null;
  const object = blob === null ? null : await readBlob(ctx.env.BACKUPS, blob);
  if (object !== null && blob !== null && object.size !== blobSize(blob)) {
    await object.body?.cancel();
    throw new DomainError("internal", "a large value's bytes are damaged");
  }
  let uploaded: { readonly blob: string; readonly digest: string } | null =
    null;
  if (object !== null && blob !== null) {
    const bytes = await object.arrayBuffer();
    if (bytes.byteLength !== blobSize(blob)) {
      throw new DomainError("internal", "a large value's bytes are damaged");
    }
    uploaded = await uploadBlob(
      await ownedBucket(ctx.env.BACKUPS, ctx.env.DEPLOYMENT),
      bytes,
      object.httpMetadata?.contentType === BINARY_TYPE,
    );
  }
  const expiresAt = item.expiresAt ?? null;
  const idempotencyKey = `restore:${crypto.randomUUID()}`;
  let attempts = 0;
  try {
    await write();
  } catch (error) {
    // A refused write did not keep the new object; an unknown outcome
    // may have, so it stays (as in routes/kv.ts). After a retry an
    // earlier attempt may have been applied: it stays too.
    if (
      uploaded !== null &&
      attempts === 1 &&
      error instanceof DomainError &&
      error.code !== "unavailable"
    ) {
      ctx.waitUntil(discardBlob(ctx.env.BACKUPS, uploaded.blob));
    }
    throw error;
  }

  function write() {
    return callOwner(ctx.env, [key], (shard) => {
      attempts++;
      return shard.putValue(
        key,
        item.value ?? "",
        { kind: "any" },
        idempotencyKey,
        {
          // Attribution: an operator's restore.
          by: ADMIN_CLIENT,
          ...(expiresAt === null
            ? {}
            : { ttlMs: Math.max(1, expiresAt - now) }),
          ...(uploaded === null
            ? {}
            : { blob: { ref: uploaded.blob, digest: uploaded.digest } }),
        },
      );
    });
  }
}

async function deleteKey(ctx: RequestContext, key: string): Promise<void> {
  const idempotencyKey = `restore:${crypto.randomUUID()}`;
  await callOwner(ctx.env, [key], (shard) =>
    shard.deleteValue(key, { kind: "any" }, idempotencyKey, {
      by: ADMIN_CLIENT,
    }),
  );
}
