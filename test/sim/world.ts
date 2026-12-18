/**
 * The simulated world one seed runs in: a virtual clock, seeded entropy,
 * and an environment whose Durable Object calls, KV reads, rate limits
 * and cache misbehave on the seed's say-so.
 *
 * Everything the Worker and the Durable Objects ask of the outside world
 * that could differ from run to run is replaced while a seed runs, in this
 * isolate (the tests', the Worker's and the Durable Objects' code share
 * it):
 *
 *   Date.now          the virtual clock: it moves only when the simulator
 *                     moves it, or when code sleeps (below)
 *   setTimeout        a sleep of up to WARP_MAX_MS takes no real time: the
 *                     clock jumps ahead by it and the callback runs on the
 *                     next turn. Longer timers (time limits racing a call)
 *                     keep their real delay, so they do not fire early.
 *   crypto            randomUUID and getRandomValues draw from the seed, so
 *                     ids and tokens are the same on every run
 *   Math.random       too (the retry policy's jitter)
 *   caches.default    an in-memory cache that may drop what it is given,
 *                     as the Cache API may
 *
 * The clock starts years ahead of the real one, so no alarm the code sets
 * fires by itself: the simulator runs alarms when it chooses
 * (`runAlarms`), which is how alarm delays are simulated.
 *
 * Faults are drawn per object name from a stream of their own, so the
 * faults one object sees do not depend on how calls to other objects
 * interleave.
 */

import {
  createExecutionContext,
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import worker from "../../src/index";
import { clearConfigCache } from "../../src/core/config";
import { clearMapCache, clearSharedRead } from "../../src/cluster/router";
import { clearResidencyCache } from "../../src/cluster/residency";
import { DIRECTORY_NAME, shardNames } from "../../src/cluster/shard-map";
import { COORDINATOR_POOL_SIZE } from "../../src/coordinator/coordinator";
import { clearClientCache } from "../../src/worker/clients";
import { clearChildCache } from "../../src/worker/delegation";
import { clearSuspensionCache } from "../../src/worker/gate";
import { clearSchemaCache } from "../../src/worker/schemas";
import { clearThrottled } from "../../src/worker/rate-limit";
import { clearGrantCache } from "../../src/worker/oauth";
import { resetCluster } from "../support/cluster";
import { seededRandom } from "../support/helpers";

/** Where the virtual clock starts: 2035-01-01, ahead of any real alarm. */
export const SIM_EPOCH = Date.UTC(2035, 0, 1);

/** Sleeps up to this long take no real time (see the module comment). */
const WARP_MAX_MS = 2_000;

/** Probabilities of each fault, between 0 and 1. */
export interface FaultRates {
  /** A Durable Object call never reaches the object. */
  readonly rpcDropRequest: number;
  /** The object does the work, then the caller gets an error. */
  readonly rpcDropResponse: number;
  /** The caller is told the object is overloaded. */
  readonly rpcOverloaded: number;
  /** The object is aborted (state.abort) while the call runs. */
  readonly rpcAbortMidCall: number;
  /** The request never reaches the Worker: a lost connection. */
  readonly httpDropRequest: number;
  /** The Worker answers, but the answer is lost on its way back. */
  readonly httpDropResponse: number;
  /** A KV read answers the value it had before the last change. */
  readonly kvStale: number;
  /** The rate limiter refuses a request. */
  readonly rateLimited: number;
  /** The cache stores nothing when asked to. */
  readonly cacheDrop: number;
  /** An object's alarm is not run when the simulator runs alarms. */
  readonly alarmDelay: number;
}

export const NO_FAULTS: FaultRates = {
  rpcDropRequest: 0,
  rpcDropResponse: 0,
  rpcOverloaded: 0,
  rpcAbortMidCall: 0,
  httpDropRequest: 0,
  httpDropResponse: 0,
  kvStale: 0,
  rateLimited: 0,
  cacheDrop: 0,
  alarmDelay: 0,
};

export const DEFAULT_FAULTS: FaultRates = {
  rpcDropRequest: 0.02,
  rpcDropResponse: 0.02,
  rpcOverloaded: 0.005,
  rpcAbortMidCall: 0.005,
  httpDropRequest: 0.01,
  httpDropResponse: 0.02,
  kvStale: 0.1,
  rateLimited: 0.005,
  cacheDrop: 0.2,
  alarmDelay: 0.3,
};

/** What the faults did, so a run can say they bit. */
export interface FaultStats {
  rpcCalls: number;
  rpcDroppedRequests: number;
  rpcDroppedResponses: number;
  rpcOverloaded: number;
  rpcAborts: number;
  httpRequests: number;
  httpDroppedRequests: number;
  httpDroppedResponses: number;
  kvStaleReads: number;
  rateLimited: number;
  alarmsRun: number;
  alarmsDelayed: number;
  /** Objects with no known name, whose alarms were not run. */
  alarmsUnnamed: number;
  sleepsWarped: number;
}

function newStats(): FaultStats {
  return {
    rpcCalls: 0,
    rpcDroppedRequests: 0,
    rpcDroppedResponses: 0,
    rpcOverloaded: 0,
    rpcAborts: 0,
    httpRequests: 0,
    httpDroppedRequests: 0,
    httpDroppedResponses: 0,
    kvStaleReads: 0,
    rateLimited: 0,
    alarmsRun: 0,
    alarmsDelayed: 0,
    alarmsUnnamed: 0,
    sleepsWarped: 0,
  };
}

/** FNV-1a over a string: the seed of one stream of draws. */
function hash(text: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return value >>> 0;
}

/**
 * Independent streams of draws, one per name: the n-th draw of a name is
 * the same whatever was drawn from other names in between.
 */
class Streams {
  private readonly counters = new Map<string, number>();

  constructor(private readonly seed: number) {}

  draw(name: string): number {
    const count = this.counters.get(name) ?? 0;
    this.counters.set(name, count + 1);
    return seededRandom(hash(`${this.seed}|${name}|${count}`))();
  }
}

/** One answer as the simulator's client saw it. */
export interface Answer {
  /** 0 when no answer came (the connection was lost). */
  readonly status: number;
  readonly body: string;
  readonly headers: Headers;
  /** The body as JSON, or null when it is not JSON. */
  readonly json: Record<string, unknown> | null;
  /** True when the request reached the Worker but its answer was lost. */
  readonly reachedWorker: boolean;
}

interface CachedEntry {
  readonly status: number;
  readonly headers: [string, string][];
  readonly body: ArrayBuffer;
}

type RpcMethod = (...args: unknown[]) => Promise<unknown>;

/** Errors the runtime gives for a call that may be retried. */
function transientError(message: string): Error {
  return Object.assign(new Error(message), { retryable: true });
}

/**
 * The simulated world. `install` before the first request of a seed and
 * `uninstall` after the last, in a `finally`.
 */
export class World {
  /** The virtual time, epoch milliseconds. */
  now = SIM_EPOCH;
  readonly stats: FaultStats = newStats();
  /** Faults in force; the simulator turns them off to settle. */
  faults: FaultRates;
  readonly env: Cloudflare.Env;
  private readonly streams: Streams;
  private readonly entropy: () => number;
  private readonly kvSeen = new Map<string, unknown[]>();
  private readonly cache = new Map<string, CachedEntry>();
  private readonly names = new Map<
    DurableObjectNamespace,
    Map<string, string>
  >();
  private restore: (() => void)[] = [];

  constructor(
    readonly seed: number,
    faults: FaultRates,
  ) {
    this.faults = faults;
    this.streams = new Streams(seed);
    this.entropy = seededRandom(hash(`entropy|${seed}`));
    this.env = this.wrapEnv();
    // Objects named by Durable Objects among themselves, which the Worker
    // may never name: the pooled coordinators, the shards a rebalance
    // creates, the Directory.
    for (let index = 0; index < COORDINATOR_POOL_SIZE; index++) {
      this.noteName(env.COORDINATOR, `pool#${index}`);
    }
    for (const name of shardNames(16)) {
      this.noteName(env.SHARD, name);
    }
    this.noteName(env.DIRECTORY, DIRECTORY_NAME);
  }

  /** A draw from the named stream, in [0, 1). */
  draw(stream: string): number {
    return this.streams.draw(stream);
  }

  /** Moves the clock ahead. */
  advance(ms: number): void {
    this.now += Math.max(0, Math.floor(ms));
  }

  /** Replaces the clock, the timers, the entropy and the cache. */
  install(): void {
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(Date, "now").mockImplementation(() => this.now);
    const warped = ((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const ms = typeof delay === "number" && delay > 0 ? delay : 0;
      if (ms <= WARP_MAX_MS) {
        this.stats.sleepsWarped += ms > 0 ? 1 : 0;
        this.advance(ms);
        return realSetTimeout(callback, 0, ...args);
      }
      return realSetTimeout(callback, ms, ...args);
    }) as typeof setTimeout;
    globalThis.setTimeout = warped;
    this.restore.push(() => {
      globalThis.setTimeout = realSetTimeout;
    });
    const jitter = seededRandom(hash(`jitter|${this.seed}`));
    vi.spyOn(Math, "random").mockImplementation(() => jitter());
    vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      const bytes = this.bytes(16);
      bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
      bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
      const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0"));
      return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
        .slice(6, 8)
        .join(
          "",
        )}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}` as `${string}-${string}-${string}-${string}-${string}`;
    });
    vi.spyOn(crypto, "getRandomValues").mockImplementation(
      <T extends ArrayBufferView | null>(array: T): T => {
        if (array !== null) {
          const view = new Uint8Array(
            array.buffer,
            array.byteOffset,
            array.byteLength,
          );
          view.set(this.bytes(view.length));
        }
        return array;
      },
    );
    const cacheDescriptor = Object.getOwnPropertyDescriptor(caches, "default");
    Object.defineProperty(caches, "default", {
      value: this.simCache(),
      configurable: true,
    });
    this.restore.push(() => {
      if (cacheDescriptor !== undefined) {
        Object.defineProperty(caches, "default", cacheDescriptor);
      }
    });
    // A request logs a line; thousands of them would bury a failure.
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation(() => undefined);
    }
    clearCaches();
  }

  uninstall(): void {
    for (const undo of this.restore.reverse()) {
      undo();
    }
    this.restore = [];
    vi.restoreAllMocks();
    clearCaches();
  }

  private bytes(count: number): Uint8Array {
    const out = new Uint8Array(count);
    for (let index = 0; index < count; index++) {
      out[index] = Math.floor(this.entropy() * 256);
    }
    return out;
  }

  private simCache(): Cache {
    const store = this.cache;
    const world = this;
    return {
      async match(request: RequestInfo | URL): Promise<Response | undefined> {
        const url = request instanceof Request ? request.url : String(request);
        const entry = store.get(url);
        if (entry === undefined) {
          return undefined;
        }
        return new Response(entry.body.slice(0), {
          status: entry.status,
          headers: entry.headers,
        });
      },
      async put(request: RequestInfo | URL, response: Response): Promise<void> {
        const url = request instanceof Request ? request.url : String(request);
        const body = await response.arrayBuffer();
        if (world.draw(`cache|${url}`) < world.faults.cacheDrop) {
          return;
        }
        store.set(url, {
          status: response.status,
          headers: [...response.headers],
          body,
        });
      },
      async delete(request: RequestInfo | URL): Promise<boolean> {
        const url = request instanceof Request ? request.url : String(request);
        return store.delete(url);
      },
    } as unknown as Cache;
  }

  private wrapEnv(): Cloudflare.Env {
    const allow = { limit: async () => ({ success: true }) };
    const limiter = (name: string) => ({
      limit: async () => {
        if (this.draw(`ratelimit|${name}`) < this.faults.rateLimited) {
          this.stats.rateLimited += 1;
          return { success: false };
        }
        return allow.limit();
      },
    });
    return Object.assign({}, env, {
      SHARD: this.namespace(env.SHARD, "shard"),
      DIRECTORY: this.namespace(env.DIRECTORY, "directory"),
      COORDINATOR: this.namespace(env.COORDINATOR, "coordinator"),
      BUDGET: this.namespace(env.BUDGET, "budget"),
      SHARD_MAP: this.staleKv(env.SHARD_MAP, "map"),
      CONFIG: this.staleKv(env.CONFIG, "config"),
      RATE_LIMITER: limiter("public"),
      CALLER_RATE_LIMITER: limiter("caller"),
    }) as Cloudflare.Env;
  }

  /** A KV namespace whose reads may answer the value before the last. */
  private staleKv(namespace: KVNamespace, label: string): KVNamespace {
    const seen = this.kvSeen;
    const world = this;
    return new Proxy(namespace, {
      get(target, property) {
        if (property !== "get") {
          const value = Reflect.get(target, property) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
        return async (key: string, options?: unknown): Promise<unknown> => {
          const fresh = await (
            target.get as (k: string, o?: unknown) => Promise<unknown>
          ).call(target, key, options);
          const signature = `${label}|${key}|${JSON.stringify(options ?? null)}`;
          const history = seen.get(signature) ?? [];
          const serialized = JSON.stringify(fresh ?? null);
          const last = history.at(-1);
          if (last === undefined || JSON.stringify(last) !== serialized) {
            history.push(fresh);
            seen.set(signature, history);
          }
          if (
            history.length >= 2 &&
            world.draw(`kv|${signature}`) < world.faults.kvStale
          ) {
            world.stats.kvStaleReads += 1;
            return structuredClone(history.at(-2));
          }
          return fresh;
        };
      },
    });
  }

  /** A namespace whose stubs fail the way a network and a runtime do. */
  private namespace<N extends DurableObjectNamespace>(
    namespace: N,
    kind: string,
  ): N {
    const world = this;
    return new Proxy(namespace, {
      get(target, property) {
        if (property !== "getByName") {
          const value = Reflect.get(target, property) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (name: string) => {
          world.noteName(namespace, name);
          return world.stub(
            target,
            target.getByName(name),
            `${kind}:${name}`,
            name,
          );
        };
      },
    });
  }

  private stub<T extends object>(
    namespace: DurableObjectNamespace,
    stub: T,
    label: string,
    name: string,
  ): T {
    const world = this;
    return new Proxy(stub, {
      get(target, method) {
        if (typeof method !== "string") {
          return Reflect.get(target, method) as unknown;
        }
        // Called ON the stub: on an RPC stub every property is a remote
        // method, so `.apply` would be sent to the object.
        const invoke: RpcMethod = (...args) =>
          (target as Record<string, RpcMethod>)[method]?.(...args) ??
          Promise.reject(new TypeError(`no method ${method}`));
        return async (...args: unknown[]): Promise<unknown> => {
          world.stats.rpcCalls += 1;
          const faults = world.faults;
          const roll = world.draw(`rpc|${label}`);
          let threshold = faults.rpcOverloaded;
          if (roll < threshold) {
            world.stats.rpcOverloaded += 1;
            throw Object.assign(new Error("sim: object overloaded"), {
              overloaded: true,
            });
          }
          threshold += faults.rpcDropRequest;
          if (roll < threshold) {
            world.stats.rpcDroppedRequests += 1;
            throw transientError("sim: request dropped");
          }
          threshold += faults.rpcDropResponse;
          if (roll < threshold) {
            world.stats.rpcDroppedResponses += 1;
            await invoke(...args);
            throw transientError("sim: response dropped");
          }
          threshold += faults.rpcAbortMidCall;
          if (roll < threshold) {
            world.stats.rpcAborts += 1;
            const call = invoke(...args);
            // Handled below; the abort is awaited first.
            call.catch(() => undefined);
            await world.abort(namespace, name);
            return call;
          }
          return invoke(...args);
        };
      },
    });
  }

  /**
   * Aborts an object: its in-memory state is lost, a call it is running
   * fails, and the next call starts a new instance. (evictDurableObject
   * would wait for calls in flight to end.)
   */
  async abort(namespace: DurableObjectNamespace, name: string): Promise<void> {
    this.noteName(namespace, name);
    try {
      await runInDurableObject(
        namespace.getByName(name),
        (_instance, state) => {
          state.abort("sim: evicted");
        },
      );
    } catch {
      // The abort rejects the call that made it.
    }
  }

  /**
   * Remembers an object's name, so that its alarm is run through a stub
   * that carries it, as the platform does for an alarm set by a call that
   * named the object. (A stub made from the id alone would give the
   * object no `ctx.id.name`.)
   */
  noteName(namespace: DurableObjectNamespace, name: string): void {
    const names = this.names.get(namespace) ?? new Map<string, string>();
    names.set(namespace.idFromName(name).toString(), name);
    this.names.set(namespace, names);
  }

  /** Aborts an object of the real (unwrapped) environment by kind. */
  evict(kind: "shard" | "directory" | "coordinator", name: string) {
    const namespace =
      kind === "shard"
        ? env.SHARD
        : kind === "directory"
          ? env.DIRECTORY
          : env.COORDINATOR;
    return this.abort(namespace, name);
  }

  /**
   * Runs the alarm of every object that has one, in a fixed order; each
   * may be delayed (skipped this time) by the `alarmDelay` rate.
   */
  async runAlarms(): Promise<void> {
    const namespaces: [string, DurableObjectNamespace][] = [
      ["coordinator", env.COORDINATOR],
      ["shard", env.SHARD],
      ["directory", env.DIRECTORY],
      ["budget", env.BUDGET],
    ];
    for (const [kind, namespace] of namespaces) {
      const ids = (await listDurableObjectIds(namespace))
        .map((id) => id.toString())
        .sort(byText);
      for (const id of ids) {
        if (this.draw(`alarm|${kind}|${id}`) < this.faults.alarmDelay) {
          this.stats.alarmsDelayed += 1;
          continue;
        }
        try {
          // semguard: -typescript/no-await-in-loop -- alarms run one at a time, in a fixed order, so a seed runs the same way every time
          const name = this.names.get(namespace)?.get(id);
          if (name === undefined) {
            // Not an object of this seed (storage outlives a seed's run),
            // or one only Durable Objects called: running it by its id
            // would start an instance without its name.
            this.stats.alarmsUnnamed += 1;
            continue;
          }
          if (await runDurableObjectAlarm(namespace.getByName(name))) {
            this.stats.alarmsRun += 1;
          }
        } catch {
          // An alarm that throws is retried by the platform; here, by the
          // next round.
        }
      }
    }
  }

  /**
   * Sends one request through the Worker's fetch handler with this
   * world's environment, reads its whole answer, and waits for the work
   * it left behind (waitUntil). Connection faults may lose the request or
   * its answer.
   */
  async fetch(
    token: string,
    method: string,
    path: string,
    options: { body?: string; headers?: Record<string, string> } = {},
  ): Promise<Answer> {
    this.stats.httpRequests += 1;
    const roll = this.draw("http");
    if (roll < this.faults.httpDropRequest) {
      this.stats.httpDroppedRequests += 1;
      return lost(false);
    }
    const headers = new Headers(options.headers);
    headers.set("authorization", `Bearer ${token}`);
    if (options.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const request = new Request(`https://stratadb.test${path}`, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: options.body }),
    }) as Parameters<typeof worker.fetch>[0];
    const context = createExecutionContext();
    const response = await worker.fetch(request, this.env, context);
    const body = await response.text();
    await waitOnExecutionContext(context);
    if (roll < this.faults.httpDropRequest + this.faults.httpDropResponse) {
      this.stats.httpDroppedResponses += 1;
      return lost(true);
    }
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(body);
      json =
        typeof parsed === "object" && parsed !== null
          ? (parsed as Record<string, unknown>)
          : null;
    } catch {
      json = null;
    }
    return {
      status: response.status,
      body,
      headers: response.headers,
      json,
      reachedWorker: true,
    };
  }
}

function lost(reachedWorker: boolean): Answer {
  return {
    status: 0,
    body: "",
    headers: new Headers(),
    json: null,
    reachedWorker,
  };
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Wipes the cluster (resetCluster) and then drops every object from
 * memory. resetCluster wakes each object by its id, and an instance woken
 * that way has no `ctx.id.name` for the rest of its life, which a seed's
 * first calls by name would otherwise meet.
 */
export async function freshCluster(): Promise<void> {
  await resetCluster();
  const namespaces: DurableObjectNamespace[] = [
    env.SHARD,
    env.DIRECTORY,
    env.COORDINATOR,
    env.BUDGET,
  ];
  for (const namespace of namespaces) {
    for (const id of await listDurableObjectIds(namespace)) {
      try {
        // semguard: -typescript/no-await-in-loop -- objects are dropped one at a time, before the seed starts
        await runInDurableObject(namespace.get(id), (_instance, state) => {
          state.abort("sim: a fresh start");
        });
      } catch {
        // The abort rejects the call that made it.
      }
    }
  }
}

/** Forgets what this isolate remembers between requests. */
export function clearCaches(): void {
  clearMapCache();
  clearSharedRead();
  clearConfigCache();
  clearResidencyCache();
  clearClientCache();
  clearChildCache();
  clearSuspensionCache();
  clearSchemaCache();
  clearThrottled();
  clearGrantCache();
}
