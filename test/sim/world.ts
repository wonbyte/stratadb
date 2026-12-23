/**
 * The simulated world one seed runs in: a virtual clock, seeded entropy,
 * and Durable Object calls, KV reads, rate limits and the cache that
 * misbehave on the seed's say-so.
 *
 * Everything the Worker and the Durable Objects ask of the outside world
 * that could differ from run to run is replaced while a seed runs, in this
 * isolate (the tests', the Worker's and the Durable Objects' code share
 * it). Nothing in src/ is changed for it:
 *
 *   Date.now          the virtual clock: it moves only when the simulator
 *                     moves it, or when a short timer fires (below)
 *   setTimeout        a timer of up to WARP_MAX_MS takes no real time: it
 *                     fires on a later turn of the event loop, the next
 *                     due first, once no call into an object is at work
 *                     (order.ts), in the context (a Durable Object's) that
 *                     set it, and moves the clock to its due time only when
 *                     it fires.
 *                     clearTimeout cancels it, and a cancelled timer moves
 *                     nothing. Longer timers (time limits racing a call)
 *                     keep their real delay.
 *   crypto            randomUUID and getRandomValues draw from the seed
 *   Math.random       too (the retry policy's jitter)
 *   caches.default    an in-memory cache that may drop what it is given
 *   getByName         DurableObjectNamespace.prototype.getByName, which
 *                     the Worker and every Durable Object call through
 *                     (src/cluster/residency.ts): so the Worker's calls
 *                     and the objects' calls to each other (Directory to
 *                     Shard, Shard to Coordinator, ...) all meet the faults
 *
 * The clock starts years ahead of the real one (a different year for
 * each seed), so no alarm the code sets fires by itself: the simulator
 * runs alarms when it chooses (`runAlarms`), and only those of objects
 * this world called, by the name it called them by.
 *
 * An object aborted during a call is cut at a place the seed picks, never
 * after a delay (how far a call gets in one is not the seed's to say): see
 * `abortMidCall`.
 *
 * Faults are drawn per object name from a stream of their own, so the
 * faults one object sees do not depend on how calls to other objects
 * interleave.
 *
 * A seed is independent of what ran before it in the isolate: `freshCluster`
 * wipes every object, KV namespace and the bucket, and `install` clears the
 * isolate's caches. Nor may it depend on how long anything really takes,
 * which a busy machine or a new runtime changes. Calls made at once (a
 * Promise.all over shards) run as the runtime likes, so what they share is
 * put in order (order.ts). The determinism test checks it.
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
import { clearClientCache } from "../../src/worker/clients";
import { clearChildCache } from "../../src/worker/delegation";
import { clearSuspensionCache } from "../../src/worker/gate";
import { clearSchemaCache } from "../../src/worker/schemas";
import { clearThrottled } from "../../src/worker/rate-limit";
import { clearGrantCache } from "../../src/worker/oauth";
import { resetCluster } from "../support/cluster";
import { seededRandom } from "../support/helpers";
import { KINDS, Order, type Callee, type Kind } from "./order";

/** Where the virtual clock starts: 2035-01-01, ahead of any real alarm. */
export const SIM_EPOCH = Date.UTC(2035, 0, 1);

/** A seed's own start: SIM_EPOCH plus a whole number of weeks. */
export function epochOf(seed: number): number {
  return SIM_EPOCH + (seed % 5_000) * 7 * 24 * 60 * 60 * 1_000;
}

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
  /**
   * Before a step, the isolate forgets its caches (as a new isolate
   * would), so the next request reads KV, where staleness can show.
   */
  readonly isolateRestart: number;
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
  isolateRestart: 0,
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
  isolateRestart: 0.08,
};

/** What the faults did, so a run can say they bit. */
export interface FaultStats {
  rpcCalls: number;
  rpcDroppedRequests: number;
  rpcDroppedResponses: number;
  rpcOverloaded: number;
  rpcAborts: number;
  /** Aborts that came after their call had already answered. */
  rpcAbortsAfter: number;
  httpRequests: number;
  httpDroppedRequests: number;
  httpDroppedResponses: number;
  kvStaleReads: number;
  rateLimited: number;
  alarmsRun: number;
  alarmsDelayed: number;
  /** Timers that fired on the virtual clock. */
  sleepsWarped: number;
  isolateRestarts: number;
  cacheDrops: number;
}

function newStats(): FaultStats {
  return {
    rpcCalls: 0,
    rpcDroppedRequests: 0,
    rpcDroppedResponses: 0,
    rpcOverloaded: 0,
    rpcAborts: 0,
    rpcAbortsAfter: 0,
    httpRequests: 0,
    httpDroppedRequests: 0,
    httpDroppedResponses: 0,
    kvStaleReads: 0,
    rateLimited: 0,
    alarmsRun: 0,
    alarmsDelayed: 0,
    sleepsWarped: 0,
    isolateRestarts: 0,
    cacheDrops: 0,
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

/** The namespaces of the four kinds of object, unwrapped. */
function namespaceOf(kind: Kind): DurableObjectNamespace {
  switch (kind) {
    case "shard":
      return env.SHARD;
    case "directory":
      return env.DIRECTORY;
    case "coordinator":
      return env.COORDINATOR;
    case "budget":
      return env.BUDGET;
  }
}

const namespacePrototype = Object.getPrototypeOf(
  env.SHARD,
) as DurableObjectNamespace;
/** The runtime's own getByName, for the world's own calls. */
const realGetByName = namespacePrototype.getByName;

/** A stub as the runtime makes it, with no fault in the way. */
function realStub(kind: Kind, name: string): DurableObjectStub {
  return realGetByName.call(namespaceOf(kind), name) as DurableObjectStub;
}

/**
 * Which kind of object a namespace holds. The Durable Objects' env has
 * namespace objects of its own, so they are told apart by the id a name
 * gets in each (an id is unique to its namespace).
 */
const kindCache = new WeakMap<object, Kind | null>();
function kindOf(namespace: DurableObjectNamespace): Kind | null {
  const known = kindCache.get(namespace);
  if (known !== undefined) {
    return known;
  }
  const probe = namespace.idFromName("sim-probe");
  const kind =
    KINDS.find((each) =>
      namespaceOf(each).idFromName("sim-probe").equals(probe),
    ) ?? null;
  kindCache.set(namespace, kind);
  return kind;
}

/** Properties of a stub that are not remote methods. */
const STUB_PROPERTIES: ReadonlySet<string> = new Set(["id", "name"]);

/**
 * The simulated world. `install` before the first request of a seed and
 * `uninstall` after the last, in a `finally`.
 */
export class World {
  /** The virtual time, epoch milliseconds. */
  now: number;
  readonly stats: FaultStats = newStats();
  /** Faults in force; the simulator turns them off to settle. */
  faults: FaultRates;
  readonly env: Cloudflare.Env;
  /** Set to stop the run: every later request throws. */
  halted = false;
  private readonly streams: Streams;
  private readonly entropy: () => number;
  private readonly kvSeen = new Map<string, unknown[]>();
  private readonly cache = new Map<string, CachedEntry>();
  /** The objects this world called, by kind: their alarms are run. */
  private readonly names = new Map<Kind, Set<string>>();
  /** When a client's suspension lookup failed (simulated time). */
  private readonly gateLookupFailures: number[] = [];
  /** What puts the concurrent work of a seed in order. */
  private readonly order: Order;
  private restore: (() => void)[] = [];

  constructor(
    readonly seed: number,
    faults: FaultRates,
    /** One step at a time: each is waited out before the next. */
    sequential: boolean,
  ) {
    this.order = new Order(sequential);
    this.now = epochOf(seed);
    this.faults = faults;
    this.streams = new Streams(seed);
    this.entropy = seededRandom(hash(`entropy|${seed}`));
    this.env = this.wrapEnv();
  }

  /** A draw from the named stream, in [0, 1). */
  draw(stream: string): number {
    return this.streams.draw(stream);
  }

  /** Moves the clock ahead. */
  advance(ms: number): void {
    this.now += Math.max(0, Math.floor(ms));
  }

  /**
   * Replaces the clock, the timers, the entropy, the cache and the
   * objects' stubs. Every replacement is undone by `uninstall`, and only
   * this world's own: a spy another test made is left alone.
   */
  install(): void {
    const spies = [
      vi.spyOn(Date, "now").mockImplementation(() => this.now),
    ] as { mockRestore(): void }[];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const warped = ((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const ms = typeof delay === "number" && delay > 0 ? delay : 0;
      if (ms > WARP_MAX_MS) {
        return realSetTimeout(callback, ms, ...args);
      }
      const due = this.now + ms;
      const simTimer = this.order.setTimer(due, () => {
        // The clock moves to its due time only now.
        this.now = Math.max(this.now, due);
        this.stats.sleepsWarped += 1;
        callback(...args);
      });
      return { simTimer } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    const cleared = ((timer?: unknown) => {
      const simTimer = (timer as { simTimer?: unknown } | null | undefined)
        ?.simTimer;
      if (typeof simTimer === "number") {
        this.order.clearTimer(simTimer);
        return;
      }
      realClearTimeout(timer as Parameters<typeof clearTimeout>[0]);
    }) as typeof clearTimeout;
    globalThis.setTimeout = warped;
    globalThis.clearTimeout = cleared;
    this.restore.push(() => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    });
    const jitter = seededRandom(hash(`jitter|${this.seed}`));
    spies.push(vi.spyOn(Math, "random").mockImplementation(() => jitter()));
    spies.push(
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
      }),
    );
    spies.push(
      vi
        .spyOn(crypto, "getRandomValues")
        .mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
          if (array !== null) {
            const view = new Uint8Array(
              array.buffer,
              array.byteOffset,
              array.byteLength,
            );
            view.set(this.bytes(view.length));
          }
          return array;
        }),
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
    const world = this;
    namespacePrototype.getByName = function (
      this: DurableObjectNamespace,
      name: string,
    ) {
      const stub = realGetByName.call(this, name) as DurableObjectStub;
      const kind = kindOf(this);
      if (kind === null) {
        return stub;
      }
      world.noteName(kind, name);
      return world.stub(stub, kind, name);
    } as typeof realGetByName;
    this.restore.push(() => {
      namespacePrototype.getByName = realGetByName;
    });
    this.restore.push(this.order.wrapObjects());
    // A request logs a line; thousands of them would bury a failure.
    for (const method of ["log", "info", "warn", "error"] as const) {
      spies.push(vi.spyOn(console, method).mockImplementation(() => undefined));
    }
    this.restore.push(() => {
      for (const spy of spies) {
        spy.mockRestore();
      }
    });
    clearCaches();
  }

  uninstall(): void {
    for (const undo of this.restore.reverse()) {
      undo();
    }
    this.restore = [];
    clearCaches();
  }

  /** Forgets the isolate's caches, as a new isolate starts without them. */
  restartIsolate(): void {
    clearCaches();
  }

  /** Forgets the isolate's caches at some steps (`isolateRestart`). */
  maybeRestartIsolate(): void {
    if (this.draw("isolate") < this.faults.isolateRestart) {
      this.stats.isolateRestarts += 1;
      clearCaches();
    }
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
          world.stats.cacheDrops += 1;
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

  /** A stub that fails the way a network and a runtime do. */
  private stub(
    stub: DurableObjectStub,
    kind: Kind,
    name: string,
  ): DurableObjectStub {
    const world = this;
    const label = `${kind}:${name}`;
    return new Proxy(stub, {
      get(target, method) {
        if (typeof method !== "string" || STUB_PROPERTIES.has(method)) {
          return Reflect.get(target, method) as unknown;
        }
        if (method === "then") {
          return undefined; // A stub is not a promise.
        }
        // Called ON the stub: on an RPC stub every property is a remote
        // method, so `.apply` would be sent to the object.
        const invoke: RpcMethod = (...args) =>
          (target as unknown as Record<string, RpcMethod>)[method]?.(...args) ??
          Promise.reject(new TypeError(`no method ${method}`));
        const callee: Callee = { kind, name, method };
        const send = async (...args: unknown[]): Promise<unknown> => {
          if (world.halted) {
            throw new Error("sim: halted");
          }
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
            return world.order.inOrder(async () => {
              await world.order.run(callee, () => invoke(...args));
              throw transientError("sim: response dropped");
            });
          }
          threshold += faults.rpcAbortMidCall;
          if (roll < threshold) {
            world.stats.rpcAborts += 1;
            return world.order.inOrder(() =>
              world.abortMidCall(callee, () => invoke(...args)),
            );
          }
          return world.order.run(callee, () => invoke(...args));
        };
        const call = (...args: unknown[]): Promise<unknown> =>
          world.order.sendFromHere(() => send(...args));
        if (kind !== "budget" || method !== "gateSuspension") {
          return call;
        }
        // A failed suspension lookup lets the cached path fail open.
        return async (...args: unknown[]): Promise<unknown> => {
          try {
            return await call(...args);
          } catch (error) {
            world.gateLookupFailures.push(world.now);
            throw error;
          }
        };
      },
    });
  }

  /**
   * Whether a client's suspension lookup failed between `from` and `to`
   * (simulated time): a Worker that had no earlier answer then lets the
   * client's cached-path requests through (src/worker/gate.ts, "fails
   * open").
   */
  gateLookupFailedBetween(from: number, to: number): boolean {
    return this.gateLookupFailures.some((at) => at >= from && at <= to);
  }

  /**
   * Makes a call and aborts the object that runs it, at a place the seed
   * picks. A call that calls other objects is cut at the first of those:
   * before it is sent, or once it (and any sent beside it) was answered,
   * so the other object did its part and this one never learns of it. A
   * call that makes none has answered by then (`rpcAbortsAfter` counts
   * those): the object loses its memory, and the answer is lost with it
   * or not.
   */
  private async abortMidCall(
    callee: Callee,
    invoke: () => Promise<unknown>,
  ): Promise<unknown> {
    const { kind, name } = callee;
    const when = this.draw(`cut|${kind}:${name}`) < 0.5 ? "before" : "after";
    const { settled, call } = await this.order.runCut(callee, when, invoke);
    if (settled) {
      this.stats.rpcAbortsAfter += 1;
    }
    await this.abort(kind, name);
    if (settled && when === "after") {
      throw transientError("sim: aborted, its answer lost");
    }
    return call;
  }

  /**
   * Aborts an object: its in-memory state is lost, a call it is running
   * fails, and the next call starts a new instance. (evictDurableObject
   * would wait for calls in flight to end.)
   */
  async abort(kind: Kind, name: string): Promise<void> {
    this.noteName(kind, name);
    await this.order.aborting({ kind, name }, async () => {
      try {
        await runInDurableObject(realStub(kind, name), (_instance, state) => {
          state.abort("sim: evicted");
        });
      } catch {
        // The abort rejects the call that made it.
      }
    });
  }

  /** Remembers an object this world called, to run its alarm by name. */
  noteName(kind: Kind, name: string): void {
    const names = this.names.get(kind) ?? new Set<string>();
    names.add(name);
    this.names.set(kind, names);
  }

  /** Aborts an object by kind and name. */
  evict(kind: Kind, name: string): Promise<void> {
    return this.abort(kind, name);
  }

  /**
   * Runs the alarm of every object this world called that has one, by the
   * name it was called by (as the platform does for an alarm a named call
   * set), in a fixed order; each may be delayed (skipped this time) by the
   * `alarmDelay` rate.
   */
  async runAlarms(): Promise<void> {
    for (const kind of KINDS) {
      const names = [...(this.names.get(kind) ?? [])].sort(byText);
      for (const name of names) {
        if (this.draw(`alarm|${kind}|${name}`) < this.faults.alarmDelay) {
          this.stats.alarmsDelayed += 1;
          continue;
        }
        try {
          // semguard: -typescript/no-await-in-loop -- alarms run one at a time, in a fixed order, so a seed runs the same way every time
          if (await runDurableObjectAlarm(realStub(kind, name))) {
            this.stats.alarmsRun += 1;
          }
        } catch {
          // An alarm that throws is retried by the platform; here, by the
          // next round.
        }
        // semguard: -typescript/no-await-in-loop -- alarms run one at a time, each to its end
        await this.order.leftovers();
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
    if (this.halted) {
      throw new Error("sim: halted");
    }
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
    await this.order.leftovers();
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
 * Wipes everything a seed could leave behind for the next: every Durable
 * Object's storage (Budgets included, which resetCluster leaves), every
 * key of both KV namespaces, the backup bucket and the isolate's caches;
 * then drops every object from memory. resetCluster wakes each object by
 * its id, and an instance woken that way has no `ctx.id.name` for the
 * rest of its life, which a seed's first calls by name would otherwise
 * meet.
 */
export async function freshCluster(): Promise<void> {
  for (const id of await listDurableObjectIds(env.BUDGET)) {
    // semguard: -typescript/no-await-in-loop -- woken one at a time, so that reset() wipes them
    await runInDurableObject(env.BUDGET.get(id), () => undefined);
  }
  await resetCluster();
  for (const namespace of [env.SHARD_MAP, env.CONFIG]) {
    for (;;) {
      // semguard: -typescript/no-await-in-loop -- pages of keys, one after another
      const page = await namespace.list();
      if (page.keys.length === 0) {
        break;
      }
      // semguard: -typescript/no-await-in-loop -- pages of keys, one after another
      await Promise.all(page.keys.map((key) => namespace.delete(key.name)));
    }
  }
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
  clearCaches();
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
