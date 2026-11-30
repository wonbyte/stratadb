/**
 * How the Worker reaches a shard: which shard a request belongs to, and the
 * retry-wrapped RPC call.
 */

import type { Result } from "./errors";
import { unwrap } from "./errors";
import { withRetry } from "./retry";
import type { Shard } from "./shard";

/**
 * The only shard that exists so far. Routing by key hash across many shards
 * replaces this constant in the sharding step.
 */
export const SINGLE_SHARD_NAME = "shard-0";

/**
 * Calls an IDEMPOTENT shard method with the shared retry policy and unwraps
 * its `Result`.
 *
 * `call` receives a brand-new stub on every attempt: after an exception a
 * stub may be permanently broken, so stubs are never reused across attempts.
 *
 * @throws DomainError for domain failures reported by the shard.
 * @throws OverloadedError, RetriesExhaustedError for infrastructure faults.
 */
export async function callShard<T>(
  env: Cloudflare.Env,
  shardName: string,
  call: (shard: DurableObjectStub<Shard>) => Promise<Result<T>>,
): Promise<T> {
  const result = await withRetry(() => call(env.SHARD.getByName(shardName)));
  return unwrap(result);
}
