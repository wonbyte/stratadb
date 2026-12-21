/**
 * The rollback check's contract between releases at the Durable Object
 * RPC boundary: during a deploy or a rollback, one release's Worker (or
 * objects) calls the other release's objects for a while.
 *
 * `recordCalls` records every call into a Durable Object that came from
 * outside it (the Worker, another object, an alarm's calls to others),
 * with its arguments and the shape of what it answered, while the write
 * phase runs the workload. The writing release replays them once on the
 * storage it hands over (`replayOutcomes`), and the other release's read
 * phase replays them on the same storage against its own classes:
 * `compareReplays` reports a method it lacks, a call it throws on where
 * the writing release answered, or an answer missing a field the writing
 * release's had (on the same branch of a `Result`). Both replays start
 * from the same storage, so what differs is the code.
 *
 * `emulateMissing` is the other half: the methods the other release's
 * classes lack are made to refuse calls from outside, as the runtime does
 * for a method an object does not implement, while this release's Worker
 * runs the workload: which steps still pass shows which callers tolerate
 * an object of the release before (expand-then-contract), which do not.
 *
 * Copied into the other release's tree as it is: it imports only the
 * Worker's entry module, whose exports are the object classes in every
 * release.
 */
import { env } from "cloudflare:workers";
import * as main from "../../src/index";
import { Steps } from "./workload";

/** An encoded argument or result: JSON, with what JSON lacks tagged. */
type Encoded = unknown;

export interface RecordedCall {
  readonly binding: string;
  readonly id: string;
  readonly method: string;
  readonly args: readonly Encoded[];
  /** What it answered: a value's shape, or that it threw. */
  readonly outcome: Outcome;
  /** The workload's step that made it, if any. */
  readonly step: string;
}

type Shape =
  | { readonly t: "null" | "boolean" | "number" | "string" | "other" }
  | { readonly t: "array"; readonly item: Shape | null }
  | { readonly t: "object"; readonly fields: Readonly<Record<string, Shape>> };

type Outcome =
  | { readonly kind: "value"; readonly shape: Shape }
  | { readonly kind: "threw"; readonly message: string };

/** The object classes, by binding, that this release exports. */
export const CLASSES: Readonly<Record<string, { prototype: object }>> =
  Object.fromEntries(
    (
      [
        ["SHARD", "Shard"],
        ["DIRECTORY", "Directory"],
        ["COORDINATOR", "Coordinator"],
        ["BUDGET", "Budget"],
      ] as const
    ).flatMap(([binding, name]) => {
      const cls = (main as Record<string, unknown>)[name];
      return typeof cls === "function"
        ? [[binding, cls as { prototype: object }]]
        : [];
    }),
  );

/** Every method a class answers, its own and inherited (no `alarm`). */
export function methodsOf(cls: { prototype: object }): string[] {
  const names = new Set<string>();
  for (
    let proto: object | null = cls.prototype;
    proto !== null && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const value = Object.getOwnPropertyDescriptor(proto, name)?.value;
      if (
        name !== "constructor" &&
        name !== "alarm" &&
        name !== "fetch" &&
        !name.startsWith("_") &&
        typeof value === "function"
      ) {
        names.add(name);
      }
    }
  }
  return [...names].sort();
}

/** The methods of every class, by binding: what the other release has. */
export function methodTable(): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(CLASSES).map(([binding, cls]) => [binding, methodsOf(cls)]),
  );
}

const SRC_FRAME = /\/src\//;

/** Whether the call came from outside the object: no src/ frame above. */
function fromOutside(): boolean {
  const errors = Error as unknown as { stackTraceLimit: number };
  const limit = errors.stackTraceLimit;
  errors.stackTraceLimit = 6;
  const stack = new Error().stack ?? "";
  errors.stackTraceLimit = limit;
  // [0] "Error", [1] this function, [2] the wrapper, [3] its caller.
  const caller = stack.split("\n")[3] ?? "";
  return !SRC_FRAME.test(caller);
}

function encode(value: unknown, depth = 0): Encoded {
  if (depth > 32) {
    throw new Error("too deep to record");
  }
  if (value === undefined) {
    return { $u: 1 };
  }
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol") {
      throw new Error(`a ${typeof value} cannot be recorded`);
    }
    if (typeof value === "bigint") {
      return { $n: value.toString() };
    }
    return value;
  }
  if (value instanceof Uint8Array) {
    return { $bytes: btoa(String.fromCharCode(...value)) };
  }
  if (value instanceof ArrayBuffer) {
    return { $buffer: btoa(String.fromCharCode(...new Uint8Array(value))) };
  }
  if (value instanceof Map) {
    return {
      $map: [...value].map(([k, v]) => [
        encode(k, depth + 1),
        encode(v, depth + 1),
      ]),
    };
  }
  if (value instanceof Set) {
    return { $set: [...value].map((v) => encode(v, depth + 1)) };
  }
  if (Array.isArray(value)) {
    return value.map((item) => encode(item, depth + 1));
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("an object of a class cannot be recorded");
  }
  return {
    $o: Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, encode(v, depth + 1)]),
    ),
  };
}

function decode(value: Encoded): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(decode);
  }
  const tagged = value as Record<string, unknown>;
  if ("$u" in tagged) {
    return undefined;
  }
  if ("$n" in tagged) {
    return BigInt(tagged["$n"] as string);
  }
  if ("$bytes" in tagged) {
    return Uint8Array.from(atob(tagged["$bytes"] as string), (c) =>
      c.charCodeAt(0),
    );
  }
  if ("$buffer" in tagged) {
    return Uint8Array.from(atob(tagged["$buffer"] as string), (c) =>
      c.charCodeAt(0),
    ).buffer;
  }
  if ("$map" in tagged) {
    return new Map(
      (tagged["$map"] as [Encoded, Encoded][]).map(([k, v]) => [
        decode(k),
        decode(v),
      ]),
    );
  }
  if ("$set" in tagged) {
    return new Set((tagged["$set"] as Encoded[]).map(decode));
  }
  return Object.fromEntries(
    Object.entries(tagged["$o"] as Record<string, Encoded>).map(([k, v]) => [
      k,
      decode(v),
    ]),
  );
}

function shapeOf(value: unknown, depth = 0): Shape {
  if (value === null || value === undefined) {
    return { t: "null" };
  }
  if (typeof value === "boolean") {
    return { t: "boolean" };
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return { t: "number" };
  }
  if (typeof value === "string") {
    return { t: "string" };
  }
  if (depth > 8 || typeof value !== "object") {
    return { t: "other" };
  }
  if (Array.isArray(value)) {
    return {
      t: "array",
      item: value.length === 0 ? null : shapeOf(value[0], depth + 1),
    };
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return { t: "other" };
  }
  return {
    t: "object",
    fields: Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, shapeOf(v, depth + 1)]),
    ),
  };
}

/**
 * The fields `expected` has that `actual` lacks, or has as another type:
 * what a caller written against `expected` may read and not find. A null
 * on either side matches anything (an optional value), as does an empty
 * array; `ok` must agree for the rest of a `Result` to be compared.
 */
export function missingFields(
  expected: Shape,
  actual: Shape,
  path = "",
): string[] {
  if (expected.t === "null" || actual.t === "null") {
    return [];
  }
  if (expected.t !== actual.t) {
    return [`${path || "the answer"} is ${actual.t}, was ${expected.t}`];
  }
  if (expected.t === "array" && actual.t === "array") {
    return expected.item === null || actual.item === null
      ? []
      : missingFields(expected.item, actual.item, `${path}[]`);
  }
  if (expected.t === "object" && actual.t === "object") {
    return Object.entries(expected.fields).flatMap(([field, shape]) => {
      const other = actual.fields[field];
      return other === undefined
        ? [`${path}.${field} is missing`]
        : missingFields(shape, other, `${path}.${field}`);
    });
  }
  return [];
}

/** The `ok` of a `Result`-shaped answer, if it is one. */
function branchOf(shape: Shape): string {
  if (shape.t !== "object") {
    return "value";
  }
  const ok = shape.fields["ok"];
  return ok === undefined ? "value" : `ok:${JSON.stringify(ok)}`;
}

const recorded: RecordedCall[] = [];
let recording = false;
let installed = false;

/** Wraps every class's methods, once: records while `recording`. */
function install(): void {
  if (installed) {
    return;
  }
  installed = true;
  for (const [binding, cls] of Object.entries(CLASSES)) {
    const leaf = cls.prototype as Record<string, unknown>;
    for (const method of methodsOf(cls)) {
      const original = leaf[method] as (...args: unknown[]) => unknown;
      leaf[method] = function (
        this: { ctx?: DurableObjectState },
        ...args: unknown[]
      ): unknown {
        const outer = recording && fromOutside();
        const result = original.apply(this, args);
        if (!outer) {
          return result;
        }
        let encoded: Encoded[];
        try {
          encoded = args.map((arg) => encode(arg));
        } catch {
          return result;
        }
        const id = this.ctx?.id.toString() ?? "";
        const step = Steps.current;
        const save = (outcome: Outcome) =>
          recorded.push({ binding, id, method, args: encoded, outcome, step });
        if (result instanceof Promise) {
          return result.then(
            (value: unknown) => {
              save({ kind: "value", shape: shapeOf(value) });
              return value;
            },
            (error: unknown) => {
              save({ kind: "threw", message: String(error) });
              throw error;
            },
          );
        }
        save({ kind: "value", shape: shapeOf(result) });
        return result;
      };
    }
  }
}

/** Starts recording calls into the objects from outside them. */
export function recordCalls(): void {
  install();
  recording = true;
}

/** Stops, and answers what was recorded. */
export function recordedCalls(): RecordedCall[] {
  recording = false;
  return [...recorded];
}

/** What replaying another release's calls found. */
export interface ReplayReport {
  readonly calls: number;
  /** Methods the other release called that this one lacks. */
  readonly lacking: readonly string[];
  /** Calls this release threw on where the other's objects answered. */
  readonly threw: readonly string[];
  /** Answers missing what the other release's answer had. */
  readonly drifted: readonly string[];
}

/** One replayed call's outcome; null where this release lacks the method. */
export type Replayed = Outcome | null;

/**
 * Replays `calls` against this release's objects, in order, on the
 * storage as it is: the same arguments to the same objects (by id),
 * through the runtime's RPC. Each call is replayed once (most are
 * idempotent: a replay; the rest find their work done). No alarm does
 * anything meanwhile: one a call arms is due at once, and how far it got
 * before the next call would differ between two replays of the same code.
 */
export async function replayOutcomes(
  calls: readonly RecordedCall[],
): Promise<Replayed[]> {
  const resume = pauseAlarms();
  try {
    return await replayInOrder(calls);
  } finally {
    resume();
  }
}

/** Makes every class's alarm do nothing, until the answer is called. */
function pauseAlarms(): () => void {
  const paused = Object.values(CLASSES).map(({ prototype }) => ({
    prototype,
    own: Object.getOwnPropertyDescriptor(prototype, "alarm"),
  }));
  for (const { prototype } of paused) {
    Object.defineProperty(prototype, "alarm", {
      configurable: true,
      writable: true,
      value: () => Promise.resolve(),
    });
  }
  return () => {
    for (const { prototype, own } of paused) {
      if (own === undefined) {
        Reflect.deleteProperty(prototype, "alarm");
      } else {
        Object.defineProperty(prototype, "alarm", own);
      }
    }
  };
}

async function replayInOrder(
  calls: readonly RecordedCall[],
): Promise<Replayed[]> {
  const mine = methodTable();
  const outcomes: Replayed[] = [];
  for (const call of calls) {
    const ns = (env as unknown as Record<string, DurableObjectNamespace>)[
      call.binding
    ];
    if (ns === undefined || !(mine[call.binding] ?? []).includes(call.method)) {
      outcomes.push(null);
      continue;
    }
    const stub = ns.get(ns.idFromString(call.id)) as unknown as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
    try {
      // semguard: -typescript/no-await-in-loop -- the calls replay in the order they were made
      const value = await stub[call.method]?.(...call.args.map(decode));
      outcomes.push({ kind: "value", shape: shapeOf(value) });
    } catch (error) {
      outcomes.push({ kind: "threw", message: String(error) });
    }
  }
  return outcomes;
}

/**
 * Compares the other release's replay of its own calls (`theirs`, on the
 * storage it handed over, before anything else ran on it) with this
 * release's replay of the same calls on the same storage (`mine`): both
 * start from the same state, so a difference is the code's, not the
 * data's. A method this release lacks, a call it throws on where the
 * other answered, and a field the other's answer had and this one's
 * lacks (on the same branch of a `Result`) are reported.
 */
export function compareReplays(
  calls: readonly RecordedCall[],
  theirs: readonly Replayed[],
  mine: readonly Replayed[],
): ReplayReport {
  const lacking = new Set<string>();
  const threw = new Set<string>();
  const drifted = new Set<string>();
  calls.forEach((call, index) => {
    const label = `${call.binding}.${call.method}`;
    const expected = theirs[index] ?? call.outcome;
    const actual = mine[index] ?? null;
    if (actual === null) {
      lacking.add(label);
    } else if (actual.kind === "threw" && expected.kind === "value") {
      threw.add(`${label} (${call.step || "no step"}): ${actual.message}`);
    } else if (
      actual.kind === "value" &&
      expected.kind === "value" &&
      branchOf(actual.shape) === branchOf(expected.shape)
    ) {
      for (const field of missingFields(expected.shape, actual.shape)) {
        drifted.add(`${label}: ${field}`);
      }
    }
  });
  return {
    calls: calls.length,
    lacking: [...lacking].sort(),
    threw: [...threw].sort(),
    drifted: [...drifted].sort(),
  };
}

/** One method of this release the other lacks, and who called it. */
export interface MissingMethod {
  readonly method: string;
  /** The workload's steps that called it from outside the object. */
  readonly steps: readonly string[];
}

const refusedSteps = new Map<string, Set<string>>();

/**
 * Makes the methods in `lacking` (by binding) refuse calls from outside
 * the object, as an object of the other release would: this release's
 * own calls inside an object still reach them.
 */
export function emulateMissing(
  lacking: Readonly<Record<string, readonly string[]>>,
): void {
  for (const [binding, methods] of Object.entries(lacking)) {
    const cls = CLASSES[binding];
    if (cls === undefined) {
      continue;
    }
    const leaf = cls.prototype as Record<string, unknown>;
    for (const method of methods) {
      const original = leaf[method] as (...args: unknown[]) => unknown;
      const label = `${binding}.${method}`;
      leaf[method] = function (this: unknown, ...args: unknown[]): unknown {
        if (fromOutside()) {
          const steps = refusedSteps.get(label) ?? new Set<string>();
          steps.add(Steps.current || "an alarm or a background task");
          refusedSteps.set(label, steps);
          throw new TypeError(
            `The RPC receiver does not implement the method "${method}".`,
          );
        }
        return original.apply(this, args);
      };
    }
  }
}

/** The emulated methods that were called, and by which steps. */
export function refusedCalls(): MissingMethod[] {
  return [...refusedSteps].map(([method, steps]) => ({
    method,
    steps: [...steps].sort(),
  }));
}
