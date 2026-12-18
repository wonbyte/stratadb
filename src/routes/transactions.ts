/**
 * Multi-key transactions over the key-value store.
 *
 *   POST /transactions/read     read several keys at one snapshot
 *   POST /transactions/commit   write several keys atomically, if nothing
 *                               that was read has changed
 *
 * The intended use is optimistic: read (remember the versions), compute,
 * then commit listing what was read. If another commit touched any of those
 * keys in between, the commit answers 409 and the client starts over.
 * Listing keys that were only READ is what prevents write skew.
 *
 * A read must stay in one slot, which a client arranges with a {hash tag}
 * in the key (see partition.ts). A commit may span slots: then it runs as
 * a two-phase commit over one part per slot (coordinator/kv-commits.ts), slower
 * than a commit within one slot but just as atomic and serializable.
 */

import {
  requireDirectWrites,
  requireKeys,
  storedIdempotencyKey,
} from "../worker/scope";
import { requireValidValues, withSchemaWarnings } from "../worker/schemas";
import { utf8ByteLength } from "../core/validation";
import { coordinatorFor, nextAttempt } from "../coordinator/coordinator";
import { isDryRun } from "../worker/dry-run";
import { sha256Hex } from "../core/digest";
import { DomainError, unwrap, type Result } from "../core/errors";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "../worker/http";
import {
  commonSlot,
  MAX_READ_KEYS,
  MAX_TXN_READS,
  MAX_TXN_WRITES,
  validateClientIdempotencyKey,
  validateCommit,
  type KvCommit,
  type KvRead,
  type KvWrite,
} from "../kv/kv";
import type { KvTxnOutcome, KvTxnPart } from "../coordinator/kv-commits";
import { slotOf } from "../slots/partition";
import { callOwner, requireWholeParts, routingMap } from "../cluster/router";
import { slotPartOf } from "../cluster/shard-map";
import { withRetry } from "../core/retry";
import {
  MAX_KEY_BYTES,
  maxJsonArray,
  validateKey,
  validateValue,
} from "../core/validation";
import { IDEMPOTENCY_KEY_HEADER, REPLAYED_HEADER } from "./ledger";
import { dryRunAnswer, itemJson, ttlMsOf } from "./kv";
import { fenceOf } from "./leases";
import { notColocated, type Fence } from "../kv/leases";

/**
 * Largest commit body accepted, in bytes: room for the maximum number of
 * maximum-size values (16 x 64 KiB) even when JSON escaping makes each
 * byte six (a \uXXXX escape), and still far below any platform request or
 * RPC limit.
 */
export const MAX_COMMIT_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Largest snapshot-read body accepted, in bytes: room for the maximum
 * number of maximum-length keys, with JSON escaping (a key can need up to
 * six bytes per UTF-8 byte when written as a \uXXXX escape), plus 256 for
 * the braces, the field names and `snapshot`. About 192 KiB.
 */
export const MAX_READ_BODY_BYTES =
  256 + maxJsonArray(MAX_READ_KEYS, MAX_KEY_BYTES);

function invalid(reason: string): DomainError {
  return new DomainError("invalid_request", reason);
}

function arrayField(body: Record<string, unknown>, name: string): unknown[] {
  const value = body[name] ?? [];
  if (!Array.isArray(value)) {
    throw invalid(`${name} must be an array`);
  }
  return value;
}

function objectItem(item: unknown, name: string): Record<string, unknown> {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    throw invalid(`every element of ${name} must be an object`);
  }
  return item as Record<string, unknown>;
}

function keyOf(item: Record<string, unknown>, name: string): string {
  const key = item["key"];
  if (typeof key !== "string") {
    throw invalid(`every element of ${name} needs a string key`);
  }
  return key;
}

function parseRead(item: unknown): KvRead {
  const read = objectItem(item, "reads");
  const version = read["version"];
  if (version !== null && typeof version !== "number") {
    throw invalid("a read version must be a number, or null for an absent key");
  }
  return { key: keyOf(read, "reads"), version };
}

/** A parsed write, with its time-to-live as the client sent it. */
export interface ParsedWrite {
  readonly write: KvWrite;
  readonly ttlMs: number | null;
}

/**
 * A write is `{ key, value }`, optionally with `ttl` (seconds), or
 * `{ key, delete: true }` to remove it.
 */
export function parseWrite(item: unknown, now: number): ParsedWrite {
  const write = objectItem(item, "writes");
  const key = keyOf(write, "writes");
  if (write["delete"] === true) {
    return { write: { key, value: null }, ttlMs: null };
  }
  const value = write["value"];
  if (typeof value !== "string") {
    throw invalid("a write needs a string value, or delete: true");
  }
  const ttlMs = ttlMsOf(write["ttl"]);
  return {
    write: { key, value, expiresAt: ttlMs === null ? null : now + ttlMs },
    ttlMs,
  };
}

/**
 * Digests the transaction, so the shard can tell a retry (same key, same
 * transaction) from a key reused for something else. A write's time-to-
 * live counts as the client sent it, not the expiry time it gives, so a
 * retry later matches; writes without one digest as they always did.
 */
function fingerprintOf(
  reads: readonly KvRead[],
  writes: readonly ParsedWrite[],
): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      reads.map((read) => [read.key, read.version]),
      writes.map(({ write, ttlMs }) =>
        ttlMs === null
          ? [write.key, write.value]
          : [write.key, write.value, ttlMs],
      ),
    ]),
  );
}

async function postRead(ctx: RequestContext): Promise<Response> {
  const body = await readJsonObject(ctx.request, MAX_READ_BODY_BYTES);
  const keys = arrayField(body, "keys");
  if (keys.length > MAX_READ_KEYS) {
    throw invalid(`at most ${MAX_READ_KEYS} keys can be read at once`);
  }
  if (!keys.every((key): key is string => typeof key === "string")) {
    throw invalid("keys must be an array of strings");
  }
  const snapshot = body["snapshot"] ?? null;
  if (
    snapshot !== null &&
    (typeof snapshot !== "number" ||
      !Number.isSafeInteger(snapshot) ||
      snapshot < 0)
  ) {
    throw invalid("snapshot must be a non-negative integer");
  }
  requireKeys(ctx, keys);
  // Checked here as well as in the shard: it decides where to route.
  commonSlot(keys);
  const [routingKey] = keys;
  if (routingKey === undefined) {
    throw invalid("at least one key is required");
  }
  // Keys of one slot on both sides of a tenant placement's prefix have
  // no snapshot in common: refused by the map that knows the placement.
  const view = await callOwner(
    ctx.env,
    [routingKey],
    (shard) => shard.readKeys(keys, snapshot),
    { together: keys },
  );
  return jsonResponse(200, {
    snapshot: view.snapshot,
    items: view.items.map((item) =>
      item.version === null
        ? { key: item.key, value: null, version: null }
        : itemJson(item),
    ),
  });
}

async function parseCommit(ctx: RequestContext): Promise<KvCommit> {
  const supplied = ctx.request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (supplied === null) {
    throw invalid("the Idempotency-Key header is required");
  }
  validateClientIdempotencyKey(supplied);
  const idempotencyKey = await storedIdempotencyKey(ctx, supplied);
  const body = await readJsonObject(ctx.request, MAX_COMMIT_BODY_BYTES);
  const rawReads = arrayField(body, "reads");
  if (rawReads.length > MAX_TXN_READS) {
    throw invalid(`a transaction can read at most ${MAX_TXN_READS} keys`);
  }
  const rawWrites = arrayField(body, "writes");
  if (rawWrites.length === 0 || rawWrites.length > MAX_TXN_WRITES) {
    throw invalid(
      `a transaction must write between 1 and ${MAX_TXN_WRITES} keys`,
    );
  }
  const reads = rawReads.map(parseRead);
  const now = Date.now();
  const parsed = rawWrites.map((item) => parseWrite(item, now));
  const writes = parsed.map(({ write }) => write);
  for (const write of writes) {
    // Checked before any coordinator call; the shard checks again.
    if (write.value !== null) {
      validateValue(write.value);
    }
  }
  return {
    reads,
    writes,
    idempotencyKey,
    fingerprint: await fingerprintOf(reads, parsed),
  };
}

/** The written values of a commit, to check against their schemas. */
export function valuesOf(
  writes: readonly KvWrite[],
): { key: string; text: string; size: number }[] {
  return writes.flatMap((write) =>
    write.value === null
      ? []
      : [
          {
            key: write.key,
            text: write.value,
            size: utf8ByteLength(write.value),
          },
        ],
  );
}

/** What a commit did, or (a dry run) would do. */
export interface CommitResult {
  /** The commit sequence of a commit that touched one slot. */
  readonly snapshot?: number;
  /** Per slot, its commit sequence (null where not known). */
  readonly snapshots: Readonly<Record<string, number | null>>;
  /** Per written key, its new version (null where not known). */
  readonly versions: Readonly<Record<string, number | null>>;
  /** A retry of a commit already applied (or, dry, one that would be). */
  readonly replayed: boolean;
  /**
   * Across slots: the commit was decided, but the record of some part is
   * gone (`transaction_not_prepared`), so its keys' versions are null and
   * their writes are not confirmed. Absent otherwise.
   */
  readonly failure?: { readonly code: string; readonly reason: string };
}

/**
 * Runs a validated commit whose keys the caller may write (scope checked
 * before), stamped with the caller's client (attribution, from
 * authentication alone): one slot on its shard, several through the
 * coordinator. A dry run (`dryRun`) rehearses it instead and writes
 * nothing: one slot by the shard's `dryRunCommit`, several by each
 * part's `dryRunKvPart` on its own shard, without a coordinator or a
 * two-phase commit, each a check of that slot as it is (not a
 * reservation: a later commit may still conflict). The commit of
 * `POST /transactions/commit` and of `POST /kv-undo` (routes/undo.ts).
 */
export async function runCommit(
  ctx: RequestContext,
  unstamped: KvCommit,
  dryRun: boolean,
  fence?: Fence,
): Promise<CommitResult> {
  const commit: KvCommit = { ...unstamped, by: ctx.client };
  const keys = [
    ...commit.writes.map((write) => write.key),
    ...commit.reads.map((read) => read.key),
  ];
  // One commit sequence per part of a slot: keys a tenant placement's
  // prefix splits within one slot cannot commit together (checked again
  // by each map a call routes with, and by the coordinator's).
  await requireWholeParts(ctx.env, keys);
  if (new Set(keys.map(slotOf)).size > 1) {
    if (fence !== undefined) {
      // fenceOf refuses this first; a fence is checked on one shard only.
      throw notColocated();
    }
    return runMultiSlotCommit(ctx, commit, dryRun);
  }
  commonSlot(keys);
  const [routingKey] = keys;
  if (routingKey === undefined) {
    throw invalid("at least one key is required");
  }
  const together = {
    together: fence === undefined ? keys : [...keys, fence.name],
  };
  const outcome = dryRun
    ? await callOwner(
        ctx.env,
        [routingKey],
        (shard) => shard.dryRunCommit(commit, fence),
        together,
      )
    : await callOwner(
        ctx.env,
        [routingKey],
        (shard) => shard.commitKeys(commit, ctx.requestId, fence),
        together,
      );
  // Every written key's new version is the slot's commit sequence.
  return {
    snapshot: outcome.snapshot,
    snapshots: {
      [slotPartOf(await routingMap(ctx.env), routingKey)]: outcome.snapshot,
    },
    versions: Object.fromEntries(
      commit.writes.map((write) => [write.key, outcome.snapshot]),
    ),
    replayed: outcome.replayed,
  };
}

/**
 * Answers 200 with the commit's snapshot number. A retry with the same
 * Idempotency-Key gets the same answer and `Idempotent-Replayed: true`,
 * even though by then the versions it read are no longer current. A dry
 * run answers 200 with `dryRun: true` and `outcome` "committed" or
 * "would_replay".
 */
async function postCommit(ctx: RequestContext): Promise<Response> {
  const dryRun = isDryRun(ctx.request);
  const commit = await parseCommit(ctx);
  validateCommit(commit);
  const keys = [
    ...commit.writes.map((write) => write.key),
    ...commit.reads.map((read) => read.key),
  ];
  keys.forEach(validateKey);
  requireKeys(ctx, keys);
  requireDirectWrites(
    ctx,
    commit.writes.map((write) => write.key),
  );
  const warnings = await requireValidValues(ctx, valuesOf(commit.writes));
  // A fence is checked in the commit's own transaction, on one shard: a
  // fenced commit's keys share one slot with the lease (kv/leases.ts).
  const slots = new Set(keys.map(slotOf));
  const fence = fenceOf(ctx, slots.size === 1 ? ([...slots][0] ?? null) : null);
  const result = await runCommit(ctx, commit, dryRun, fence ?? undefined);
  const body = {
    ...(result.snapshot === undefined ? {} : { snapshot: result.snapshot }),
    snapshots: result.snapshots,
    versions: result.versions,
    ...(result.failure === undefined ? {} : { failure: result.failure }),
    // A candidate schema's violations: written anyway (worker/schemas.ts).
    ...(warnings.length === 0 ? {} : { schemaWarnings: warnings }),
  };
  if (dryRun) {
    return withSchemaWarnings(
      dryRunAnswer({
        outcome: result.replayed ? "would_replay" : "committed",
        ...body,
      }),
      warnings,
    );
  }
  return withSchemaWarnings(
    jsonResponse(
      200,
      body,
      result.replayed ? { [REPLAYED_HEADER]: "true" } : {},
    ),
    warnings,
  );
}

/**
 * A commit whose keys span slots: split by slot and run by the coordinator
 * the transaction id hashes to, each slot's commit sequence and each
 * written key's new version in its answer. A dry run checks each part on
 * its slot's shard instead (`dryRunKvPart`): every part prepared means
 * the commit would go ahead, any part already applied that it would
 * replay; its sequences are not known before the commit, so null.
 */
async function runMultiSlotCommit(
  ctx: RequestContext,
  commit: KvCommit,
  dryRun: boolean,
): Promise<CommitResult> {
  const parts = new Map<number, { reads: KvRead[]; writes: KvWrite[] }>();
  const partOf = (key: string) => {
    const slot = slotOf(key);
    let part = parts.get(slot);
    if (part === undefined) {
      part = { reads: [], writes: [] };
      parts.set(slot, part);
    }
    return part;
  };
  for (const read of commit.reads) {
    partOf(read.key).reads.push(read);
  }
  for (const write of commit.writes) {
    partOf(write.key).writes.push(write);
  }
  const split: KvTxnPart[] = [...parts]
    .sort(([a], [b]) => a - b)
    .map(([slot, part], index) => ({
      slot,
      ...part,
      by: commit.by ?? null,
      // The commit's note goes with the stored request, once.
      ...(index === 0 && commit.note !== undefined
        ? { note: commit.note }
        : {}),
    }));
  if (dryRun) {
    const attempt = nextAttempt(0);
    const peers = split.map((part) => part.slot);
    const votes = await Promise.all(
      split.map((part) => {
        const [routingKey] = [
          ...part.writes.map((write) => write.key),
          ...part.reads.map((read) => read.key),
        ];
        if (routingKey === undefined) {
          throw invalid("a part has no keys");
        }
        return callOwner(ctx.env, [routingKey], (shard) =>
          shard.dryRunKvPart({
            txnId: commit.idempotencyKey,
            attempt,
            slot: part.slot,
            reads: part.reads,
            writes: part.writes,
            fingerprint: commit.fingerprint,
            peers,
            by: commit.by ?? null,
          }),
        );
      }),
    );
    const labels = await partLabels(ctx.env, split);
    return {
      snapshots: Object.fromEntries(
        split.map((part) => [labels.get(part.slot) ?? part.slot, null]),
      ),
      versions: Object.fromEntries(
        commit.writes.map((write) => [write.key, null]),
      ),
      replayed: votes.some((vote) => vote === "applied"),
    };
  }
  const outcome = unwrap(
    await withRetry(
      async (): Promise<Result<KvTxnOutcome>> =>
        await coordinatorFor(ctx.env, commit.idempotencyKey).runKv(
          {
            txnId: commit.idempotencyKey,
            fingerprint: commit.fingerprint,
            parts: split,
          },
          ctx.requestId,
        ),
    ),
  );
  const labels = await partLabels(ctx.env, split);
  return {
    snapshots: Object.fromEntries(
      Object.entries(outcome.sequences).map(([slot, sequence]) => [
        labels.get(Number(slot)) ?? slot,
        sequence,
      ]),
    ),
    versions: Object.fromEntries(
      commit.writes.map((write) => [
        write.key,
        outcome.sequences[slotOf(write.key)] ?? null,
      ]),
    ),
    replayed: outcome.replayed,
    ...(outcome.incomplete === undefined
      ? {}
      : {
          failure: {
            code: outcome.incomplete.code,
            reason: outcome.incomplete.reason,
          },
        }),
  };
}

/**
 * Each part's label in an answer's `snapshots`: its slot, or its slot and
 * placement (shard-map.ts slotPartOf), so that a slot's two sequences are
 * never taken for one. With no placement, the slot's number as before.
 */
async function partLabels(
  env: Cloudflare.Env,
  parts: readonly KvTxnPart[],
): Promise<Map<number, string>> {
  const map = await routingMap(env);
  const labels = new Map<number, string>();
  for (const part of parts) {
    const [key] = [
      ...part.writes.map((write) => write.key),
      ...part.reads.map((read) => read.key),
    ];
    if (key !== undefined) {
      labels.set(part.slot, slotPartOf(map, key));
    }
  }
  return labels;
}

/**
 * Routes a path below /transactions. Returns null when nothing matches.
 */
export function handleTransactions(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response | null {
  if (segments.length !== 1) {
    return null;
  }
  if (segments[0] === "read") {
    return dispatch(ctx, { POST: postRead });
  }
  if (segments[0] === "commit") {
    return dispatch(ctx, { POST: postCommit });
  }
  return null;
}
