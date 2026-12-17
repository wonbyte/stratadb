/**
 * Shared test helpers.
 *
 * Storage is isolated per test FILE, not per test, so tests in one file
 * share Durable Object state. Every test therefore uses its own shard name,
 * key or account id (see `unique`).
 */

import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, vi } from "vitest";
import { unwrap, type Result } from "../../src/core/errors";
import { SLOT_COUNT, slotOf } from "../../src/slots/partition";
import type { PutOutcome } from "../../src/shard/data-rpcs";
import type { Shard } from "../../src/shard/shard";
import {
  FIRST_DELTA_CURSOR,
  FIRST_SLOT_CURSOR,
  type SlotCursor,
  type SlotPage,
} from "../../src/shard/slot-data";
import { UNFENCED } from "../../src/shard/slot-moves";
import {
  INITIAL_SHARD_COUNT,
  initialShardMap,
  ownerOfSlot,
} from "../../src/cluster/shard-map";

const ORIGIN = "https://stratadb.test";

let counter = 0;

/** Returns an id that no other test in this file has used. */
export function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}`;
}

/** Every slot number, for giving a test shard the whole key space. */
export const ALL_SLOTS: readonly number[] = Array.from(
  { length: SLOT_COUNT },
  (_, slot) => slot,
);

/**
 * Returns a stub for a shard that only the calling test uses and that owns
 * no slots yet, so it rejects every data request.
 */
export function unassignedShard(): DurableObjectStub<Shard> {
  return env.SHARD.getByName(unique("test-shard"));
}

/**
 * Returns a stub for a shard that only the calling test uses and that owns
 * every slot, so shard-level tests can use any key or account id.
 */
export async function freshShard(): Promise<DurableObjectStub<Shard>> {
  const shard = unassignedShard();
  await shard.assignSlots(ALL_SLOTS, 1);
  return shard;
}

/** The map a brand-new cluster starts with. */
export const INITIAL_MAP = initialShardMap(INITIAL_SHARD_COUNT);

/** Returns the shard that owns `id` in the initial map. */
export function initialOwner(id: string): string {
  return ownerOfSlot(INITIAL_MAP, slotOf(id));
}

/**
 * Returns an unused id that the initial map places on `shardName`. Lets
 * Worker-level tests pick accounts that share a shard.
 */
export function uniqueOnShard(prefix: string, shardName: string): string {
  for (;;) {
    const id = unique(prefix);
    if (initialOwner(id) === shardName) {
      return id;
    }
  }
}

/** Sends a request through the Worker's fetch handler, with no credentials. */
export function callAnonymous(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, init));
}

/**
 * Sends an authenticated request through the Worker's fetch handler, with
 * the token the route needs: the ADMIN_TOKEN secret for operator routes
 * below /admin, the API_TOKEN secret for everything else (both bound by
 * vitest.config.ts).
 */
export function call(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  const token = path.startsWith("/admin/") ? env.ADMIN_TOKEN : env.API_TOKEN;
  headers.set("authorization", `Bearer ${token}`);
  return callAnonymous(path, { ...init, headers });
}

/** Sends a JSON request through the Worker. */
export function callJson(
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return call(path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** The standard error body. */
export interface ErrorBody {
  error: string;
  reason: string;
  requestId: string;
  /** Whether the same request, sent again, can succeed (ERROR_GUIDANCE). */
  retryable: boolean;
  /** What to do next, the same for every error of the code. */
  hint: string;
}

/**
 * A small deterministic random number generator (mulberry32), so the
 * randomized concurrency tests are reproducible from their seed.
 */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Shorthands for the unconditional single-key operations of a shard, which
 * most tests use. They return what the operation boils down to, so tests
 * that are not about versions do not have to mention them.
 */

/**
 * Returns a fresh idempotency key of the kind the Worker generates for a
 * write that came without one.
 */
export function autoKey(): string {
  return unique("auto:test");
}

/** Reads the current value of a key; null when it does not exist. */
export async function get(
  shard: DurableObjectStub<Shard>,
  key: string,
): Promise<Result<string | null>> {
  const result = await shard.getValue(key, null);
  return result.ok ? { ok: true, value: result.value.value } : result;
}

/** Writes a key unconditionally; reports whether it was created or updated. */
export async function put(
  shard: DurableObjectStub<Shard>,
  key: string,
  value: string,
): Promise<Result<PutOutcome>> {
  const result = await shard.putValue(key, value, { kind: "any" }, autoKey());
  return result.ok ? { ok: true, value: result.value.outcome } : result;
}

/** Deletes a key unconditionally; reports whether it existed. */
export async function del(
  shard: DurableObjectStub<Shard>,
  key: string,
): Promise<Result<boolean>> {
  const result = await shard.deleteValue(key, { kind: "any" }, autoKey());
  return result.ok ? { ok: true, value: result.value.existed } : result;
}

/** Returns `count` distinct keys that all hash to `slot`. */
export function keysInSlot(
  slot: number,
  count: number,
  prefix = "key",
): string[] {
  const keys: string[] = [];
  for (let index = 0; keys.length < count; index++) {
    const key = `${prefix}-${index}`;
    if (slotOf(key) === slot) {
      keys.push(key);
    }
  }
  return keys;
}

/** Copies every page of `slot` from `source` to `target`; returns the pages. */
export async function copySlot(
  source: DurableObjectStub<Shard>,
  target: DurableObjectStub<Shard>,
  slot: number,
  moveId = TEST_MOVE,
  first: SlotCursor = FIRST_SLOT_CURSOR,
  fence = UNFENCED,
): Promise<SlotPage[]> {
  const delta = first.phase === "delta";
  const pages: SlotPage[] = [];
  let cursor: SlotCursor | null = first;
  while (cursor !== null) {
    const page: SlotPage = unwrap(
      await (delta
        ? source.exportSlotDelta(slot, cursor, moveId, fence)
        : source.exportSlotPage(slot, cursor, moveId, fence)),
    );
    unwrap(await target.importSlotPage(slot, page, moveId, fence));
    pages.push(page);
    cursor = page.next;
  }
  return pages;
}

/** The move id tests use when they drive slot calls by hand. */
export const TEST_MOVE = "test-move";

/**
 * Runs the whole move protocol for one slot, as the Directory would: the
 * live copy, the freeze, the copy of what changed, activation and release.
 * `whileLive` runs between the live copy and the freeze. Each step carries
 * a fence above the last step's, and the moves of a test above the moves
 * before them as long as their versions grow, as the Directory's would.
 */
export async function moveSlot(
  source: DurableObjectStub<Shard>,
  target: DurableObjectStub<Shard>,
  slot: number,
  version: number,
  whileLive?: () => Promise<void>,
): Promise<SlotPage[]> {
  const moveId = `move-${slot}-${version}`;
  const fence = (step: number): number => version * 10 + step;
  unwrap(await target.beginSlotImport(slot, moveId, fence(1)));
  unwrap(await source.beginSlotTracking(slot, moveId, fence(1)));
  const pages = await copySlot(
    source,
    target,
    slot,
    moveId,
    FIRST_SLOT_CURSOR,
    fence(2),
  );
  await whileLive?.();
  unwrap(await source.beginSlotExport(slot, moveId, fence(3)));
  pages.push(
    ...(await copySlot(
      source,
      target,
      slot,
      moveId,
      FIRST_DELTA_CURSOR,
      fence(4),
    )),
  );
  unwrap(await target.activateSlot(slot, version, moveId, fence(5)));
  unwrap(await source.releaseSlot(slot, version, moveId, fence(6)));
  return pages;
}

/**
 * `value`, which the test knows is there (an array item, a header): fails
 * the test, naming `what`, when it is null or undefined.
 */
export function present<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) {
    throw new Error(`expected ${what}`);
  }
  return value;
}

/**
 * The order `.sort()` without a comparator gives: by UTF-16 code units of
 * each item as a string. For names and test data, not keys (`compareKeys`).
 */
export function byCodeUnits(a: unknown, b: unknown): number {
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * A copy of `base` (the test env) with some bindings replaced by test
 * doubles, as `{ ...base, ...overrides }` makes it. A double implements
 * only what the code under test calls, so it is not type-checked against
 * the binding it stands in for.
 */
export function envWith(
  overrides: { readonly [K in keyof Cloudflare.Env]?: unknown },
  base: Cloudflare.Env = env,
): Cloudflare.Env {
  return Object.assign({}, base, overrides);
}

/**
 * Resolves once a read is waiting on `shard` for its next write (a
 * long-polling kvChanges), so a test can write after the wait began.
 */
export async function waitingForWrite(
  shard: DurableObjectStub<Shard>,
): Promise<void> {
  await vi.waitFor(
    () =>
      runInDurableObject(shard, (instance: Shard) => {
        expect(instance["writeWaiters"].size).toBeGreaterThan(0);
      }),
    { timeout: 10_000, interval: 5 },
  );
}

/**
 * Resolves once `Date.now()` is past `time`. workerd moves its clock only
 * across I/O, so each turn reads a KV key that is not there.
 */
export async function clockPast(time: number): Promise<void> {
  const probe = unique("clock-probe");
  while (Date.now() <= time) {
    await env.CONFIG.get(probe);
  }
}
