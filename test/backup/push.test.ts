import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { FeedsConfig } from "../../src/backup/feeds";
import {
  chunkMessages,
  PUSH_BATCH_BYTES,
  PUSH_BATCH_MESSAGES,
  PUSH_SCHEMA_VERSION,
  PUSH_VALUE_MAX_BYTES,
  type PushChange,
  type PushMessage,
  type PushSink,
} from "../../src/backup/push";
import { unwrap } from "../../src/core/errors";
import type { Shard } from "../../src/shard/shard";
import { slotOf } from "../../src/slots/partition";
import { directory, resetCluster, shardStub } from "../support/cluster";
import {
  autoKey,
  call,
  del,
  freshShard,
  moveSlot,
  put,
  seededRandom,
  unassignedShard,
  unique,
  uniqueOnShard,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";

type ShardStub = DurableObjectStub<Shard>;

let version = 0;

/** Feed settings pushing `prefixes`, newer than any before in the file. */
function pushFeeds(
  ...prefixes: { prefix: string; values?: boolean }[]
): FeedsConfig {
  version += 1;
  return {
    version,
    search: [],
    push: prefixes.map((entry) => ({
      prefix: entry.prefix,
      values: entry.values ?? true,
    })),
  };
}

/** A stand-in for the queue binding: records every send, in order. */
class FakeQueue implements PushSink {
  readonly sends: PushMessage[][] = [];
  failing = false;

  sendBatch(messages: Iterable<{ body: PushMessage }>): Promise<void> {
    if (this.failing) {
      return Promise.reject(new Error("queue unavailable"));
    }
    const batch = [...messages].map((message) => structuredClone(message.body));
    // The platform's limits on one send.
    expect(batch.length).toBeLessThanOrEqual(100);
    expect(
      new TextEncoder().encode(JSON.stringify(batch)).length,
    ).toBeLessThanOrEqual(256 * 1024);
    this.sends.push(batch);
    return Promise.resolve();
  }

  get messages(): PushMessage[] {
    return this.sends.flat();
  }

  changes(): PushChange[] {
    return this.messages.flatMap((message) =>
      message.type === "change" ? [message] : [],
    );
  }
}

/** Hands the shard a queue (or none), and forgets any backoff. */
async function bind(
  shard: ShardStub,
  queue: PushSink | null,
  limits?: { records: number; bytes: number },
): Promise<void> {
  await runInDurableObject(shard, (instance: Shard) => {
    instance["feedQueue"] = () => queue;
    if (limits !== undefined) {
      instance["pushLimits"] = () => limits;
    }
  });
}

/** Runs the shard's feeds once, as its alarm would. */
async function runFeeds(shard: ShardStub, clearBackoff = true): Promise<void> {
  await runInDurableObject(shard, async (instance: Shard) => {
    if (clearBackoff) {
      instance["pushRetryAt"] =
        instance["pushRetryAt"] > 0 ? runtimeNow() - 1 : 0;
    }
    await instance["runFeeds"]();
  });
}

/** What a consumer keeps: per key, the highest seq applied. */
function consume(
  messages: readonly PushMessage[],
): Map<string, { seq: number; value: string | null }> {
  const state = new Map<string, { seq: number; value: string | null }>();
  for (const message of messages) {
    if (message.type !== "change") {
      continue;
    }
    const seen = state.get(message.key);
    if (seen !== undefined && seen.seq >= message.seq) {
      continue;
    }
    state.set(message.key, {
      seq: message.seq,
      value: message.op === "del" ? null : (message.value ?? null),
    });
  }
  return state;
}

describe("change push", () => {
  it("sends nothing, and keeps nothing, without a queue or a prefix", async () => {
    const shard = await freshShard();
    const prefix = `${unique("off")}/`;
    // A prefix but no queue: off.
    await bind(shard, null);
    unwrap(await shard.applyFeeds(pushFeeds({ prefix })));
    unwrap(await put(shard, `${prefix}a`, "1"));
    await runFeeds(shard);
    expect(unwrap(await shard.feedStatus()).push.active).toBe(false);
    // A queue but no prefix: off.
    const other = await freshShard();
    const queue = new FakeQueue();
    await bind(other, queue);
    unwrap(await put(other, `${prefix}a`, "1"));
    await runFeeds(other);
    expect(queue.sends).toEqual([]);
    expect(unwrap(await other.feedStatus()).push.active).toBe(false);
  });

  it("sends each new version under a prefix, in commit order", async () => {
    const shard = await freshShard();
    const queue = new FakeQueue();
    await bind(shard, queue);
    const prefix = `${unique("orders")}/`;
    const quiet = `${unique("quiet")}/`;
    unwrap(await put(shard, `${prefix}before`, "not pushed"));
    unwrap(
      await shard.applyFeeds(
        pushFeeds({ prefix }, { prefix: quiet, values: false }),
      ),
    );
    unwrap(
      await shard.putValue(`${prefix}a`, "1", { kind: "any" }, autoKey(), {
        by: "agent-7",
      }),
    );
    unwrap(await put(shard, `${prefix}b`, "2"));
    unwrap(await put(shard, `${prefix}a`, "3"));
    unwrap(await del(shard, `${prefix}b`));
    unwrap(await put(shard, `${quiet}x`, "secret"));
    unwrap(await put(shard, `elsewhere/${unique("e")}`, "never"));
    await runFeeds(shard);
    const changes = queue.changes();
    expect(
      changes.map((change) => [change.key, change.op, change.value ?? null]),
    ).toEqual([
      [`${prefix}a`, "put", "1"],
      [`${prefix}b`, "put", "2"],
      [`${prefix}a`, "put", "3"],
      [`${prefix}b`, "del", null],
      [`${quiet}x`, "put", null],
    ]);
    const [first] = changes;
    expect(first).toMatchObject({
      v: PUSH_SCHEMA_VERSION,
      type: "change",
      slot: slotOf(`${prefix}a`),
      by: "agent-7",
      expiresAt: null,
    });
    // LSNs and per-key seqs only grow.
    const lsns = changes.map((change) => change.lsn);
    expect([...lsns].sort((a, b) => a - b)).toEqual(lsns);
    const seqA = changes
      .filter((change) => change.key === `${prefix}a`)
      .map((change) => change.seq);
    expect(seqA[1]).toBeGreaterThan(seqA[0] ?? Infinity);
    expect(unwrap(await shard.feedStatus()).push.backlogRecords).toBe(0);
    // Nothing more to send.
    await runFeeds(shard);
    expect(queue.changes()).toHaveLength(changes.length);
  });

  it("sends a value past the bound as a reference", async () => {
    const shard = await freshShard();
    const queue = new FakeQueue();
    await bind(shard, queue);
    const prefix = `${unique("big")}/`;
    unwrap(await shard.applyFeeds(pushFeeds({ prefix })));
    const big = "x".repeat(PUSH_VALUE_MAX_BYTES + 1);
    unwrap(await put(shard, `${prefix}a`, big));
    unwrap(await put(shard, `${prefix}b`, "small"));
    await runFeeds(shard);
    const [large, small] = queue.changes();
    expect(large).toMatchObject({ large: true, size: big.length });
    expect(large?.value).toBeUndefined();
    expect(small?.value).toBe("small");
  });

  it("keeps the changes while the queue refuses, backs off, then sends them all", async () => {
    const shard = await freshShard();
    const queue = new FakeQueue();
    await bind(shard, queue);
    const prefix = `${unique("retry")}/`;
    unwrap(await shard.applyFeeds(pushFeeds({ prefix })));
    queue.failing = true;
    for (let i = 0; i < 5; i++) {
      unwrap(await put(shard, `${prefix}${i}`, String(i)));
    }
    await runFeeds(shard);
    const backoff = await runInDurableObject(shard, (instance: Shard) => ({
      retryAt: instance["pushRetryAt"],
      delay: instance["pushRetryDelay"],
      wake: instance["feedWakeAt"](runtimeNow()),
    }));
    expect(backoff.retryAt).toBeGreaterThan(runtimeNow());
    expect(backoff.delay).toBe(30_000);
    expect(backoff.wake).toBe(backoff.retryAt);
    const status = unwrap(await shard.feedStatus());
    expect(status.push.retrying).toBe(true);
    // Change records, of which the five versions are part.
    expect(status.push.backlogRecords).toBeGreaterThanOrEqual(5);
    // Not before the backoff: nothing is tried.
    queue.failing = false;
    await runFeeds(shard, false);
    expect(queue.sends).toEqual([]);
    // The log kept every record the push needs.
    await runFeeds(shard);
    expect(queue.changes().map((change) => change.value)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
    ]);
    expect(unwrap(await shard.feedStatus()).push.retrying).toBe(false);
  });

  it("measures the backlog only when a retry is due, not on every alarm run", async () => {
    const shard = await freshShard();
    const queue = new FakeQueue();
    await bind(shard, queue);
    const prefix = `${unique("measure")}/`;
    unwrap(await shard.applyFeeds(pushFeeds({ prefix })));
    queue.failing = true;
    unwrap(await put(shard, `${prefix}a`, "v"));
    const calls = await runInDurableObject(shard, async (instance: Shard) => {
      let measured = 0;
      const cap = instance["capPushBacklog"].bind(instance);
      instance["capPushBacklog"] = () => {
        measured += 1;
        return cap();
      };
      await instance["runFeeds"](); // the send fails: backoff
      // Alarm runs before the retry is due (other work woke it).
      for (let run = 0; run < 5; run++) {
        await instance["runFeeds"]();
      }
      const before = measured;
      instance["pushRetryAt"] = runtimeNow() - 1;
      await instance["runFeeds"](); // due: measured once, then tried
      return { before, after: measured };
    });
    expect(calls).toEqual({ before: 0, after: 1 });
  });

  it("is alerted on when it trails the log, though its sends succeed", async () => {
    const shard = await freshShard();
    const queue = new FakeQueue();
    await bind(shard, queue);
    const prefix = `${unique("slow")}/`;
    unwrap(await shard.applyFeeds(pushFeeds({ prefix })));
    for (let i = 0; i < 4; i++) {
      unwrap(await put(shard, `${prefix}${i}`, "v"));
    }
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runInDurableObject(shard, (instance: Shard) => {
        instance["feedLagAlertRecords"] = () => 4;
        instance["alertFeedLag"]();
      });
      await runFeeds(shard);
      await runInDurableObject(shard, (instance: Shard) => {
        instance["alertFeedLag"]();
      });
      const lines = logged.mock.calls.map((call) => String(call[0]));
      expect(
        lines.filter((line) =>
          line.includes("push backlog: changes are not reaching the queue"),
        ),
      ).toHaveLength(1);
    } finally {
      logged.mockRestore();
    }
  });

  it("past the backlog bound, skips ahead and says so with a gap", async () => {
    const shard = await freshShard();
    const queue = new FakeQueue();
    await bind(shard, queue, { records: 3, bytes: 1 << 20 });
    const prefix = `${unique("cap")}/`;
    unwrap(await shard.applyFeeds(pushFeeds({ prefix })));
    queue.failing = true;
    const keys = Array.from({ length: 6 }, (_, i) => `${prefix}${i}`);
    for (const key of keys) {
      unwrap(await put(shard, key, "v"));
    }
    await runFeeds(shard); // fails, backs off
    queue.failing = false;
    await runFeeds(shard); // caps, then sends the gap
    unwrap(await put(shard, `${prefix}after`, "w"));
    await runFeeds(shard);
    const [gap, ...rest] = queue.messages;
    expect(gap).toMatchObject({ type: "gap", v: PUSH_SCHEMA_VERSION });
    if (gap?.type !== "gap") {
      throw new Error("expected a gap");
    }
    expect(gap.slots).toEqual(
      [...new Set(keys.map((key) => slotOf(key)))].sort((a, b) => a - b),
    );
    expect(gap.toLsn).toBeGreaterThanOrEqual(gap.fromLsn);
    expect(rest.map((message) => message.type)).toEqual(["change"]);
  });

  it("reports records lost from the log as a gap, never silently", async () => {
    const shard = await freshShard();
    const queue = new FakeQueue();
    await bind(shard, queue);
    const prefix = `${unique("lost")}/`;
    unwrap(await shard.applyFeeds(pushFeeds({ prefix })));
    unwrap(await put(shard, `${prefix}a`, "1"));
    // As an older release, which does not keep records for the push, would.
    await runInDurableObject(shard, (_instance: Shard, ctx) => {
      ctx.storage.sql.exec("DELETE FROM changelog");
    });
    await runFeeds(shard);
    unwrap(await put(shard, `${prefix}b`, "2"));
    await runFeeds(shard);
    expect(queue.messages.map((message) => message.type)).toEqual([
      "gap",
      "change",
    ]);
    expect(queue.messages[0]).toMatchObject({ slots: null });
  });

  it("does not push a slot move's import again; the target goes on", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    await target.assignSlots([], 1);
    const sourceQueue = new FakeQueue();
    const targetQueue = new FakeQueue();
    await bind(source, sourceQueue);
    await bind(target, targetQueue);
    const prefix = `{${unique("moving")}}/`;
    const slot = slotOf(prefix);
    const feeds = pushFeeds({ prefix });
    unwrap(await source.applyFeeds(feeds));
    unwrap(await target.applyFeeds(feeds));
    unwrap(await put(source, `${prefix}a`, "1"));
    await moveSlot(source, target, slot, 2, async () => {
      unwrap(await put(source, `${prefix}a`, "2"));
    });
    unwrap(await put(target, `${prefix}a`, "3"));
    await runFeeds(source);
    await runFeeds(target);
    expect(sourceQueue.changes().map((change) => change.value)).toEqual([
      "1",
      "2",
    ]);
    expect(targetQueue.changes().map((change) => change.value)).toEqual(["3"]);
    const seqs = [...sourceQueue.changes(), ...targetQueue.changes()].map(
      (change) => change.seq,
    );
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
  });

  it("lets a consumer reach the data's state, exactly once in effect", async () => {
    const shard = await freshShard();
    const queue = new FakeQueue();
    await bind(shard, queue);
    const prefix = `${unique("consumer")}/`;
    unwrap(await shard.applyFeeds(pushFeeds({ prefix })));
    const random = seededRandom(7);
    const keys = [`${prefix}a`, `${prefix}b`, `${prefix}c`];
    for (let i = 0; i < 30; i++) {
      const key = keys[Math.floor(random() * keys.length)] ?? `${prefix}a`;
      if (random() < 0.2) {
        unwrap(await del(shard, key));
      } else {
        unwrap(await put(shard, key, `v${i}`));
      }
      if (i % 7 === 0) {
        await runFeeds(shard);
      }
    }
    await runFeeds(shard);
    // Delivered at least once, in any order: duplicated and shuffled.
    const delivered = [...queue.messages, ...queue.messages.slice(3, 12)];
    for (let i = delivered.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [delivered[i], delivered[j]] = [
        delivered[j] ?? delivered[i]!,
        delivered[i]!,
      ];
    }
    const applied = consume(delivered);
    for (const key of keys) {
      const current = unwrap(await shard.getValue(key, null));
      expect(applied.get(key)?.value ?? null, key).toBe(current.value);
    }
  });

  it("splits sends within the platform's limits", () => {
    const body = (lsn: number, size: number): PushMessage => ({
      v: 1,
      type: "change",
      shard: "s",
      lsn,
      at: 0,
      op: "put",
      key: `k${lsn}`,
      slot: 0,
      seq: lsn,
      value: "x".repeat(size),
      expiresAt: null,
      writtenAt: 0,
      by: null,
    });
    const many = Array.from({ length: 250 }, (_, i) => ({
      lsn: i + 1,
      body: body(i + 1, 10),
    }));
    const chunks = chunkMessages(many);
    expect(chunks.map((chunk) => chunk.bodies.length)).toEqual([
      PUSH_BATCH_MESSAGES,
      PUSH_BATCH_MESSAGES,
      50,
    ]);
    expect(chunks.map((chunk) => chunk.upTo)).toEqual([100, 200, 250]);
    const large = Array.from({ length: 10 }, (_, i) => ({
      lsn: i + 1,
      body: body(i + 1, PUSH_VALUE_MAX_BYTES),
    }));
    for (const chunk of chunkMessages(large)) {
      expect(
        new TextEncoder().encode(JSON.stringify(chunk.bodies)).length,
      ).toBeLessThanOrEqual(PUSH_BATCH_BYTES);
    }
  });
});

describe("change push across a promotion", () => {
  it("marks the discarded history, and the copy goes on from the promotion", async () => {
    await resetCluster();
    await directory().getMap();
    const SOURCE = "shard-1";
    const COPY = unique("shard-1-restored");
    const source = shardStub(SOURCE);
    const copy = shardStub(COPY);
    const sourceQueue = new FakeQueue();
    const copyQueue = new FakeQueue();
    await bind(source, sourceQueue);
    await bind(copy, copyQueue);
    const feeds = pushFeeds({ prefix: "" });
    unwrap(await source.applyFeeds(feeds));
    unwrap(await copy.applyFeeds(feeds));
    const key = uniqueOnShard("pushed", SOURCE);
    const slot = slotOf(key);
    const write = async (value: string): Promise<void> => {
      const response = await call(`/kv/${key}`, { method: "PUT", body: value });
      expect(response.status).toBeLessThan(300);
      await response.body?.cancel();
    };
    await write("one");
    const { currentLsn } = await source.flushLog();
    await write("discarded");
    await runFeeds(source);
    unwrap(await copy.restoreFrom(SOURCE, { lsn: currentLsn }));
    const promoted = await call(`/admin/shards/${COPY}/promote`, {
      method: "POST",
    });
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    await write("later");
    await runFeeds(source);
    await runFeeds(copy);

    const superseded = sourceQueue.messages.filter(
      (message) => message.type === "superseded",
    );
    // One for each slot the source gave up, the key's among them.
    for (const marker of superseded) {
      expect(marker).toMatchObject({
        shard: SOURCE,
        copy: COPY,
        restoredLsn: currentLsn,
      });
    }
    const ofSlot = superseded.filter(
      (message) => message.type === "superseded" && message.slot === slot,
    );
    expect(ofSlot).toHaveLength(1);
    // After everything the source pushed of the slot.
    const discarded = sourceQueue
      .changes()
      .find((change) => change.value === "discarded");
    expect(discarded).toBeDefined();
    expect(ofSlot[0]?.lsn).toBeGreaterThan(discarded?.lsn ?? Infinity);
    // The copy pushes only its own commits, with versions never reused.
    expect(copyQueue.changes().map((change) => change.value)).toEqual([
      "later",
    ]);
    expect(copyQueue.changes()[0]?.seq).toBeGreaterThan(
      discarded?.seq ?? Infinity,
    );
    // The marker bounds the undone versions, and the copy's are above it.
    const marker = ofSlot[0];
    if (marker?.type !== "superseded") {
      throw new Error("expected a superseded marker");
    }
    expect(marker.maxSeq).toBeGreaterThanOrEqual(discarded?.seq ?? Infinity);
    expect(copyQueue.changes()[0]?.seq).toBeGreaterThan(marker.maxSeq);
    // A purge sent again (a retry, a Directory resuming its purge) finds
    // the slot gone and pushes no second marker, which would say maxSeq 0.
    unwrap(
      await source.purgeAfterPromotion(slot, marker.promotion, {
        copy: COPY,
        restoredLsn: currentLsn,
        everySlot: false,
      }),
    );
    await runFeeds(source);
    expect(
      sourceQueue.messages.filter(
        (message) => message.type === "superseded" && message.slot === slot,
      ),
    ).toHaveLength(1);
    // A consumer that reads the slot again on `superseded` (replacing
    // what it had) and applies changes by seq has the data's state.
    const applied = consume([...sourceQueue.messages]);
    const current = unwrap(await copy.getValue(key, null));
    applied.set(key, { seq: current.version ?? 0, value: current.value });
    const final = consume([...copyQueue.messages]);
    for (const [k, v] of final) {
      const seen = applied.get(k);
      if (seen === undefined || seen.seq < v.seq) {
        applied.set(k, v);
      }
    }
    expect(applied.get(key)?.value).toBe("later");
  });
});
