/**
 * What one request costs: the Durable Object RPCs it makes (by class and
 * method), the SQL statements each class of object runs for it (and how
 * many objects), and its Workers KV, R2 and Cache API calls. For
 * test/routes/cost-budgets.test.ts, which holds the main request paths to
 * a budget of each, so that a change that adds a round trip to the write
 * path, a statement to every read or a KV read to every request is seen
 * in review, not in production.
 *
 * Tests only. The counting wraps, inside the test run's isolate (where
 * the Worker and its Durable Objects run too), the prototypes of the
 * Durable Object classes and of the runtime's `SqlStorage`,
 * `KVNamespace`, `R2Bucket` and `Cache`. Nothing in src/ is changed or
 * knows of it, and outside a `measure` call the wrappers only pass
 * calls through.
 *
 * - An RPC is a call into a Durable Object class's method from outside
 *   the object (the Worker, another object): a method calling another of
 *   its own object is not one. Told apart by the caller's stack frame.
 * - A statement is one `sql.exec`, counted for the class whose code ran
 *   it, found on the stack (src/shard, src/directory, src/coordinator,
 *   src/budget; code of src/kv, src/ledger, src/slots and src/backup runs
 *   in the Shard).
 * - The request runs with its own `ExecutionContext`, and `measure` waits
 *   for its `waitUntil` work too: what a request leaves behind it costs.
 * - An alarm that runs during the measurement is not the request's: the
 *   measurement waits for the alarms already running, and is taken again
 *   when another starts (up to three times).
 */
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../../src/index";
import { Budget } from "../../src/budget/budget";
import { Coordinator } from "../../src/coordinator/coordinator";
import { Directory } from "../../src/directory/directory";
import { Shard } from "../../src/shard/shard";

/** Counts by name: `rpc Shard.putValue`, `sql Shard`, `kv get`, ... */
export type Cost = Record<string, number>;

type Env = Cloudflare.Env;

let active: Cost | null = null;
/** Alarms started so far, and those still running. */
let alarms = 0;
const running = new Set<Promise<unknown>>();

function count(name: string, by = 1): void {
  if (active !== null) {
    active[name] = (active[name] ?? 0) + by;
  }
}

/** The frames of the current stack, below the wrapper that asks. */
function frames(): string[] {
  const errors = Error as unknown as { stackTraceLimit: number };
  const limit = errors.stackTraceLimit;
  errors.stackTraceLimit = 80;
  const stack = new Error().stack ?? "";
  errors.stackTraceLimit = limit;
  return stack.split("\n").slice(3);
}

const CLASS_BY_FOLDER: Readonly<Record<string, string>> = {
  shard: "Shard",
  directory: "Directory",
  coordinator: "Coordinator",
  budget: "Budget",
};
const SHARD_FOLDERS = new Set(["kv", "ledger", "slots", "backup"]);
const SRC_FRAME = /\/src\/([a-z-]+)\//;

/** The class whose code is running, from the stack. */
function classOnStack(stack: readonly string[]): string {
  let fallback: string | null = null;
  for (const frame of stack) {
    const folder = SRC_FRAME.exec(frame)?.[1];
    if (folder === undefined) {
      continue;
    }
    const owner = CLASS_BY_FOLDER[folder];
    if (owner !== undefined) {
      return owner;
    }
    if (fallback === null && SHARD_FOLDERS.has(folder)) {
      fallback = "Shard";
    }
  }
  return fallback ?? "other";
}

/** The objects whose SQL ran, per class, for `objects <class>`. */
let objects = new Map<string, Set<object>>();

function wrapRpcs(name: string, cls: { prototype: object }): void {
  const leaf = cls.prototype as Record<string, unknown>;
  const seen = new Set<string>();
  for (
    let proto: object | null = cls.prototype;
    proto !== null && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const method of Object.getOwnPropertyNames(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, method);
      if (
        method === "constructor" ||
        seen.has(method) ||
        descriptor === undefined ||
        typeof descriptor.value !== "function"
      ) {
        continue;
      }
      seen.add(method);
      const original = descriptor.value as (...args: unknown[]) => unknown;
      leaf[method] = function (this: unknown, ...args: unknown[]): unknown {
        if (method === "alarm") {
          alarms += 1;
        } else if (active !== null) {
          // From outside the object: no frame of src/ right above.
          const caller = frames()[0] ?? "";
          if (!SRC_FRAME.test(caller)) {
            count(`rpc ${name}.${method}`);
          }
        }
        const result = original.apply(this, args);
        if (method === "alarm") {
          const run: Promise<unknown> = Promise.resolve(result).then(
            () => running.delete(run),
            () => running.delete(run),
          );
          running.add(run);
        }
        return result;
      };
    }
  }
}

function wrapMethods(
  proto: object,
  label: string,
  methods: readonly string[],
): void {
  const target = proto as Record<string, unknown>;
  for (const method of methods) {
    const original = target[method];
    if (typeof original !== "function") {
      continue;
    }
    target[method] = function (this: unknown, ...args: unknown[]): unknown {
      count(`${label} ${method}`);
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    };
  }
}

let installed = false;

/**
 * Installs the counting wrappers, once per isolate. Needs a `SqlStorage`
 * to find its prototype: `sql` of any object's storage.
 */
export function installCostCounters(sql: SqlStorage): void {
  if (installed) {
    return;
  }
  installed = true;
  wrapRpcs("Shard", Shard);
  wrapRpcs("Directory", Directory);
  wrapRpcs("Coordinator", Coordinator);
  wrapRpcs("Budget", Budget);

  const sqlProto = Object.getPrototypeOf(sql) as Record<string, unknown>;
  const exec = sqlProto["exec"] as (...args: unknown[]) => unknown;
  sqlProto["exec"] = function (this: object, ...args: unknown[]): unknown {
    if (active !== null) {
      const owner = classOnStack(frames());
      count(`sql ${owner}`);
      const set = objects.get(owner) ?? new Set<object>();
      set.add(this);
      objects.set(owner, set);
    }
    return exec.apply(this, args);
  };

  wrapMethods(Object.getPrototypeOf(env.CONFIG) as object, "kv", [
    "get",
    "getWithMetadata",
    "put",
    "delete",
    "list",
  ]);
  wrapMethods(Object.getPrototypeOf(env.BACKUPS) as object, "r2", [
    "head",
    "get",
    "put",
    "delete",
    "list",
    "createMultipartUpload",
  ]);
  wrapMethods(Object.getPrototypeOf(caches.default) as object, "cache", [
    "match",
    "put",
    "delete",
  ]);
}

/** Runs `run` and counts what it costs; `run` itself is not retried. */
async function once(run: () => Promise<void>): Promise<{
  cost: Cost;
  alarmed: boolean;
}> {
  while (running.size > 0) {
    // semguard: -typescript/no-await-in-loop -- until no alarm runs: one can start while another is waited for
    await Promise.all(running);
  }
  const cost: Cost = {};
  objects = new Map();
  const alarmsBefore = alarms;
  active = cost;
  try {
    await run();
  } finally {
    active = null;
  }
  for (const [owner, set] of objects) {
    cost[`objects ${owner}`] = set.size;
  }
  return { cost, alarmed: alarms !== alarmsBefore };
}

/**
 * Sends `request` through the Worker and counts what it and its
 * `waitUntil` work cost. `make` builds the request afresh for a retake
 * (a body is read once); `check` sees each response.
 */
export async function measure(
  make: () => Request,
  check: (response: Response) => Promise<void>,
  bindings: Partial<Env> = {},
): Promise<Cost> {
  for (let take = 1; ; take++) {
    // semguard: -typescript/no-await-in-loop -- a retake only after an alarm got in the way
    const { cost, alarmed } = await once(async () => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(
        make() as Parameters<typeof worker.fetch>[0],
        { ...env, ...bindings },
        ctx,
      );
      await check(response);
      await waitOnExecutionContext(ctx);
    });
    if (!alarmed || take === 3) {
      return cost;
    }
  }
}

/**
 * What exceeds its budget: one line per count over it, or never in the
 * budget at all, naming what grew.
 */
export function overBudget(
  measured: Cost,
  budget: Cost,
): { grew: string[]; shrank: string[] } {
  const grew: string[] = [];
  const shrank: string[] = [];
  const names = [...new Set([...Object.keys(measured), ...Object.keys(budget)])]
    // semguard: -keys-compared-in-sqlite-order -- counter names, ASCII
    .sort();
  for (const name of names) {
    const now = measured[name] ?? 0;
    const allowed = budget[name] ?? 0;
    if (now > allowed) {
      grew.push(
        allowed === 0
          ? `${name}: ${now}, not in the budget`
          : `${name}: ${now}, budget ${allowed}`,
      );
    } else if (now < allowed) {
      shrank.push(`${name}: ${now}, budget ${allowed}`);
    }
  }
  return { grew, shrank };
}
