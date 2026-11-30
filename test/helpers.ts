/**
 * Shared test helpers.
 *
 * Storage is isolated per test FILE, not per test, so tests in one file
 * share Durable Object state. Every test therefore uses its own shard name,
 * key or account id (see `unique`).
 */

import { env, exports } from "cloudflare:workers";
import type { Shard } from "../src/shard";

const ORIGIN = "https://stratadb.test";

let counter = 0;

/** Returns an id that no other test in this file has used. */
export function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}`;
}

/** Returns a stub for a shard that only the calling test uses. */
export function freshShard(): DurableObjectStub<Shard> {
  return env.SHARD.getByName(unique("test-shard"));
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
