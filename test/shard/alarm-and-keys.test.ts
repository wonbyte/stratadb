/**
 * A shard's alarm is never pushed back by a prepare, and a lease or queue
 * operation never takes the idempotency record of a transaction prepared
 * in its slot.
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Result } from "../../src/core/errors";
import { slotOf } from "../../src/slots/partition";
import { freshShard, unique } from "../support/helpers";
import { runtimeNow } from "../support/clock";

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.reason}`);
  }
  return result.value;
}

function codeOf(result: Result<unknown>): string {
  return result.ok ? "ok" : result.error.code;
}

describe("a transaction prepared in a slot", () => {
  it("keeps its idempotency key from a lease or a queue operation there", async () => {
    // Review: the lease was recorded under the key, the part's commit
    // then answered idempotency_conflict, and the transaction stayed
    // applied in its other slots only, this slot's keys locked.
    const shard = await freshShard();
    const key = unique("txn/k");
    const txnId = unique("txn");
    const attempt = runtimeNow();
    const slot = slotOf(key);
    valueOf(
      await shard.prepareKvPart(
        {
          txnId,
          attempt,
          slot,
          reads: [],
          writes: [{ key, value: "v" }],
          fingerprint: "f",
          peers: [slot],
          by: "app",
        },
        "r",
      ),
    );
    expect(
      codeOf(
        await shard.acquireLease(
          { name: key, holder: "h", ttlMs: 1_000 },
          txnId,
          "app",
        ),
      ),
    ).toBe("idempotency_conflict");
    expect(
      codeOf(
        await shard.enqueueItem(
          { queue: key, value: "v", delayMs: 0, maxAttempts: 3 },
          txnId,
          "app",
        ),
      ),
    ).toBe("idempotency_conflict");
    valueOf(await shard.commitKvPart({ txnId, attempt, slot }, "r"));
    expect(valueOf(await shard.getValue(key, null)).value).toBe("v");
  });
});

describe("a shard's alarm", () => {
  it("is not moved later by a prepare", async () => {
    // Review: each prepare set it a second from its own now, so a shard
    // prepared on more than once a second never ran its alarm.
    const shard = await freshShard();
    const tag = unique("alarm");
    const key = `{${tag}}:k`;
    valueOf(await shard.putValue(key, "v", { kind: "any" }, unique("idem")));
    const early = runtimeNow() + 50;
    await runInDurableObject(shard, async (_instance, state) => {
      await state.storage.setAlarm(early);
    });
    const slot = slotOf(key);
    valueOf(
      await shard.prepareKvPart(
        {
          txnId: unique("txn"),
          attempt: runtimeNow(),
          slot,
          reads: [],
          writes: [{ key: `{${tag}}:k2`, value: "v" }],
          fingerprint: "f",
          peers: [slot],
          by: "app",
        },
        "r",
      ),
    );
    const alarm = await runInDurableObject(shard, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).toBe(early);
  });
});
