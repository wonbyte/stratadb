/**
 * POST /kv-undo: puts keys back as they were at a point of the change
 * feed, as one conditional commit.
 *
 *   { "cursors": ["1.16.j"], "prefix": "{user:42}:", "by": "agent" }
 *   { "cursors": ["1.16.j", "1.2a.k"], "keys": ["{a}x", "{b}y"] }
 *
 * The point is a change-feed cursor per slot (GET /kv-changes gives one,
 * and `x-stratadb-snapshot` is the same number for one key): the undo
 * restores each key to what a snapshot read at that point sees. With a
 * `prefix` (one slot, one cursor) the keys are those the feed shows
 * changed after the cursor, by the client `by` only when it is given;
 * with `keys`, those keys (every key's slot needs its cursor).
 *
 * The plan: for each key, its value at the point and its version now. A
 * key whose version is unchanged is left alone; one that did not exist
 * then is deleted; one that did gets that value back (its time-to-live
 * as it was, a large value as a copy of its R2 object, which must still
 * exist), as a new version. The plan is applied as ONE commit
 * (routes/transactions.ts runCommit: one slot on its shard, several by
 * the coordinator's two-phase commit) whose reads are every planned key
 * at the version the plan saw: if any changed since, nothing is undone,
 * and the answer (409 `transaction_conflict`) lists which, so a later
 * write by anyone is never overwritten (THREAT-MODEL.md, I29). It is the
 * existing multi-slot commit with conditions, not a new protocol.
 *
 * Limits: at most MAX_TXN_WRITES keys (the commit's limit); a prefix with
 * more changed keys is refused with their list, to undo by `keys` a page
 * at a time. Only within the history the shards keep: superseded versions
 * live five minutes (VERSION_RETENTION_MS, kv.ts), and a point older than
 * that is `cursor_expired`. Ledger entries are never undone: money moves
 * only by transfers, and a transfer is reversed by a new one.
 *
 * Like every write: scope before any shard call (every key undone must be
 * one the token may write), an Idempotency-Key (stored per client as a
 * commit's), refused for read-only clients and in maintenance, and a dry
 * run (`X-Stratadb-Dry-Run: true`) that plans, checks and writes nothing.
 *
 * A retry with the same Idempotency-Key looks for the first attempt's
 * commit FIRST (recordedUndo): the plan's summary is kept with the
 * commit's record (a note: on the shard for one slot, in the
 * coordinator's record across slots), and a replay answers from it, the
 * same keys undone and unchanged as the first answer. Only without one
 * (no commit yet, its record forgotten, a note not kept: an older
 * release's commit, a slot moved or restored since) does it plan again,
 * as a first attempt does.
 */

import { ownedBucket } from "../core/bucket-owner";
import { sha256Hex } from "../core/digest";
import { DomainError, isMissingMethod } from "../core/errors";
import { maxJsonArray, maxJsonString, MAX_KEY_BYTES } from "../core/validation";
import { validateKey, validatePrefix } from "../core/validation";
import {
  callEachSlotPart,
  callOwner,
  callSharedOwner,
  NOT_COLOCATED,
  requireWholeParts,
  routingMap,
} from "../cluster/router";
import {
  compareKeys,
  MAX_CHANGES_LIMIT,
  MAX_TXN_WRITES,
  prefixSlot,
  type KvItem,
  type KvRead,
  type KvWrite,
} from "../kv/kv";
import {
  blobObjectKey,
  blobSize,
  copyBlob,
  discardBlob,
} from "../kv/large-values";
import { slotOf } from "../slots/partition";
import { slotPartOf } from "../cluster/shard-map";
import { withRetry } from "../core/retry";
import { coordinatorFor } from "../coordinator/coordinator";
import { validateClientName } from "../worker/clients";
import { isDryRun } from "../worker/dry-run";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "../worker/http";
import {
  requiredIdempotencyKey,
  requireDirectWrites,
  requireKeys,
  requirePrefix,
} from "../worker/scope";
import { CHANGE_CURSOR_PATTERN, decodeChangeCursor, dryRunAnswer } from "./kv";
import { REPLAYED_HEADER } from "./ledger";
import { runCommit, type CommitSends } from "./transactions";

/** Most cursors (slots) one undo names: one per key at most. */
const MAX_UNDO_CURSORS = MAX_TXN_WRITES;

/** A change-feed cursor's longest form ("1." + 2 + "." + 11). */
const MAX_CURSOR_LENGTH = 16;

/**
 * Largest undo body: the most keys of the longest length with every byte
 * JSON-escaped, a prefix as long, the cursors, a client name, and 1 KiB
 * for the field names and punctuation.
 */
export const MAX_UNDO_BODY_BYTES =
  1024 +
  maxJsonArray(MAX_TXN_WRITES, MAX_KEY_BYTES) +
  maxJsonString(MAX_KEY_BYTES) +
  maxJsonArray(MAX_UNDO_CURSORS, MAX_CURSOR_LENGTH);

/**
 * Most change-feed pages an undo of a prefix reads to find its keys: each
 * is a bounded look at the slot (MAX_CHANGES_LIMIT changes, 10,000
 * versions), and five minutes of a busy slot's history fits in far fewer.
 */
const MAX_FEED_PAGES = 20;

/** Most changed keys a refusal lists, for the caller to page by `keys`. */
const MAX_LISTED_KEYS = 200;

/** What happens to one key. */
type Action = "restored" | "deleted" | "unchanged";

/** One key of the plan. */
interface PlannedKey {
  readonly key: string;
  /** Its value at the point; version null when it did not exist then. */
  readonly then: KvItem;
  /** Its version now (null: absent), which the commit is conditioned on. */
  readonly now: number | null;
  readonly action: Action;
}

function invalid(
  reason: string,
  details?: Readonly<Record<string, unknown>>,
): DomainError {
  return new DomainError("invalid_request", reason, details);
}

/** The slot a cursor is of, for a cursor that matched the pattern. */
function cursorSlot(cursor: string): number {
  return parseInt(cursor.split(".")[1] ?? "", 36);
}

/** The parsed request. */
interface UndoRequest {
  /** Per slot, the sequence to go back to. */
  readonly points: ReadonlyMap<number, number>;
  readonly prefix: string | null;
  readonly by: string | null;
  readonly keys: readonly string[] | null;
}

/**
 * Parses and validates the body, and checks the token's scope over every
 * key or the prefix before anything else is done.
 * @throws DomainError `invalid_request`, `forbidden`.
 */
function parseUndo(
  ctx: RequestContext,
  body: Record<string, unknown>,
): UndoRequest {
  const rawCursors = body["cursors"];
  if (
    !Array.isArray(rawCursors) ||
    rawCursors.length === 0 ||
    rawCursors.length > MAX_UNDO_CURSORS ||
    !rawCursors.every(
      (cursor): cursor is string =>
        typeof cursor === "string" && CHANGE_CURSOR_PATTERN.test(cursor),
    )
  ) {
    throw invalid(
      `cursors must be 1 to ${MAX_UNDO_CURSORS} change-feed cursors, one per slot`,
    );
  }
  const points = new Map<number, number>();
  for (const cursor of rawCursors) {
    const slot = cursorSlot(cursor);
    if (points.has(slot)) {
      throw invalid("cursors names one slot twice");
    }
    points.set(slot, decodeChangeCursor(cursor, slot));
  }
  const prefix = body["prefix"] ?? null;
  const rawKeys = body["keys"] ?? null;
  const rawBy = body["by"] ?? null;
  const by = rawBy === null ? null : validateClientName(rawBy);
  if ((prefix === null) === (rawKeys === null)) {
    throw invalid("send either prefix or keys");
  }
  if (prefix !== null) {
    if (typeof prefix !== "string") {
      throw invalid("prefix must be a string");
    }
    validatePrefix(prefix);
    requirePrefix(ctx, prefix);
    const slot = prefixSlot(prefix);
    if (points.size !== 1 || !points.has(slot)) {
      throw invalid("an undo of a prefix takes one cursor, of its slot");
    }
    return { points, prefix, by, keys: null };
  }
  if (by !== null) {
    throw invalid("by goes with prefix; with keys, every key named is undone");
  }
  if (
    !Array.isArray(rawKeys) ||
    rawKeys.length === 0 ||
    rawKeys.length > MAX_TXN_WRITES ||
    !rawKeys.every((key): key is string => typeof key === "string")
  ) {
    throw invalid(`keys must be 1 to ${MAX_TXN_WRITES} keys`);
  }
  rawKeys.forEach(validateKey);
  if (new Set(rawKeys).size !== rawKeys.length) {
    throw invalid("keys names a key twice");
  }
  requireKeys(ctx, rawKeys);
  const slots = new Set(rawKeys.map(slotOf));
  if (
    [...slots].some((slot) => !points.has(slot)) ||
    points.size !== slots.size
  ) {
    throw invalid("cursors must name exactly the slots of the keys, one each");
  }
  return { points, prefix: null, by: null, keys: rawKeys };
}

/**
 * The keys a prefix's feed shows changed after the point (by `by` when
 * given), in key order.
 * @throws DomainError `cursor_expired` past the history kept;
 *   `invalid_request`, with the keys, when more than an undo may take.
 */
async function changedKeys(
  ctx: RequestContext,
  prefix: string,
  from: number,
  by: string | null,
): Promise<string[]> {
  const keys = new Set<string>();
  let cursor = from;
  for (let page = 0; ; page++) {
    if (page === MAX_FEED_PAGES) {
      throw invalid(
        "too much has changed under the prefix since the cursor to plan an undo; undo by keys",
      );
    }
    // semguard: -typescript/no-await-in-loop -- the feed's pages follow one another: each starts at the cursor the last returned
    const changes = await callSharedOwner(ctx.env, [prefix], (shard) =>
      shard.kvChanges({
        prefix,
        from: cursor,
        limit: MAX_CHANGES_LIMIT,
        waitMs: 0,
        by,
      }),
    );
    if (changes === NOT_COLOCATED) {
      throw new Error("a prefix lives in one slot");
    }
    for (const change of changes.changes) {
      // Filtered here too: a shard from before the filter sends all.
      if (by === null || change.by === by) {
        keys.add(change.key);
      }
    }
    cursor = changes.cursor;
    if (!changes.more) {
      break;
    }
  }
  const sorted = [...keys].sort(compareKeys);
  if (sorted.length > MAX_TXN_WRITES) {
    throw invalid(
      `${sorted.length} keys changed under the prefix since the cursor; an undo takes at most ${MAX_TXN_WRITES}: undo them by keys, a page at a time`,
      { changedKeys: sorted.slice(0, MAX_LISTED_KEYS) },
    );
  }
  return sorted;
}

/**
 * Reads the keys of one slot at the point and now, and plans each.
 * @throws DomainError `cursor_expired` when the point's versions are gone.
 */
async function planSlot(
  ctx: RequestContext,
  keys: readonly string[],
  point: number,
): Promise<PlannedKey[]> {
  const [first] = keys;
  if (first === undefined) {
    return [];
  }
  let then;
  try {
    then = await callOwner(
      ctx.env,
      [first],
      (shard) => shard.readKeys(keys, point),
      { together: keys },
    );
  } catch (error) {
    if (error instanceof DomainError && error.code === "snapshot_expired") {
      throw new DomainError(
        "cursor_expired",
        "the history back to that cursor is gone (versions are kept five minutes): this request undid nothing (an earlier attempt with the same Idempotency-Key that committed would have been answered from its record, which is kept a day)",
      );
    }
    throw error;
  }
  const now = await callOwner(
    ctx.env,
    [first],
    (shard) => shard.readKeys(keys, null),
    { together: keys },
  );
  return keys.map((key, index) => {
    const before = then.items[index];
    const current = now.items[index];
    if (before === undefined || current === undefined) {
      throw new Error("a shard answered a read of keys with fewer items");
    }
    const action: Action =
      before.version === current.version
        ? "unchanged"
        : before.version === null
          ? "deleted"
          : "restored";
    return { key, then: before, now: current.version, action };
  });
}

/**
 * An undo of a prefix under which some keys need change sets
 * (`policy.requireChangesets`) is refused whole: its keys are known only
 * from the feed, and a reserved key among them must not be written.
 * @throws DomainError `changeset_required`.
 */
function requireReviewFree(ctx: RequestContext, prefix: string): void {
  const reserved = ctx.policy.requireChangesets?.prefixes ?? [];
  if (reserved.some((r) => r.startsWith(prefix))) {
    throw new DomainError(
      "changeset_required",
      "keys under this prefix need an operator's review: stage the undo's writes as a change set (POST /changesets)",
    );
  }
}

/** A fingerprint of the request (not the plan, which a retry redoes). */
function fingerprintOf(undo: UndoRequest): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      "kv-undo",
      [...undo.points].sort(([a], [b]) => a - b),
      undo.prefix,
      undo.by,
      undo.keys,
    ]),
  );
}

/** The refusal of an undo of large values whose objects are gone. */
function unrestorable(keys: readonly string[]): DomainError {
  return invalid(
    "a large value to restore is no longer stored; leave its key out of the undo",
    { unrestorableKeys: keys },
  );
}

/** Deletes copies no version refers to, after the answer. */
function discardUploads(ctx: RequestContext, uploads: Iterable<string>): void {
  for (const upload of uploads) {
    ctx.waitUntil(discardBlob(ctx.env.BACKUPS, upload));
  }
}

/**
 * The writes of the plan. A large value is restored as a copy of its R2
 * object (references are one write's own, large-values.ts), uploaded
 * here; a dry run only checks that the object is there.
 * @throws DomainError `invalid_request` naming the keys whose large value
 *   is gone, or when large values would need a commit across slots (only
 *   a commit of one slot carries them).
 */
async function writesOf(
  ctx: RequestContext,
  plan: readonly PlannedKey[],
  dryRun: boolean,
  slots: number,
): Promise<{ writes: KvWrite[]; uploads: string[] }> {
  const restored = plan.filter((item) => item.action !== "unchanged");
  const large = restored.flatMap((item) => {
    const blob = item.then.blob ?? null;
    return item.action === "restored" && blob !== null ? [{ item, blob }] : [];
  });
  if (large.length > 0 && slots > 1) {
    throw invalid(
      "large values are undone only by an undo of keys of one slot; undo them separately",
      { largeKeys: large.map(({ item }) => item.key) },
    );
  }
  // Looked for before anything is copied, all at once (no bytes are read).
  const heads = await Promise.all(
    large.map(async ({ item, blob }) => ({
      item,
      blob,
      size: (await ctx.env.BACKUPS.head(blobObjectKey(blob)))?.size ?? null,
    })),
  );
  const gone = heads.filter(({ blob, size }) => size !== blobSize(blob));
  if (gone.length > 0) {
    throw unrestorable(gone.map(({ item }) => item.key));
  }
  const copies = new Map<string, string>();
  if (!dryRun && large.length > 0) {
    const bucket = await ownedBucket(ctx.env.BACKUPS, ctx.env.DEPLOYMENT);
    try {
      for (const { item, blob } of large) {
        // semguard: -typescript/no-await-in-loop -- one object at a time, streamed: up to 16 values of 25 MiB would not fit in memory
        const copy = await copyBlob(bucket, blob);
        if (copy === null) {
          throw unrestorable([item.key]);
        }
        copies.set(item.key, copy);
      }
    } catch (error) {
      // No commit was sent: nothing refers to the copies already made.
      discardUploads(ctx, copies.values());
      throw error;
    }
  }
  const writes = restored.map((item): KvWrite => {
    if (item.action === "deleted") {
      return { key: item.key, value: null };
    }
    const blob = item.then.blob ?? null;
    return {
      key: item.key,
      value: blob === null ? item.then.value : "",
      expiresAt: item.then.expiresAt ?? null,
      // A dry run names the version's own object: nothing is kept.
      ...(blob === null ? {} : { blob: copies.get(item.key) ?? blob }),
    };
  });
  return { writes, uploads: [...copies.values()] };
}

/** The keys that changed since the plan read them, for a conflict. */
async function changedSince(
  ctx: RequestContext,
  plan: readonly PlannedKey[],
): Promise<{ key: string; planned: number | null; now: number | null }[]> {
  const planned = new Map(plan.map((item) => [item.key, item.now]));
  const reads = await callEachSlotPart(
    ctx.env,
    plan.map((item) => item.key),
    (shard, keys) => shard.readKeys(keys, null),
  );
  return reads
    .flatMap(({ keys, value }) =>
      keys.map((key, index) => ({
        key,
        planned: planned.get(key) ?? null,
        now: value.items[index]?.version ?? null,
      })),
    )
    .filter((item) => item.planned !== item.now);
}

/** One key of the plan, as the answer lists it and the note keeps it. */
interface SummaryKey {
  readonly key: string;
  readonly action: Action;
  readonly restoredVersion: number | null;
  readonly fromVersion: number | null;
}

/** The plan's summary kept with the commit (KvCommit.note). */
interface UndoNote {
  readonly undo: 1;
  readonly keys: readonly SummaryKey[];
}

function noteOf(keys: readonly SummaryKey[]): string {
  return JSON.stringify({ undo: 1, keys } satisfies UndoNote);
}

/** A note as kept; null for one this code does not read. */
function readNote(note: string | null): readonly SummaryKey[] | null {
  if (note === null) {
    return null;
  }
  const parsed = JSON.parse(note) as Partial<UndoNote>;
  return parsed.undo === 1 && Array.isArray(parsed.keys) ? parsed.keys : null;
}

/** What the first attempt's commit did, from its record and note. */
interface Recorded {
  readonly keys: readonly SummaryKey[];
  /** Per slot, the commit's sequence: its undone keys' new version. */
  readonly sequences: ReadonlyMap<number, number>;
}

/**
 * The first attempt's commit under this Idempotency-Key, with the plan
 * it kept, or null: none yet, one forgotten (its record is kept a day),
 * or one without a note (an older release's, or a slot moved or
 * restored since, which does not carry notes). One slot: its shard's
 * record; several: the coordinator's (run under the key, as
 * runCommit's). An object from before notes cannot answer: null.
 */
async function recordedUndo(
  ctx: RequestContext,
  undo: UndoRequest,
  idempotencyKey: string,
  fingerprint: string,
): Promise<Recorded | null> {
  try {
    if (undo.points.size === 1) {
      const routing = undo.prefix ?? undo.keys?.[0];
      if (routing === undefined) {
        return null;
      }
      const found = await callOwner(ctx.env, [routing], (shard) =>
        shard.commitNote(routing, idempotencyKey, fingerprint),
      );
      const keys = found === null ? null : readNote(found.note);
      return found === null || keys === null
        ? null
        : {
            keys,
            sequences: new Map(
              [...undo.points.keys()].map((slot) => [slot, found.seq]),
            ),
          };
    }
    const found = await withRetry(
      async () =>
        await coordinatorFor(ctx.env, idempotencyKey).kvCommittedNote(
          idempotencyKey,
          fingerprint,
        ),
    );
    const keys = found === null ? null : readNote(found.note);
    return found === null || keys === null
      ? null
      : {
          keys,
          sequences: new Map(
            Object.entries(found.sequences).map(([slot, seq]) => [
              Number(slot),
              seq,
            ]),
          ),
        };
  } catch (error) {
    if (isMissingMethod(error)) {
      return null;
    }
    throw error;
  }
}

/** The answer to a replay, from what the first attempt recorded. */
async function replayAnswer(
  ctx: RequestContext,
  recorded: Recorded,
  dryRun: boolean,
): Promise<Response> {
  const map = await routingMap(ctx.env);
  const snapshots: Record<string, number> = {};
  for (const item of recorded.keys) {
    const seq = recorded.sequences.get(slotOf(item.key));
    if (seq !== undefined) {
      snapshots[slotPartOf(map, item.key)] = seq;
    }
  }
  const answer = {
    outcome: dryRun ? "would_replay" : "undone",
    keys: recorded.keys.map((item) => ({
      ...item,
      version:
        item.action === "unchanged"
          ? item.fromVersion
          : (recorded.sequences.get(slotOf(item.key)) ?? null),
    })),
    snapshots,
  };
  return dryRun
    ? dryRunAnswer(answer)
    : jsonResponse(200, answer, { [REPLAYED_HEADER]: "true" });
}

async function postUndo(ctx: RequestContext): Promise<Response> {
  const dryRun = isDryRun(ctx.request);
  const idempotencyKey = await requiredIdempotencyKey(ctx);
  const body = await readJsonObject(ctx.request, MAX_UNDO_BODY_BYTES);
  // Scope is checked in here (before a malformed request's other
  // refusals), and again below where the rules see it: before any shard
  // call (THREAT-MODEL.md, I5).
  const undo = parseUndo(ctx, body);
  if (undo.prefix !== null) {
    requirePrefix(ctx, undo.prefix);
    // A prefix that a reserved prefix starts with, or that starts with
    // one, may hold reserved keys: refused before the feed is read.
    requireDirectWrites(ctx, [undo.prefix]);
    requireReviewFree(ctx, undo.prefix);
  } else {
    requireKeys(ctx, undo.keys ?? []);
    requireDirectWrites(ctx, undo.keys ?? []);
  }
  const fingerprint = await fingerprintOf(undo);
  // A retry: answered from what the first attempt committed, not planned
  // again from the data as it is now (where its own writes would read as
  // nothing to undo, and the history may be gone). Every undo pays this
  // one lookup RPC (a shard's commitNote, or the coordinator's
  // kvCommittedNote across slots) before it plans; no cost budget in
  // test/routes/cost-budgets.test.ts covers /kv-undo.
  const recorded = await recordedUndo(ctx, undo, idempotencyKey, fingerprint);
  if (recorded !== null) {
    return replayAnswer(ctx, recorded, dryRun);
  }
  let keys: readonly string[];
  if (undo.prefix !== null) {
    const from = [...undo.points.values()][0] ?? 0;
    keys = await changedKeys(ctx, undo.prefix, from, undo.by);
    // Under the prefix, and so in scope; checked again all the same.
    requireKeys(ctx, keys);
    requireDirectWrites(ctx, keys);
  } else {
    keys = undo.keys ?? [];
  }
  // One cursor per slot is one point of one history: keys of a slot on
  // both sides of a tenant placement's prefix have two (and one commit
  // could not undo them together).
  await requireWholeParts(ctx.env, keys);
  const bySlot = new Map<number, string[]>();
  for (const key of keys) {
    const slot = slotOf(key);
    bySlot.set(slot, [...(bySlot.get(slot) ?? []), key]);
  }
  const plan = (
    await Promise.all(
      [...bySlot].map(([slot, slotKeys]) =>
        planSlot(ctx, slotKeys, undo.points.get(slot) ?? 0),
      ),
    )
  ).flat();
  const { writes, uploads } = await writesOf(ctx, plan, dryRun, bySlot.size);
  const summary: SummaryKey[] = plan.map((item) => ({
    key: item.key,
    action: item.action,
    restoredVersion: item.then.version,
    fromVersion: item.now,
  }));
  if (writes.length === 0) {
    const body = { outcome: "nothing_to_undo", keys: summary };
    return dryRun ? dryRunAnswer(body) : jsonResponse(200, body);
  }
  // Every key of the plan is read at the version the plan saw, the
  // unchanged ones too, so that the commit spans the same slots on a
  // retry, and nothing anyone wrote since is overwritten.
  const reads: KvRead[] = plan.map((item) => ({
    key: item.key,
    version: item.now,
  }));
  // A send whose answer was lost may have committed, and its versions
  // then refer to these copies: whatever the next send answers (a replay
  // of it, or a refusal), they stay, and if nothing refers to them the
  // orphan sweep collects them (as in routes/kv.ts).
  const sends: CommitSends = { outcomeUnknown: false };
  let result;
  try {
    result = await runCommit(
      ctx,
      {
        reads,
        writes,
        idempotencyKey,
        fingerprint,
        note: noteOf(summary),
      },
      dryRun,
      undefined,
      sends,
    );
  } catch (error) {
    if (
      !sends.outcomeUnknown &&
      error instanceof DomainError &&
      error.code !== "unavailable"
    ) {
      // Refused: no version kept these copies.
      discardUploads(ctx, uploads);
    }
    if (error instanceof DomainError && error.code === "transaction_conflict") {
      throw new DomainError(
        "transaction_conflict",
        "keys changed since the undo read them, so nothing was undone; nothing written since is overwritten",
        { changed: await changedSince(ctx, plan) },
      );
    }
    throw error;
  }
  if (result.replayed && !sends.outcomeUnknown) {
    // An earlier request's commit, with its own copies: these are unused.
    discardUploads(ctx, uploads);
  }
  const answer = {
    outcome: dryRun && result.replayed ? "would_replay" : "undone",
    keys: summary.map((item) => ({
      ...item,
      version:
        item.action === "unchanged"
          ? item.fromVersion
          : (result.versions[item.key] ?? null),
    })),
    snapshots: result.snapshots,
  };
  if (dryRun) {
    return dryRunAnswer(answer);
  }
  return jsonResponse(
    200,
    answer,
    result.replayed ? { [REPLAYED_HEADER]: "true" } : {},
  );
}

/** Handles /kv-undo. */
export function handleKvUndo(
  ctx: RequestContext,
): Promise<Response> | Response {
  return dispatch(ctx, { POST: postUndo });
}
