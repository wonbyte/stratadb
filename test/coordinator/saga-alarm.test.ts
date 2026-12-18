/**
 * The sagas' tables and the coordinator's alarm (src/coordinator/sagas.ts,
 * src/coordinator/coordinator.ts `armAlarm`, `agentsDue`): an object that
 * never had a saga has no saga tables, whatever its alarm or an operator's
 * listing does; an object fresh after an eviction still wakes the sagas
 * it holds; and a saga a request is driving does not fire the alarm in a
 * loop. A file of its own: its pool objects start with empty storage.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { coordinatorStub } from "../../src/cluster/residency";
import {
  COORDINATOR_POOL_SIZE,
  coordinatorName,
  type Coordinator,
} from "../../src/coordinator/coordinator";
import {
  SAGA_LEASE_MS,
  SagaEngine,
  type SagaStepPlan,
  type SagaSubmission,
} from "../../src/coordinator/sagas";
import { runtimeNow } from "../support/clock";
import { call, callJson, unique, uniqueOnShard } from "../support/helpers";

function kvStep(keys: readonly string[]): SagaStepPlan {
  return {
    action: {
      kind: "kv",
      reads: [],
      writes: keys.map((key) => ({ key, value: "v", ttlMs: null })),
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

/** An engine of its own over `pool#<index>`'s storage. */
function engineOver(
  storage: DurableObjectStorage,
  index: number,
  runKv: ConstructorParameters<typeof SagaEngine>[3],
): SagaEngine {
  return new SagaEngine(storage, env, () => index, runKv, {
    run: () => Promise.reject(new Error("no transfers")),
    propose: () => Promise.reject(new Error("no transfers")),
    status: () => Promise.reject(new Error("no transfers")),
  });
}

/** Ends the object's instance, as an eviction does. */
async function evict(stub: DurableObjectStub<Coordinator>): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    state.abort("evicted by the test");
  }).catch(() => undefined);
}

function hasSagaTables(storage: DurableObjectStorage): boolean {
  return (
    storage.sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN ('sagas', 'saga_steps')",
      )
      .toArray().length > 0
  );
}

describe("the sagas' tables", () => {
  it("are created by an object's first saga only: not by a transfer, its alarm, or an operator's listing", async () => {
    const [bank, user] = [
      uniqueOnShard("bank", "shard-0"),
      uniqueOnShard("user", "shard-1"),
    ];
    for (const [id, kind] of [
      [bank, "system"],
      [user, "user"],
    ] as const) {
      // semguard: -typescript/no-await-in-loop -- two accounts, one after the other
      const made = await callJson("PUT", `/ledger/accounts/${id}`, { kind });
      expect(made.status).toBeLessThan(300);
      // semguard: -typescript/no-await-in-loop -- as above
      await made.body?.cancel();
    }
    const transferId = unique("cross");
    const moved = await callJson(
      "POST",
      "/ledger/transfers",
      { transferId, fromAccount: bank, toAccount: user, amount: 5 },
      { "idempotency-key": unique("ik") },
    );
    expect(moved.status, await moved.clone().text()).toBe(201);
    await moved.body?.cancel();
    const pool = coordinatorStub(env, coordinatorName(transferId));
    await runInDurableObject(pool, (_instance, state) =>
      state.storage.setAlarm(runtimeNow()),
    );
    expect(await runDurableObjectAlarm(pool)).toBe(true);
    const listed = await call("/admin/sagas");
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ sagas: [] });
    const stuck = await call("/admin/sagas?status=stuck");
    expect(await stuck.json()).toEqual({ sagas: [] });
    for (let index = 0; index < COORDINATOR_POOL_SIZE; index++) {
      // semguard: -typescript/no-await-in-loop -- every pool object, one after another
      await runInDurableObject(
        coordinatorStub(env, `pool#${index}`),
        (_instance, state) => {
          expect(hasSagaTables(state.storage), `pool#${index}`).toBe(false);
        },
      );
    }
  });
});

describe("the alarm", () => {
  it("is armed for a saga recorded by an instance evicted before it armed it", async () => {
    const index = 3;
    const pool = () => coordinatorStub(env, `pool#${index}`);
    const tag = unique("evicted");
    // Recorded by an instance that is then gone: no alarm armed.
    const id = await runInDurableObject(pool(), async (_instance, state) => {
      const engine = engineOver(state.storage, index, () =>
        Promise.reject(new Error("single-slot steps only")),
      );
      const recorded = engine.submit(submission([kvStep([`{${tag}}:a`])]), "t");
      await state.storage.deleteAlarm();
      return recorded.id;
    });
    // Evicted: the next call meets an instance with nothing in memory.
    await evict(pool());
    // A fresh instance's first re-arming reads the sagas' due times.
    await runInDurableObject(pool(), async (instance: Coordinator) => {
      await (instance as unknown as { armAlarm(): Promise<void> }).armAlarm();
    });
    await runInDurableObject(pool(), async (_instance, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
      await state.storage.deleteAlarm();
    });
    await evict(pool());
    // And the agent's look at it arms it too.
    const seen = await pool().sagaStatus(id, "default");
    expect(seen?.state).toBe("running");
    await runInDurableObject(pool(), async (_instance, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it("leaves a saga that a request is driving to it, instead of firing in a loop", async () => {
    const index = 5;
    const stub = coordinatorStub(env, `pool#${index}`);
    const tag = unique("driven");
    await runInDurableObject(stub, async (_instance, state) => {
      let release = (): void => undefined;
      const held = new Promise<never>((_resolve, reject) => {
        release = () => reject(new Error("released"));
      });
      held.catch(() => undefined);
      // Two slots: the commit goes through runKv, which hangs.
      const engine = engineOver(state.storage, index, () => held);
      const recorded = engine.submit(
        submission([kvStep([`{${tag}a}:x`, `{${tag}b}:y`])]),
        "t",
      );
      const dueOf = (): number | null =>
        state.storage.sql
          .exec<{ due_at: number | null }>(
            "SELECT due_at FROM sagas WHERE id = ?",
            recorded.id,
          )
          .one().due_at;
      const driving = engine.drive(recorded.id, "t");
      // The alarm comes while the commit is out.
      state.storage.sql.exec(
        "UPDATE sagas SET due_at = 0 WHERE id = ?",
        recorded.id,
      );
      const now = runtimeNow();
      await engine.recover(recorded.id, now);
      expect(dueOf()).toBeGreaterThanOrEqual(now + SAGA_LEASE_MS);
      expect(engine.due(now + 1_000, 10)).not.toContain(recorded.id);
      release();
      await driving;
    });
  });
});
