/**
 * Fault injection for tests: an environment whose Durable Object stubs
 * misbehave the way a network does.
 *
 * Every call the Worker makes to a shard or a coordinator goes through a
 * stub obtained from `env`. Wrapping those stubs lets a test inject, with
 * chosen probabilities:
 *
 *   dropped request   the call never reaches the object; the caller gets a
 *                     transient error
 *   dropped response  the object DOES the work, then the caller gets a
 *                     transient error: the outcome is unknown to the caller
 *   duplicate         the call is delivered twice
 *   overloaded        the caller is told the object is overloaded
 *
 * The injected errors carry the same `retryable` / `overloaded` flags the
 * real runtime uses, so they exercise the real retry policy.
 *
 * Only calls made by the Worker are affected. Calls between Durable
 * Objects (coordinator to shard, Directory to shard) use the objects' own
 * environment; coordinator.test.ts and directory.test.ts interrupt those
 * at every step instead.
 */

import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../../src/index";

/** Probability of each fault per call, each between 0 and 1. */
export interface ChaosRates {
  readonly dropRequest: number;
  readonly dropResponse: number;
  readonly duplicate: number;
  readonly overloaded: number;
}

/** What the chaos environment actually did, so tests can assert it bit. */
export interface ChaosStats {
  calls: number;
  droppedRequests: number;
  droppedResponses: number;
  duplicates: number;
  overloaded: number;
  /** Calls that went through and returned a result to the caller. */
  delivered: number;
}

/** A fresh, zeroed set of counters. */
export function newChaosStats(): ChaosStats {
  return {
    calls: 0,
    droppedRequests: 0,
    droppedResponses: 0,
    duplicates: 0,
    overloaded: 0,
    delivered: 0,
  };
}

type RpcMethod = (...args: unknown[]) => Promise<unknown>;

function transientError(message: string): Error {
  return Object.assign(new Error(message), { retryable: true });
}

function overloadedError(): Error {
  return Object.assign(new Error("injected: object overloaded"), {
    overloaded: true,
  });
}

/** Wraps one stub so that each method call may be hit by a fault. */
function chaoticStub<T extends object>(
  stub: T,
  rates: ChaosRates,
  random: () => number,
  stats: ChaosStats,
): T {
  return new Proxy(stub, {
    get(target, method) {
      if (typeof method !== "string") {
        return Reflect.get(target, method) as unknown;
      }
      // Call the method ON the stub. Going through Function.prototype
      // (`.apply`, `.call`) does not work: on an RPC stub every property is
      // a remote method, so `.apply` would be sent to the object as a call
      // to a method named "apply".
      const invoke: RpcMethod = (...args) =>
        (target as Record<string, RpcMethod>)[method]?.(...args) ??
        Promise.reject(new TypeError(`no method ${method}`));
      return async (...args: unknown[]): Promise<unknown> => {
        stats.calls += 1;
        const roll = random();
        let threshold = rates.overloaded;
        if (roll < threshold) {
          stats.overloaded += 1;
          throw overloadedError();
        }
        threshold += rates.dropRequest;
        if (roll < threshold) {
          stats.droppedRequests += 1;
          throw transientError("injected: request dropped");
        }
        threshold += rates.dropResponse;
        if (roll < threshold) {
          stats.droppedResponses += 1;
          await invoke(...args);
          throw transientError("injected: response dropped");
        }
        threshold += rates.duplicate;
        if (roll < threshold) {
          stats.duplicates += 1;
          await invoke(...args);
        }
        const result = await invoke(...args);
        stats.delivered += 1;
        return result;
      };
    },
  });
}

/** Wraps a namespace so that every stub it hands out is chaotic (also for
 * an object's own calls: test/coordinator/sagas.test.ts). */
export function chaoticNamespace<N extends DurableObjectNamespace>(
  namespace: N,
  rates: ChaosRates,
  random: () => number,
  stats: ChaosStats,
): N {
  return new Proxy(namespace, {
    get(target, property) {
      if (property !== "getByName") {
        return Reflect.get(target, property) as unknown;
      }
      return (name: string) =>
        chaoticStub(target.getByName(name), rates, random, stats);
    },
  });
}

/**
 * Builds a function that sends authenticated requests through the Worker's
 * fetch handler, with faults injected into its shard and coordinator calls.
 */
export function chaoticWorker(
  rates: ChaosRates,
  random: () => number,
  stats: ChaosStats,
): (path: string, init?: RequestInit) => Promise<Response> {
  const chaosEnv: Cloudflare.Env = {
    ...env,
    SHARD: chaoticNamespace(env.SHARD, rates, random, stats),
    COORDINATOR: chaoticNamespace(env.COORDINATOR, rates, random, stats),
  };
  return (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${env.API_TOKEN}`);
    // The handler only uses standard Request features, not the Cloudflare
    // properties its parameter type also describes for incoming requests.
    const request = new Request(`https://stratadb.test${path}`, {
      ...init,
      headers,
    }) as Parameters<typeof worker.fetch>[0];
    return worker.fetch(request, chaosEnv, createExecutionContext());
  };
}

/** Most times {@link withClientRetries} sends one request. */
export const MAX_CLIENT_ATTEMPTS = 12;

/**
 * Sends a request the way a careful client does: the SAME request (same
 * idempotency key) again on every 5xx, until there is a definite answer.
 * Returns null when no definite answer came within the attempt budget; the
 * outcome is then unknown to the client.
 */
export async function withClientRetries(
  send: () => Promise<Response>,
): Promise<Response | null> {
  for (let attempt = 0; attempt < MAX_CLIENT_ATTEMPTS; attempt++) {
    const response = await send();
    if (response.status < 500) {
      return response;
    }
    await response.body?.cancel();
  }
  return null;
}

/**
 * A namespace whose stubs' first call of `method` does its work, then
 * loses its answer (a retryable error), as a reset object would: the
 * caller's own retry then finds the work done. `calls` counts every call
 * of `method`.
 */
export function losingFirstAnswer<N extends DurableObjectNamespace>(
  namespace: N,
  method: string,
): { readonly namespace: N; readonly calls: () => number } {
  let calls = 0;
  const lossy = new Proxy(namespace, {
    get(target, property) {
      if (property !== "getByName") {
        return Reflect.get(target, property) as unknown;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, name) {
            if (name !== method) {
              return Reflect.get(stub, name) as unknown;
            }
            return async (...args: unknown[]): Promise<unknown> => {
              calls += 1;
              const result = await (
                stub as unknown as Record<string, RpcMethod>
              )[method]?.(...args);
              if (calls === 1) {
                throw transientError("injected: answer lost");
              }
              return result;
            };
          },
        });
    },
  });
  return { namespace: lossy, calls: () => calls };
}
