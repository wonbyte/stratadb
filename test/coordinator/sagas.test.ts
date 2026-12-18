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
  MAX_OPEN_SAGAS_PER_CLIENT,
  SAGA_RESEND_LIMIT_MS,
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
import { runtimeNow } from "../support/clock";
import type { Result } from "../../src/core/errors";
import type { KvTxnOutcome } from "../../src/coordinator/kv-commits";
import { call, unique } from "../support/helpers";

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
      kind: "api-token",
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
          submission([kvStep([{ key, value: "v" }])]),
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
