/**
 * Shared test helpers.
 *
 * Storage is isolated per test FILE, not per test, so tests in one file
 * share Durable Object state. Every test therefore uses its own shard name,
 * key or account id (see `unique`).
 */

import { env, exports } from "cloudflare:workers";
import { SLOT_COUNT, slotOf } from "../src/partition";
import type { Shard } from "../src/shard";
import {
  INITIAL_SHARD_COUNT,
  initialShardMap,
  ownerOfSlot,
} from "../src/shard-map";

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
 * Sends an authenticated request through the Worker's fetch handler, using
 * the token that vitest.config.ts binds as the API_TOKEN secret.
 */
export function call(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${env.API_TOKEN}`);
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
