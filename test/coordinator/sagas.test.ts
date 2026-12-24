/**
 * The saga engine (src/coordinator/sagas.ts) under faults: its shard calls
 * made through test/support/chaos.ts's chaotic namespace. A step whose
 * answer is lost stays in doubt and is resolved by sending the same
 * request again, never applied twice; nothing is compensated while a step
 * is in doubt; an eviction (a new engine over the same storage) picks up
 * where the stored state says; duplicated and dropped calls leave every
 * saga completed or compensated, with the keys to match.
 * specs/saga.spock models the protocol.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { coordinatorStub } from "../../src/cluster/residency";
import { clearConfigCache, DEFAULT_CONFIG } from "../../src/core/config";
import {
  CLIENT_RECORD_PREFIX,
  secretFingerprint,
} from "../../src/core/credentials";
import {
  MAX_OPEN_SAGAS_PER_CLIENT,
  MAX_SAGA_ATTEMPTS,
  SAGA_RESEND_LIMIT_MS,
  SAGA_RETENTION_MS,
  SagaEngine,
  type SagaStepPlan,
  type SagaSubmission,
  type SagaView,
} from "../../src/coordinator/sagas";
import {
  chaoticNamespace,
  newChaosStats,
  type ChaosStats,
} from "../support/chaos";
import { collectGarbage, VERSION_RETENTION_MS } from "../../src/kv/kv";
import type { Shard } from "../../src/shard/shard";
import { slotOf } from "../../src/slots/partition";
import { runtimeNow } from "../support/clock";
import type { Result } from "../../src/core/errors";
import type { KvTxnOutcome } from "../../src/coordinator/kv-commits";
import { liveGrant } from "../support/client-records";
import { logRef } from "../../src/core/log";
import { call, envWith, unique } from "../support/helpers";

/** Fault rates a test changes as it goes. */
interface Rates {
  dropRequest: number;
  dropResponse: number;
  duplicate: number;
  overloaded: number;
}

function noFaults(): Rates {
  return { dropRequest: 0, dropResponse: 0, duplicate: 0, overloaded: 0 };
}

/** A small seeded generator, so that a failure can be replayed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/**
 * An environment whose shard calls go through the chaotic namespace:
 * only `commitKeys` (each step's and compensation's commit), or all.
 */
function chaosEnv(
  rates: Rates,
  random: () => number,
  stats: ChaosStats,
  only?: string,
): Cloudflare.Env {
  const chaotic = chaoticNamespace(env.SHARD, rates, random, stats);
  if (only === undefined) {
    return { ...env, SHARD: chaotic };
  }
  const shard = new Proxy(env.SHARD, {
    get(target, property) {
      if (property !== "getByName") {
        return Reflect.get(target, property) as unknown;
      }
      return (name: string) => {
        const plain = target.getByName(name);
        const faulty = chaotic.getByName(name);
        return new Proxy(plain, {
          get(stub, method) {
            if (typeof method !== "string") {
              return Reflect.get(stub, method) as unknown;
            }
            const from = (method === only ? faulty : stub) as unknown as Record<
              string,
              (...args: unknown[]) => Promise<unknown>
            >;
            return (...args: unknown[]) => from[method]?.(...args);
          },
        });
      };
    },
  });
  return { ...env, SHARD: shard };
}

const POOL = 7;

function poolStub() {
  return coordinatorStub(env, `pool#${POOL}`);
}

function kvStep(
  writes: readonly { key: string; value: string | null }[],
): SagaStepPlan {
  return {
    action: {
      kind: "kv",
      reads: [],
      writes: writes.map((write) => ({ ...write, ttlMs: null })),
    },
    compensation: { kind: "restore" },
  };
}

function submission(steps: readonly SagaStepPlan[]): SagaSubmission {
  return {
    client: "default",
    idempotencyKey: unique("ik"),
    fingerprint: unique("fp"),
    ttlMs: 3_600_000,
    steps,
    credential: {
      clientCreatedAt: null,
      tokenId: null,
      grantId: null,
    },
    facts: {
      route: "/sagas",
      method: "POST",
      requestId: "test",
      clientRequestId: null,
      idempotencyKeyRef: null,
      auth: "api-token",
      tokenId: null,
      grantId: null,
      keys: null,
    },
    reservations: [],
  };
}

/**
 * Runs `work` with a fresh engine (as after an eviction: nothing in
 * memory) over the pool object's storage, its shard calls in `faulty`.
 */
async function withEngine<T>(
  faulty: Cloudflare.Env,
  work: (engine: SagaEngine) => Promise<T>,
  runKv: () => Promise<Result<KvTxnOutcome>> = () =>
    Promise.reject(new Error("single-slot steps only")),
): Promise<T> {
  const stub = poolStub();
  return runInDurableObject(stub, async (_instance, state) => {
    const engine = new SagaEngine(state.storage, faulty, () => POOL, runKv, {
      run: () => Promise.reject(new Error("no transfers")),
      propose: () => Promise.reject(new Error("no transfers")),
      status: () => Promise.reject(new Error("no transfers")),
    });
    return work(engine);
  });
}

async function view(id: string): Promise<SagaView> {
  const found = await poolStub().sagaForReview(id);
  if (found === null) {
    throw new Error("the saga is gone");
  }
  return found;
}

async function read(
  key: string,
): Promise<{ value: string; version: number } | null> {
  const response = await call(`/kv/${encodeURIComponent(key)}`);
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  expect(response.status).toBe(200);
  return {
    value: await response.text(),
    version: Number(response.headers.get("etag")?.replaceAll('"', "")),
  };
}

async function put(key: string, value: string): Promise<void> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: value,
  });
  expect(response.status).toBeLessThan(300);
  await response.body?.cancel();
}

describe("a step in doubt", () => {
  it("is resolved by its idempotency record after its answer is lost, and applied once", async () => {
    const tag = unique("doubt");
    const [a, b] = [`{${tag}}:a`, `{${tag}}:b`];
    const rates = noFaults();
    const stats = newChaosStats();
    const faulty = chaosEnv(rates, () => 0, stats, "commitKeys");
    const id = await withEngine(faulty, async (engine) => {
      const started = engine.submit(
        submission([
          kvStep([{ key: a, value: "one" }]),
          kvStep([{ key: b, value: "two" }]),
        ]),
        "test",
      );
      // Every answer of the first commit is lost, its retries' too.
      rates.dropResponse = 1;
      await engine.drive(started.id, "test");
      return started.id;
    });
    expect(stats.droppedResponses).toBeGreaterThan(0);
    const inDoubt = await view(id);
    expect(inDoubt.state).toBe("running");
    expect(inDoubt.steps[0]?.state).toBe("running");
    expect(inDoubt.steps[1]?.state).toBe("pending");
    // It landed: the shard did the work, the answer was lost.
    const landed = await read(a);
    expect(landed?.value).toBe("one");

    // Evicted; the alarm's run sends the same commit again.
    rates.dropResponse = 0;
    await withEngine(faulty, (engine) => engine.drive(id, "recovery"));
    const done = await view(id);
    expect(done.state).toBe("completed");
    expect(done.steps[0]?.versions?.[a]).toBe(landed?.version);
    // Applied once: the version the first send wrote is still the key's.
    expect((await read(a))?.version).toBe(landed?.version);
    expect((await read(b))?.value).toBe("two");
  });

  it("holds the compensations, after a cancel, until it is answered", async () => {
    const tag = unique("hold");
    const [a, b, c] = [`{${tag}}:a`, `{${tag}}x:b`, `{${tag}}y:c`];
    await put(a, "a0");
    const rates = noFaults();
    rates.dropResponse = 0.5;
    const stats = newChaosStats();
    // The first commit is answered; every later answer is lost.
    let answered = 1;
    const random = (): number => (answered-- > 0 ? 0.99 : 0);
    const faulty = chaosEnv(rates, random, stats, "commitKeys");
    const id = await withEngine(faulty, async (engine) => {
      const started = engine.submit(
        submission([
          kvStep([{ key: a, value: "a1" }]),
          kvStep([{ key: b, value: "b1" }]),
          kvStep([{ key: c, value: "c1" }]),
        ]),
        "test",
      );
      await engine.drive(started.id, "test");
      expect(engine.cancel(started.id, null, "agent")).toBe(true);
      await engine.drive(started.id, "test");
      return started.id;
    });
    const held = await view(id);
    // Cancelled, and nothing compensated: the second step is in doubt.
    expect(held).toMatchObject({ cancel: "agent", state: "running" });
    expect(held.steps.map((step) => step.state)).toEqual([
      "done",
      "running",
      "pending",
    ]);
    expect((await read(a))?.value).toBe("a1");
    expect((await read(b))?.value).toBe("b1");

    // Evicted; the answer comes on the next run: applied, so both are
    // compensated, newest first, and the third never runs.
    rates.dropResponse = 0;
    await withEngine(faulty, (engine) => engine.drive(id, "recovery"));
    const undone = await view(id);
    expect(undone.state).toBe("compensated");
    expect(undone.steps.map((step) => step.state)).toEqual([
      "compensated",
      "compensated",
      "skipped",
    ]);
    expect((await read(a))?.value).toBe("a0");
    expect(await read(b)).toBeNull();
    expect(await read(c)).toBeNull();
  });
});

describe("a step in doubt for too long, or refused on a resend", () => {
  /** A step with its own conditions and compensation: no implicit ones. */
  function guarded(key: string, value: string): SagaStepPlan {
    return {
      action: {
        kind: "kv",
        reads: [{ key, version: null }],
        writes: [{ key, value, ttlMs: null }],
      },
      compensation: {
        kind: "kv",
        reads: [],
        writes: [{ key, value: null, ttlMs: null }],
      },
    };
  }

  function unconditioned(key: string, value: string): SagaStepPlan {
    return {
      action: { kind: "kv", reads: [], writes: [{ key, value, ttlMs: null }] },
      compensation: {
        kind: "kv",
        reads: [],
        writes: [{ key, value: null, ttlMs: null }],
      },
    };
  }

  it("is not sent again once its idempotency record may be gone: stuck in doubt", async () => {
    const key = `{${unique("late")}}:k`;
    const rates = noFaults();
    const stats = newChaosStats();
    const faulty = chaosEnv(rates, () => 0, stats, "commitKeys");
    const id = await withEngine(faulty, async (engine) => {
      const started = engine.submit(
        submission([unconditioned(key, "mine")]),
        "test",
      );
      rates.dropResponse = 1;
      await engine.drive(started.id, "test");
      return started.id;
    });
    expect((await view(id)).steps[0]?.state).toBe("running");
    // Someone else writes the key; the step was sent a day ago.
    await put(key, "theirs");
    await runInDurableObject(poolStub(), (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE saga_steps SET sent = json_set(sent, '$.sentAt', ?)
         WHERE saga_id = ?`,
        runtimeNow() - SAGA_RESEND_LIMIT_MS,
        id,
      );
    });
    rates.dropResponse = 0;
    await withEngine(faulty, (engine) => engine.drive(id, "recovery"));
    const stuck = await view(id);
    expect(stuck).toMatchObject({ state: "stuck", stuckReason: "in_doubt" });
    expect(stuck.steps[0]?.state).toBe("running");
    // Not sent again: their write stands.
    expect((await read(key))?.value).toBe("theirs");
  });

  it("is stuck in doubt, not failed, when a commit across slots was decided but its parts' records are gone", async () => {
    const tag = unique("np");
    const first = `{${tag}}:a`;
    const [b, c] = [`{${tag}-b}:b`, `{${tag}-c}:c`];
    const id = await withEngine(
      env,
      async (engine) => {
        const started = engine.submit(
          submission([
            kvStep([{ key: first, value: "one" }]),
            kvStep([
              { key: b, value: "two" },
              { key: c, value: "two" },
            ]),
          ]),
          "test",
        );
        await engine.drive(started.id, "test");
        return started.id;
      },
      // kv-commits' answer for a transaction it decided committed whose
      // parts' prepared rows and records are gone: its writes may be in.
      () =>
        Promise.resolve({
          ok: false,
          error: {
            code: "transaction_not_prepared",
            reason: "committed; the part in slot 1 had no prepared part",
          },
        }),
    );
    const stuck = await view(id);
    // Review: this was "failed", and the first step compensated, though
    // the second's writes may have landed.
    expect(stuck).toMatchObject({ state: "stuck", stuckReason: "in_doubt" });
    expect(stuck.steps.map((step) => step.state)).toEqual(["done", "running"]);
    expect((await read(first))?.value).toBe("one");
  });

  it("is stuck in doubt, never applied, when a commit across slots answers some parts unconfirmed", async () => {
    const tag = unique("inc");
    const [b, c] = [`{${tag}-b}:b`, `{${tag}-c}:c`];
    const id = await withEngine(
      env,
      async (engine) => {
        const started = engine.submit(
          submission([
            kvStep([
              { key: b, value: "two" },
              { key: c, value: "two" },
            ]),
          ]),
          "test",
        );
        await engine.drive(started.id, "test");
        return started.id;
      },
      // kv-commits' answer for a commit decided, one part's record gone:
      // that slot has no sequence, and its writes are not confirmed.
      () =>
        Promise.resolve({
          ok: true,
          value: {
            sequences: {},
            replayed: false,
            incomplete: {
              code: "transaction_not_prepared",
              reason: "committed; the part in slot 1 had no record left",
            },
          },
        }),
    );
    const stuck = await view(id);
    // It was "applied", with null versions and nothing to compensate.
    expect(stuck).toMatchObject({ state: "stuck", stuckReason: "in_doubt" });
    expect(stuck.steps[0]).toMatchObject({
      state: "running",
      error: { code: "transaction_not_prepared" },
    });
  });

  it("is stuck in doubt, not failed, when a resend is refused on a version; an operator's retry plans it again", async () => {
    const key = `{${unique("conflict")}}:k`;
    const rates = noFaults();
    const stats = newChaosStats();
    const faulty = chaosEnv(rates, () => 0, stats, "commitKeys");
    const id = await withEngine(faulty, async (engine) => {
      const started = engine.submit(submission([guarded(key, "mine")]), "test");
      // Lost before it reached the shard: nothing landed, but the saga
      // cannot know that.
      rates.dropRequest = 1;
      await engine.drive(started.id, "test");
      return started.id;
    });
    expect((await view(id)).steps[0]?.state).toBe("running");
    await put(key, "theirs");
    rates.dropRequest = 0;
    await withEngine(faulty, (engine) => engine.drive(id, "recovery"));
    const stuck = await view(id);
    expect(stuck).toMatchObject({ state: "stuck", stuckReason: "in_doubt" });
    expect(stuck.steps[0]).toMatchObject({
      state: "running",
      error: { code: "transaction_conflict" },
    });
    expect((await read(key))?.value).toBe("theirs");

    // The operator finds the step not applied and retries: planned again,
    // its condition no longer holds, so it fails and nothing is undone.
    await withEngine(faulty, async (engine) => {
      expect(engine.resolve(id, "retry", "checked: not applied")).toBe(true);
      await engine.drive(id, "operator");
    });
    const ended = await view(id);
    expect(ended).toMatchObject({ state: "compensated", stuckReason: null });
    expect(ended.steps[0]?.state).toBe("failed");
    expect((await read(key))?.value).toBe("theirs");
  });
});

describe("a step refused for another transaction's lock", () => {
  it("is planned again later, not failed and compensated", async () => {
    const tag = unique("contended");
    const [first, a, b] = [`{${tag}}:first`, `{${tag}-a}:k`, `{${tag}-b}:k`];
    const id = await withEngine(
      env,
      async (engine) => {
        const started = engine.submit(
          submission([
            kvStep([{ key: first, value: "applied" }]),
            kvStep([
              { key: a, value: "v" },
              { key: b, value: "v" },
            ]),
          ]),
          "test",
        );
        await engine.drive(started.id, "test");
        return started.id;
      },
      // As kv-commits answers a part refused for a lock (kv/txn.ts).
      () =>
        Promise.resolve({
          ok: false,
          error: {
            code: "transaction_conflict",
            reason:
              "contended: key k is held by a transaction being committed; retry shortly",
          },
        }),
    );
    // Review: the step failed on it and the first step was compensated,
    // though no key had changed.
    const waiting = await view(id);
    expect(waiting).toMatchObject({ state: "running", stuckReason: null });
    expect(waiting.steps.map((step) => step.state)).toEqual([
      "done",
      "pending",
    ]);
    expect((await read(first))?.value).toBe("applied");
  });
});

describe("a step held before it was ever sent", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Maintenance mode on or off, as an operator sets it. */
  async function readOnly(on: boolean): Promise<void> {
    const response = await call("/admin/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...DEFAULT_CONFIG, readOnly: on }),
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    clearConfigCache();
  }

  it("runs normally after maintenance mode longer than the resend limit", async () => {
    const key = `{${unique("held")}}:k`;
    await readOnly(true);
    let id: string;
    try {
      id = await withEngine(env, async (engine) => {
        const started = engine.submit(
          // A deadline past the wait below: a saga past its own is
          // stopped, held or not.
          {
            ...submission([kvStep([{ key, value: "v" }])]),
            ttlMs: 3 * 24 * 60 * 60 * 1_000,
          },
          "test",
        );
        await engine.drive(started.id, "test");
        return started.id;
      });
      expect(await view(id)).toMatchObject({
        state: "running",
        waiting: "read_only",
      });
    } finally {
      await readOnly(false);
    }
    // A day later, maintenance over: nothing was ever sent, so nothing is
    // in doubt.
    const later = runtimeNow() + SAGA_RESEND_LIMIT_MS + 60 * 60 * 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    await withEngine(env, (engine) => engine.drive(id, "recovery"));
    vi.restoreAllMocks();
    expect(await view(id)).toMatchObject({
      state: "completed",
      stuckReason: null,
    });
    expect((await read(key))?.value).toBe("v");
  });

  it("counts a value's time to live from when it leaves, not from the hold", async () => {
    const key = `{${unique("held")}}:k`;
    const ttlMs = 60 * 60 * 1_000;
    await readOnly(true);
    let id: string;
    try {
      id = await withEngine(env, async (engine) => {
        const started = engine.submit(
          {
            ...submission([
              {
                action: {
                  kind: "kv",
                  reads: [],
                  writes: [{ key, value: "v", ttlMs }],
                },
                compensation: { kind: "restore" },
              },
            ]),
            ttlMs: 3 * 24 * 60 * 60 * 1_000,
          },
          "test",
        );
        await engine.drive(started.id, "test");
        return started.id;
      });
    } finally {
      await readOnly(false);
    }
    // Held for two hours, longer than the value was to live.
    const later = runtimeNow() + 2 * ttlMs;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    await withEngine(env, (engine) => engine.drive(id, "recovery"));
    expect((await view(id)).state).toBe("completed");
    // Review: it was written already expired, its time counted from the
    // hold's start.
    expect((await read(key))?.value).toBe("v");
    vi.restoreAllMocks();
  });

  it("is not sent after a cancel, though marked running", async () => {
    const tag = unique("held");
    const [first, key] = [`{${tag}}:first`, `{${tag}}:k`];
    const id = await withEngine(env, async (engine) => {
      const started = engine.submit(
        submission([
          kvStep([{ key: first, value: "applied" }]),
          kvStep([{ key, value: "v" }]),
        ]),
        "test",
      );
      // The first step applies; maintenance mode then holds the second,
      // stored and marked running, before it leaves.
      const config = await import("../../src/core/config");
      const load = vi.spyOn(config, "loadConfig");
      let calls = 0;
      load.mockImplementation(() =>
        Promise.resolve({ ...DEFAULT_CONFIG, readOnly: ++calls > 1 }),
      );
      await engine.drive(started.id, "test");
      load.mockRestore();
      return started.id;
    });
    const waiting = await view(id);
    expect(waiting).toMatchObject({ state: "running", waiting: "read_only" });
    expect(waiting.steps.map((step) => step.state)).toEqual([
      "done",
      "running",
    ]);
    // Cancelled while held: the hold lifting must not send it.
    await withEngine(env, async (engine) => {
      expect(engine.cancel(id, null, "agent")).toBe(true);
      await engine.drive(id, "recovery");
    });
    const ended = await view(id);
    expect(ended).toMatchObject({ state: "compensated", cancel: "agent" });
    expect(ended.steps.map((step) => step.state)).toEqual([
      "compensated",
      "skipped",
    ]);
    expect(await read(key)).toBeNull();
    expect(await read(first)).toBeNull();
  });

  it("plans again on a conflict at its first send after a wait", async () => {
    const key = `{${unique("held")}}:k`;
    await readOnly(true);
    let id: string;
    try {
      id = await withEngine(env, async (engine) => {
        const started = engine.submit(
          submission([kvStep([{ key, value: "mine" }])]),
          "test",
        );
        await engine.drive(started.id, "test");
        return started.id;
      });
    } finally {
      await readOnly(false);
    }
    // Written after the step was planned: its first send conflicts, and is
    // planned again on what is there now.
    await put(key, "theirs");
    await withEngine(env, (engine) => engine.drive(id, "recovery"));
    expect(await view(id)).toMatchObject({
      state: "completed",
      stuckReason: null,
    });
    expect((await read(key))?.value).toBe("mine");
  });
});

describe("a step whose keys cannot be read", () => {
  /** The environment with shards that only answer `readKeys`, with `answer`. */
  function readsAnswer(answer: () => Promise<unknown>): Cloudflare.Env {
    return envWith({ SHARD: { getByName: () => ({ readKeys: answer }) } });
  }

  const refuse = (code: string) => () =>
    Promise.resolve({ ok: false, error: { code, reason: "by the test" } });

  it("stays pending and says why, never stuck, and runs once they can be", async () => {
    const key = `{${unique("unread")}}:k`;
    const id = await withEngine(
      readsAnswer(refuse("unavailable")),
      async (engine) => {
        const started = engine.submit(
          submission([kvStep([{ key, value: "v" }])]),
          "test",
        );
        for (let run = 0; run < MAX_SAGA_ATTEMPTS + 1; run++) {
          // semguard: -typescript/no-await-in-loop -- one run after the other, as the alarm's are
          await engine.drive(started.id, "test");
        }
        return started.id;
      },
    );
    const waiting = await view(id);
    expect(waiting).toMatchObject({ state: "running", attempts: 0 });
    expect(waiting.steps[0]).toMatchObject({
      state: "pending",
      error: { code: "unavailable" },
    });
    await withEngine(env, (engine) => engine.drive(id, "recovery"));
    const ended = await view(id);
    expect(ended.state).toBe("completed");
    expect(ended.steps[0]?.error).toBeUndefined();
  });

  it("fails at once, and the saga compensates, when the refusal is final", async () => {
    const id = await withEngine(
      readsAnswer(refuse("keys_not_colocated")),
      async (engine) => {
        const started = engine.submit(
          submission([kvStep([{ key: `{${unique("no")}}:k`, value: "v" }])]),
          "test",
        );
        await engine.drive(started.id, "test");
        return started.id;
      },
    );
    expect(await view(id)).toMatchObject({
      state: "compensated",
      failure: { step: 0, code: "keys_not_colocated" },
    });
  });
});

describe("limits", () => {
  it("holds at most MAX_OPEN_SAGAS_PER_CLIENT sagas not yet ended per client", async () => {
    const client = unique("many").toLowerCase();
    const refused = await withEngine(env, async (engine) => {
      for (let n = 0; n < MAX_OPEN_SAGAS_PER_CLIENT; n++) {
        engine.submit(
          {
            ...submission([kvStep([{ key: `{${client}}:${n}`, value: "v" }])]),
            client,
          },
          "test",
        );
      }
      try {
        engine.submit(
          {
            ...submission([kvStep([{ key: `{${client}}:x`, value: "v" }])]),
            client,
          },
          "test",
        );
        return null;
      } catch (error) {
        return error;
      }
    });
    expect(refused).toMatchObject({ code: "rate_limited" });
  });
});

describe("a deadline, a large value, retention and a deleted client", () => {
  /** Starts a two-step saga whose first step's answer is lost: in doubt. */
  async function firstStepInDoubt(
    a: string,
    b: string,
    faulty: Cloudflare.Env,
    rates: Rates,
    client = "default",
    clientCreatedAt: number | null = null,
  ): Promise<string> {
    return withEngine(faulty, async (engine) => {
      const base = submission([
        kvStep([{ key: a, value: "one" }]),
        kvStep([{ key: b, value: "two" }]),
      ]);
      const started = engine.submit(
        {
          ...base,
          client,
          credential: { ...base.credential, clientCreatedAt },
        },
        "test",
      );
      rates.dropResponse = 1;
      await engine.drive(started.id, "test");
      rates.dropResponse = 0;
      return started.id;
    });
  }

  it("compensates the steps applied once its deadline has passed, and runs no more", async () => {
    const tag = unique("deadline");
    const [a, b] = [`{${tag}}:a`, `{${tag}}:b`];
    const rates = noFaults();
    const faulty = chaosEnv(rates, () => 0, newChaosStats(), "commitKeys");
    const id = await firstStepInDoubt(a, b, faulty, rates);
    expect((await read(a))?.value).toBe("one");
    await runInDurableObject(poolStub(), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE sagas SET expires_at = ? WHERE id = ?",
        runtimeNow() - 1,
        id,
      );
    });
    await withEngine(faulty, (engine) => engine.drive(id, "recovery"));
    const ended = await view(id);
    expect(ended).toMatchObject({ state: "compensated", cancel: "expired" });
    expect(ended.steps.map((step) => step.state)).toEqual([
      "compensated",
      "skipped",
    ]);
    // The step in doubt was resolved, then put back; the next never ran.
    expect(await read(a)).toBeNull();
    expect(await read(b)).toBeNull();
  });

  it("refuses a step restored by default over a large value, and writes nothing", async () => {
    const key = `{${unique("large")}}:k`;
    const large = "L".repeat(70 * 1024);
    await put(key, large);
    const id = await withEngine(env, async (engine) => {
      const started = engine.submit(
        submission([kvStep([{ key, value: "small" }])]),
        "test",
      );
      await engine.drive(started.id, "test");
      return started.id;
    });
    const ended = await view(id);
    expect(ended.state).toBe("compensated");
    expect(ended.failure).toMatchObject({ step: 0, code: "invalid_request" });
    expect(ended.failure?.reason).toContain("large value");
    expect((await read(key))?.value).toBe(large);
  });

  it("keeps an ended saga SAGA_RETENTION_MS, then deletes it", async () => {
    const key = `{${unique("kept")}}:k`;
    const id = await withEngine(env, async (engine) => {
      const started = engine.submit(
        submission([kvStep([{ key, value: "v" }])]),
        "test",
      );
      await engine.drive(started.id, "test");
      return started.id;
    });
    const ended = await view(id);
    expect(ended.state).toBe("completed");
    const finishedAt = ended.finishedAt ?? 0;
    expect(finishedAt).toBeGreaterThan(0);
    await withEngine(env, async (engine) => {
      // Its unused budget is given back first; kept until the time is up.
      await engine.recover(id, finishedAt + SAGA_RETENTION_MS - 1);
      await engine.recover(id, finishedAt + SAGA_RETENTION_MS - 1);
    });
    expect((await view(id)).state).toBe("completed");
    await withEngine(env, (engine) =>
      engine.recover(id, finishedAt + SAGA_RETENTION_MS),
    );
    expect(await poolStub().sagaForReview(id)).toBeNull();
    // Its key stays: only the record goes.
    expect((await read(key))?.value).toBe("v");
  });

  it("is stuck, never skipped, when its client is deleted before a compensation", async () => {
    const tag = unique("gone");
    const [a, b] = [`{${tag}}:a`, `{${tag}}:b`];
    const client = unique("agent").toLowerCase();
    const createdAt = 1_000;
    await env.CONFIG.put(
      `${CLIENT_RECORD_PREFIX}${client}`,
      JSON.stringify({ createdAt }),
    );
    const rates = noFaults();
    const faulty = chaosEnv(rates, () => 0, newChaosStats(), "commitKeys");
    const id = await firstStepInDoubt(a, b, faulty, rates, client, createdAt);
    expect((await read(a))?.value).toBe("one");
    // The client is deleted: the next step does not run, and the applied
    // one cannot be put back as a client that no longer stands.
    await env.CONFIG.delete(`${CLIENT_RECORD_PREFIX}${client}`);
    await withEngine(faulty, (engine) => engine.drive(id, "recovery"));
    const stuck = await view(id);
    expect(stuck).toMatchObject({
      state: "stuck",
      stuckReason: "failing",
      cancel: "credential",
    });
    // Applied, and its compensation never sent.
    expect(stuck.steps[0]?.state).toBe("done");
    expect(stuck.steps[0]?.compensationError?.code).toBe("forbidden");
    expect(stuck.steps[0]?.compensationError?.reason).toContain(
      "client_deleted",
    );
    expect(stuck.steps[1]?.state).toBe("skipped");
    // Neither put back nor run on: the applied write stands for an operator.
    expect((await read(a))?.value).toBe("one");
    expect(await read(b)).toBeNull();
  });
});

describe("the credential that started it", () => {
  /** OAuth turned on or off, as an operator does. */
  async function oauth(on: boolean): Promise<void> {
    const response = await call("/admin/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...DEFAULT_CONFIG, oauthEnabled: on }),
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    clearConfigCache();
  }

  afterEach(async () => {
    await oauth(false);
  });

  it("compensates, never runs on, once the OAuth grant made with API_TOKEN is revoked", async () => {
    await oauth(true);
    const key = `{${unique("grant")}}:k`;
    const id = await withEngine(env, async (engine) => {
      const base = submission([kvStep([{ key, value: "v" }])]);
      // "default" has no client record; its grant is not among the
      // client's live grants (none were made in this test).
      const started = engine.submit(
        {
          ...base,
          credential: { ...base.credential, grantId: unique("grant-id") },
        },
        "test",
      );
      await engine.drive(started.id, "test");
      return started.id;
    });
    const ended = await view(id);
    expect(ended).toMatchObject({ state: "compensated", cancel: "credential" });
    expect(ended.failure?.reason).toContain("grant_revoked");
    expect(await read(key)).toBeNull();
  });

  it("stops once a rotation retires the API_TOKEN value that started it", async () => {
    const [kept, retired] = [`{${unique("kept")}}:k`, `{${unique("gone")}}:k`];
    const current = await secretFingerprint(env.API_TOKEN);
    const old = await secretFingerprint("a value set before the rotation");
    const ids = await withEngine(env, async (engine) => {
      const started = [];
      for (const [key, fingerprint] of [
        [kept, current],
        [retired, old],
      ] as const) {
        const base = submission([kvStep([{ key, value: "v" }])]);
        const one = engine.submit(
          {
            ...base,
            credential: { ...base.credential, secretFingerprint: fingerprint },
          },
          "test",
        );
        // semguard: -typescript/no-await-in-loop -- one saga after another
        await engine.drive(one.id, "test");
        started.push(one.id);
      }
      return started;
    });
    expect((await view(ids[0] ?? "")).state).toBe("completed");
    expect((await read(kept))?.value).toBe("v");
    const stopped = await view(ids[1] ?? "");
    expect(stopped).toMatchObject({
      state: "compensated",
      cancel: "credential",
    });
    expect(stopped.failure?.reason).toContain("secret_rotated");
    expect(await read(retired)).toBeNull();
  });

  it("takes no step through an OAuth grant while OAuth is off, and goes on once it is on", async () => {
    const key = `{${unique("off")}}:k`;
    const grantId = await liveGrant("default");
    const id = await withEngine(env, async (engine) => {
      const base = submission([kvStep([{ key, value: "v" }])]);
      const started = engine.submit(
        { ...base, credential: { ...base.credential, grantId } },
        "test",
      );
      await engine.drive(started.id, "test");
      return started.id;
    });
    const held = await view(id);
    expect(held.state).toBe("running");
    expect(held.steps[0]?.error?.reason).toContain("OAuth is turned off");
    expect(await read(key)).toBeNull();
    // On again: the grant still stands, and the saga goes on.
    await oauth(true);
    await withEngine(env, (engine) => engine.drive(id, "recovery"));
    expect((await view(id)).state).toBe("completed");
    expect((await read(key))?.value).toBe("v");
  });

  it("compensates at once, OAuth off or not, once its grant is revoked", async () => {
    const key = `{${unique("off-gone")}}:k`;
    const id = await withEngine(env, async (engine) => {
      const base = submission([kvStep([{ key, value: "v" }])]);
      const grantId = unique("never-made");
      const started = engine.submit(
        { ...base, credential: { ...base.credential, grantId } },
        "test",
      );
      await engine.drive(started.id, "test");
      return started.id;
    });
    const ended = await view(id);
    expect(ended).toMatchObject({ state: "compensated", cancel: "credential" });
    expect(ended.failure?.reason).toContain("grant_revoked");
  });

  it("names the saga in the log of a credential check that failed", async () => {
    const warned = vi.spyOn(console, "warn").mockReturnValue(undefined);
    try {
      const id = await withEngine(
        {
          ...env,
          BUDGET: new Proxy(env.BUDGET, {
            get(): never {
              throw new Error("unreachable");
            },
          }),
        },
        async (engine) => {
          const base = submission([
            kvStep([{ key: `{${unique("log")}}:k`, value: "v" }]),
          ]);
          const started = engine.submit(
            { ...base, credential: { ...base.credential, grantId: "g" } },
            "test",
          );
          await engine.drive(started.id, "test");
          return started.id;
        },
      );
      const lines = warned.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes("credential not checked"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`"sagaRef":"${logRef(id)}"`);
    } finally {
      warned.mockRestore();
    }
  });

  it("does not start a step while its records cannot be read, and runs it once they can", async () => {
    const key = `{${unique("unread")}}:k`;
    const client = unique("agent").toLowerCase();
    const createdAt = 2_000;
    await env.CONFIG.put(
      `${CLIENT_RECORD_PREFIX}${client}`,
      JSON.stringify({ createdAt }),
    );
    const config = new Proxy(env.CONFIG, {
      get(target, property) {
        if (property === "get") {
          return (name: string) =>
            name.startsWith(CLIENT_RECORD_PREFIX)
              ? Promise.reject(new Error("KV unavailable"))
              : target.get(name, { type: "json" });
        }
        const value: unknown = Reflect.get(target, property);
        return value;
      },
    });
    const unreadable = { ...env, CONFIG: config };
    const id = await withEngine(unreadable, async (engine) => {
      const base = submission([kvStep([{ key, value: "v" }])]);
      const started = engine.submit(
        {
          ...base,
          client,
          credential: { ...base.credential, clientCreatedAt: createdAt },
        },
        "test",
      );
      await engine.drive(started.id, "test");
      return started.id;
    });
    const held = await view(id);
    expect(held.state).toBe("running");
    expect(held.steps[0]?.error?.code).toBe("unavailable");
    expect(await read(key)).toBeNull();
    await withEngine(env, (engine) => engine.drive(id, "recovery"));
    expect((await view(id)).state).toBe("completed");
    expect((await read(key))?.value).toBe("v");
  });
});

describe("the client that started it", () => {
  it("takes no step once its client is another of the same creation time, and runs for its own", async () => {
    const createdAt = 3_000;
    const ids = await withEngine(env, async (engine) => {
      const started = [];
      for (const [tag, recorded] of [
        ["own", `c${"1".repeat(32)}`],
        ["other", `c${"2".repeat(32)}`],
      ] as const) {
        const client = unique(`agent-${tag}`).toLowerCase();
        // The client as it is now: id c111..., created at 3000.
        // semguard: -typescript/no-await-in-loop -- one saga after another
        await env.CONFIG.put(
          `${CLIENT_RECORD_PREFIX}${client}`,
          JSON.stringify({ id: `c${"1".repeat(32)}`, createdAt }),
        );
        const key = `{${unique(tag)}}:k`;
        const base = submission([kvStep([{ key, value: "v" }])]);
        const one = engine.submit(
          {
            ...base,
            client,
            credential: {
              ...base.credential,
              clientId: recorded,
              clientCreatedAt: createdAt,
            },
          },
          "test",
        );
        // semguard: -typescript/no-await-in-loop -- one saga after another
        await engine.drive(one.id, "test");
        started.push({ id: one.id, key });
      }
      return started;
    });
    const [own, other] = ids;
    expect((await view(own?.id ?? "")).state).toBe("completed");
    expect((await read(own?.key ?? ""))?.value).toBe("v");
    const stopped = await view(other?.id ?? "");
    expect(stopped).toMatchObject({
      state: "compensated",
      cancel: "credential",
    });
    expect(stopped.failure?.reason).toContain("client_deleted");
    expect(await read(other?.key ?? "")).toBeNull();
  });
});

describe("under random faults", () => {
  it("ends every saga completed or compensated, the keys to match", async () => {
    const random = seeded(20_261_218);
    const stats = newChaosStats();
    const rates: Rates = {
      dropRequest: 0.08,
      dropResponse: 0.08,
      duplicate: 0.08,
      overloaded: 0.04,
    };
    const faulty = chaosEnv(rates, random, stats);
    for (let round = 0; round < 6; round++) {
      const tag = unique("soak");
      const keys = [`{${tag}}:a`, `{${tag}}x:b`, `{${tag}}y:c`];
      // semguard: -typescript/no-await-in-loop -- one saga after another
      await put(keys[0] ?? "", "original");
      const cancelled = round % 2 === 1;
      // semguard: -typescript/no-await-in-loop -- as above
      const id = await withEngine(faulty, async (engine) => {
        const started = engine.submit(
          submission(keys.map((key) => kvStep([{ key, value: `new-${key}` }]))),
          "test",
        );
        if (cancelled) {
          // Cancelled before it starts: nothing applied, nothing undone.
          engine.cancel(started.id, null, "agent");
        }
        await engine.drive(started.id, "test");
        for (let tries = 0; tries < 20; tries++) {
          if (engine.view(started.id, null)?.state !== "running") {
            break;
          }
          // semguard: -typescript/no-await-in-loop -- the alarm's runs, one after another
          await engine.drive(started.id, "recovery");
        }
        return started.id;
      });
      // semguard: -typescript/no-await-in-loop -- as above
      const ended = await view(id);
      expect(["completed", "compensated"]).toContain(ended.state);
      for (const key of keys) {
        // semguard: -typescript/no-await-in-loop -- as above
        const now = await read(key);
        if (ended.state === "completed") {
          expect(now?.value).toBe(`new-${key}`);
        } else {
          expect(now?.value ?? null).toBe(key === keys[0] ? "original" : null);
        }
      }
    }
    expect(stats.droppedResponses + stats.duplicates).toBeGreaterThan(0);
  });
});

describe("a delete a saga may have to undo", () => {
  it("is held from its own sequence, so a write between them does not lose it", async () => {
    const tag = `{${unique("undel")}}`;
    const [key, other, next] = [`${tag}:k`, `${tag}:other`, `${tag}:next`];
    await put(key, "original");
    await put(other, "0");
    // Someone writes another key of the slot between the delete and the
    // hold, and again after; its history is then collected.
    const shards = new Proxy(env.SHARD, {
      get(target, property) {
        if (property !== "getByName") {
          const value: unknown = Reflect.get(target, property);
          return value;
        }
        return (name: string) => {
          const stub = target.getByName(name);
          return new Proxy(stub, {
            get(inner, method) {
              if (method !== "readKeysHeld") {
                const value: unknown = Reflect.get(inner, method);
                return value;
              }
              return async (...args: Parameters<Shard["readKeysHeld"]>) => {
                await put(other, "1");
                const held = await stub.readKeysHeld(...args);
                await put(other, "2");
                await runInDurableObject(stub, (_instance: Shard, state) =>
                  state.storage.transactionSync(() =>
                    collectGarbage(
                      state.storage.sql,
                      slotOf(tag),
                      runtimeNow() + 2 * VERSION_RETENTION_MS,
                    ),
                  ),
                );
                return held;
              };
            },
          });
        };
      },
    });
    const id = await withEngine({ ...env, SHARD: shards }, async (engine) => {
      const started = engine.submit(
        submission([
          kvStep([{ key, value: null }]),
          {
            ...kvStep([{ key: next, value: "x" }]),
            action: {
              kind: "kv",
              reads: [{ key: next, version: 7 }],
              writes: [{ key: next, value: "x", ttlMs: null }],
            },
          },
        ]),
        "test",
      );
      await engine.drive(started.id, "test");
      return started.id;
    });
    // The second step is refused, and the first one's delete undone.
    expect((await view(id)).state).toBe("compensated");
    expect((await read(key))?.value).toBe("original");
  });
});
