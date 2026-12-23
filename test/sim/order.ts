/**
 * The order in which a simulated world's concurrent work takes effect.
 *
 * How long a call really takes is the machine's and the runtime's to say,
 * never the seed's, so nothing a seed's run shows may depend on it. Calls
 * made at once (a Promise.all over shards) run as the runtime likes; what
 * they share is put in order here:
 *
 *   short timers    fire next due first, and only once no call into an
 *                   object is at work: what runs beside a sleep reads the
 *                   clock before it moves
 *   faults          strike in the order the calls were made, as the retries
 *                   after them draw their delays from one stream
 *   aborts          cut a call at a place, not after a delay (`runCut`)
 *   leftovers       what outlives a request or an alarm ends before the next
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { Budget, Coordinator, Directory, Shard } from "../../src/index";

export type Kind = "shard" | "directory" | "coordinator" | "budget";

export const KINDS: readonly Kind[] = [
  "coordinator",
  "shard",
  "directory",
  "budget",
];

/** The classes behind each kind, whose methods `wrapObjects` wraps. */
const CLASSES: Readonly<Record<Kind, { prototype: object }>> = {
  shard: Shard,
  directory: Directory,
  coordinator: Coordinator,
  budget: Budget,
};

/** The method of an object that a call is for. */
export interface Callee {
  readonly kind: Kind;
  readonly name: string;
  readonly method: string;
}

/** Where a call that its object will not survive is cut (`runCut`). */
interface Cut {
  readonly when: CutWhen;
  /** The call got to its place, and is held there until the abort. */
  reached: boolean;
  /** Calls it made to other objects that are not answered yet. */
  inFlight: number;
}

/** Before the object's first call to another is sent, or once answered. */
export type CutWhen = "before" | "after";

/** One call into an object, from when it is sent until it is answered. */
interface Running extends Callee {
  readonly cut: Cut | null;
  /** The object runs it: what it calls from then on is this call's. */
  claimed: boolean;
  /** The timers and calls to other objects it waits for. */
  waitsFor: number;
  /** The call, or the alarm, of an object that made it, if one did. */
  readonly caller: Running | undefined;
  /** The object that made it was aborted: its answer goes nowhere. */
  orphaned: boolean;
}

/** A short timer, waiting for its turn on the virtual clock. */
interface Timer {
  readonly id: number;
  /** When it is due, in virtual time. */
  readonly due: number;
  /** The call that set it, if an object's call did. */
  readonly setBy: Running | undefined;
  /** Times it looked whether it is its turn. */
  polls: number;
}

/**
 * The most turns of the event loop a short timer waits for its turn: a call
 * at work may itself be waiting for that timer in a way nothing here sees
 * (queued behind the object that sleeps, or joined to its read).
 */
const BUSY_TURNS = 250;

/** Turns without a call at work before a timer fires: answers on their way. */
const QUIET_TURNS = 3;

/** Turns an earlier timer may not look before it is taken for dead. */
const DEAD_POLLS = 10;

/** Turns with nothing done after which what is left never will be. */
const IDLE_TURNS = 40;

/** The runtime's setTimeout, as it was before any world replaced it. */
const runtimeSetTimeout = globalThis.setTimeout;

/** A turn of the event loop, in real time. */
function turn(): Promise<void> {
  return new Promise((resolve) => {
    runtimeSetTimeout(resolve, 0);
  });
}

/** The call the running code belongs to, inside an object. */
const currentCall = new AsyncLocalStorage<Running>();

export class Order {
  /** The calls into objects that are not answered yet. */
  private readonly running = new Set<Running>();
  /** Short timers not yet fired or cleared, by id. */
  private readonly timers = new Map<number, Timer>();
  private timerId = 0;
  /** What a later timer last saw of an earlier one (`isNext`). */
  private readonly seenPolls = new WeakMap<
    Timer,
    { readonly polls: number; readonly by: Timer; times: number }
  >();
  /** Calls a fault strikes, not failed yet, in the order they were made. */
  private readonly struck = new Set<{ caller: Running | undefined }>();
  /** Aborts under way, and struck calls waiting to give their outcome. */
  private faulting = 0;
  /** Calls started and answered, and timers fired. */
  private events = 0;

  /** `sequential`: one step at a time, each waited out before the next. */
  constructor(private readonly sequential: boolean) {}

  /**
   * Has every object say which call it runs, for as long as it runs it.
   * Answers what undoes it.
   */
  wrapObjects(): () => void {
    const undo = KINDS.flatMap((kind) =>
      methodsOf(CLASSES[kind].prototype).map(([method, original]) =>
        this.wrap(kind, method, original),
      ),
    );
    return () => {
      for (const each of undo) {
        each();
      }
      this.timers.clear();
    };
  }

  private wrap(kind: Kind, method: string, original: Method): () => void {
    const { prototype } = CLASSES[kind];
    const own = Object.getOwnPropertyDescriptor(prototype, method);
    const claim = (name: string | undefined): Running | undefined =>
      [...this.running].find(
        (call) =>
          !call.claimed &&
          call.method === method &&
          call.kind === kind &&
          call.name === name,
      );
    Object.defineProperty(prototype, method, {
      configurable: true,
      writable: true,
      value(this: { ctx?: DurableObjectState }, ...args: unknown[]) {
        const name = this.ctx?.id.name;
        const call = claim(name) ?? alarmOf({ kind, name, method });
        if (call === undefined) {
          return original.apply(this, args);
        }
        call.claimed = true;
        return currentCall.run(call, () => original.apply(this, args));
      },
    });
    return () => {
      if (own === undefined) {
        Reflect.deleteProperty(prototype, method);
      } else {
        Object.defineProperty(prototype, method, own);
      }
    };
  }

  /**
   * Sets a short timer, due at `due` in virtual time. `fire` runs in the
   * context that set it (a Durable Object's timer in that object), on a
   * later turn of the event loop, when it is its turn.
   */
  setTimer(due: number, fire: () => void): number {
    const setBy = currentCall.getStore();
    if (setBy !== undefined) {
      setBy.waitsFor += 1;
    }
    const timer: Timer = { id: ++this.timerId, due, setBy, polls: 0 };
    this.timers.set(timer.id, timer);
    let quiet = 0;
    const poll = (): void => {
      if (!this.timers.has(timer.id)) {
        return; // Cleared.
      }
      timer.polls += 1;
      quiet = this.busy() || !this.isNext(timer) ? 0 : quiet + 1;
      if (quiet < QUIET_TURNS && timer.polls < BUSY_TURNS) {
        runtimeSetTimeout(poll, 0);
        return;
      }
      this.clearTimer(timer.id);
      this.events += 1;
      fire();
    };
    runtimeSetTimeout(poll, 0);
    return timer.id;
  }

  clearTimer(id: number): void {
    const timer = this.timers.get(id);
    this.timers.delete(id);
    if (timer?.setBy !== undefined) {
      timer.setBy.waitsFor -= 1;
    }
  }

  /**
   * Whether `timer` is the next due (the first set, of two due at once).
   * One that stopped looking was set by an object aborted since: it never
   * fires, and is forgotten.
   */
  private isNext(timer: Timer): boolean {
    for (const other of this.timers.values()) {
      const earlier =
        other.due < timer.due ||
        (other.due === timer.due && other.id < timer.id);
      if (earlier && !this.isDead(other, timer)) {
        return false;
      }
    }
    return true;
  }

  /** Whether `timer` did not look while `by` did, many times. */
  private isDead(timer: Timer, by: Timer): boolean {
    const seen = this.seenPolls.get(timer);
    if (seen === undefined || seen.polls !== timer.polls) {
      this.seenPolls.set(timer, { polls: timer.polls, by, times: 1 });
      return false;
    }
    if (seen.by !== by || ++seen.times <= DEAD_POLLS) {
      return false;
    }
    this.timers.delete(timer.id);
    return true;
  }

  /** Whether a call is at work, not waiting for a timer or another call. */
  private busy(): boolean {
    return (
      this.faulting > 0 ||
      [...this.running].some((call) => call.waitsFor === 0 && !call.orphaned)
    );
  }

  /** Makes a call into an object, on record as running until it answers. */
  run<T>(callee: Callee, invoke: () => Promise<T>): Promise<T> {
    return this.record(callee, null, invoke);
  }

  private async record<T>(
    callee: Callee,
    cut: Cut | null,
    invoke: () => Promise<T>,
  ): Promise<T> {
    const running: Running = {
      ...callee,
      cut,
      claimed: false,
      waitsFor: 0,
      caller: currentCall.getStore(),
      orphaned: false,
    };
    this.running.add(running);
    this.events += 1;
    try {
      return await invoke();
    } finally {
      this.running.delete(running);
      this.events += 1;
    }
  }

  /**
   * Sends a call on behalf of the one the running code belongs to, which
   * waits for it meanwhile; one that is being cut may never send it, or
   * never learn the answer.
   */
  async sendFromHere(send: () => Promise<unknown>): Promise<unknown> {
    const caller = currentCall.getStore();
    if (caller === undefined) {
      return send();
    }
    caller.waitsFor += 1;
    try {
      return await (caller.cut === null
        ? send()
        : sendFromCut(caller.cut, send));
    } finally {
      caller.waitsFor -= 1;
    }
  }

  /**
   * Makes a call and stops it at its first call to another object: before
   * that is sent, or once it (and any sent beside it) was answered. One
   * that makes none runs to its end. `settled` says whether it did; if
   * not, it stays where it is until the object is aborted.
   */
  async runCut(
    callee: Callee,
    when: CutWhen,
    invoke: () => Promise<unknown>,
  ): Promise<{ settled: boolean; call: Promise<unknown> }> {
    const cut: Cut = { when, reached: false, inFlight: 0 };
    let settled = false;
    const settle = (): void => {
      settled = true;
    };
    const call = this.record(callee, cut, invoke);
    void call.then(settle, settle);
    while (!settled && !(cut.reached && cut.inFlight === 0)) {
      // semguard: -typescript/no-await-in-loop -- until the call is where it is to be cut
      await turn();
    }
    return { settled, call };
  }

  /**
   * Runs an abort of an object: until it is done, no timer fires. The
   * calls the object had out are orphaned by it (one of them may have led
   * to the abort, by calling back): what waited for their answers is gone,
   * so they stay on record for good, and nothing may wait for them.
   */
  async aborting(
    object: Pick<Callee, "kind" | "name">,
    abort: () => Promise<void>,
  ): Promise<void> {
    this.faulting += 1;
    try {
      await abort();
    } finally {
      for (const call of this.running) {
        const { caller } = call;
        call.orphaned ||=
          caller?.kind === object.kind && caller.name === object.name;
      }
      this.faulting -= 1;
    }
  }

  /**
   * Gives the outcome of a call that a fault strikes only once those struck
   * before it, among the calls its caller has out at once, gave theirs.
   */
  async inOrder<T>(call: () => Promise<T>): Promise<T> {
    if (!this.sequential) {
      return call();
    }
    const struck = { caller: currentCall.getStore() };
    this.struck.add(struck);
    try {
      return await call();
    } finally {
      this.faulting += 1;
      for (let turns = 0; turns < BUSY_TURNS; turns++) {
        const first = [...this.struck].find((s) => s.caller === struck.caller);
        if (first === struck) {
          break;
        }
        // semguard: -typescript/no-await-in-loop -- until the calls before it failed
        await turn();
      }
      // A turn for the one before to draw its delay.
      await turn();
      this.struck.delete(struck);
      this.faulting -= 1;
    }
  }

  /**
   * Waits, in a sequential run, for work that outlived the request or the
   * alarm that started it: a Promise.all answers at its first failure, and
   * the calls beside that one go on. A timer that never fires was set by an
   * object aborted since: it is forgotten, and so is a call such an object
   * made.
   */
  async leftovers(): Promise<void> {
    if (!this.sequential) {
      return;
    }
    let idle = 0;
    let seen = this.events;
    while (idle < (this.nothingLeft() ? QUIET_TURNS : IDLE_TURNS)) {
      // semguard: -typescript/no-await-in-loop -- turn by turn, until nothing is left
      await turn();
      idle = this.busy() || this.events !== seen ? 0 : idle + 1;
      seen = this.events;
    }
    this.timers.clear();
    for (const call of this.running) {
      if (call.orphaned) {
        this.running.delete(call);
      }
    }
  }

  private nothingLeft(): boolean {
    return this.running.size + this.timers.size + this.struck.size === 0;
  }
}

/** Sends a call for one that is to be cut, as `Order.runCut` says. */
async function sendFromCut(
  cut: Cut,
  send: () => Promise<unknown>,
): Promise<never> {
  if (cut.when === "after") {
    cut.inFlight += 1;
    await send().catch(() => undefined);
    cut.inFlight -= 1;
  }
  cut.reached = true;
  // Never answered: the abort ends the caller.
  return new Promise<never>(() => undefined);
}

/**
 * The alarm an object starts, which no call into it is on record for, so
 * that the calls it makes have a caller; undefined for any other method.
 */
function alarmOf(callee: {
  kind: Kind;
  name: string | undefined;
  method: string;
}): Running | undefined {
  const { kind, name, method } = callee;
  if (method !== "alarm" || name === undefined) {
    return undefined;
  }
  return {
    kind,
    name,
    method,
    cut: null,
    claimed: true,
    waitsFor: 0,
    caller: undefined,
    orphaned: false,
  };
}

type Method = (...args: unknown[]) => unknown;

/** Every method a class answers, its own and inherited, by name. */
function methodsOf(prototype: object): [string, Method][] {
  const methods = new Map<string, Method>();
  for (
    let proto: object = prototype;
    proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const value = Object.getOwnPropertyDescriptor(proto, name)?.value;
      if (
        name !== "constructor" &&
        typeof value === "function" &&
        !methods.has(name)
      ) {
        methods.set(name, value);
      }
    }
  }
  return [...methods];
}
