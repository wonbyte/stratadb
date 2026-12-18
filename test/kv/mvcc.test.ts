import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ErrorCode, Result } from "../../src/core/errors";
import {
  MAX_READ_KEYS,
  MAX_TXN_READS,
  MAX_TXN_WRITES,
  VERSION_RETENTION_MS,
  type KvCommit,
  type KvItem,
  type KvRead,
  type KvWrite,
} from "../../src/kv/kv";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import {
  autoKey,
  freshShard,
  keysInSlot,
  moveSlot,
  unassignedShard,
  unique,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";

type ShardStub = DurableObjectStub<Shard>;

const REQUEST_ID = "test-request";

function codeOf(result: Result<unknown>): ErrorCode | "ok" {
  return result.ok ? "ok" : result.error.code;
}

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}`);
  }
  return result.value;
}

/** Builds a commit. The fingerprint stands in for the Worker's digest. */
function txn(
  reads: readonly KvRead[],
  writes: readonly KvWrite[],
  idempotencyKey: string = unique("txn"),
): KvCommit {
  return {
    reads,
    writes,
    idempotencyKey,
    fingerprint: JSON.stringify([reads, writes]),
  };
}

async function read(shard: ShardStub, key: string): Promise<KvItem> {
  return valueOf(await shard.getValue(key, null));
}

async function put(
  shard: ShardStub,
  key: string,
  value: string,
): Promise<number> {
  return valueOf(await shard.putValue(key, value, { kind: "any" }, autoKey()))
    .version;
}

describe("versions", () => {
  it("gives every write of a key a higher version", async () => {
    const shard = await freshShard();
    const first = await put(shard, "k", "one");
    const second = await put(shard, "k", "two");
    expect(second).toBeGreaterThan(first);
    expect(await read(shard, "k")).toEqual({
      key: "k",
      value: "two",
      version: second,
    });
  });

  it("reports an absent key with null value and version", async () => {
    const shard = await freshShard();
    expect(await read(shard, "missing")).toEqual({
      key: "missing",
      value: null,
      version: null,
    });
  });

  it("never reuses a version after delete and re-create", async () => {
    const shard = await freshShard();
    const first = await put(shard, "k", "one");
    valueOf(await shard.deleteValue("k", { kind: "any" }, autoKey()));
    expect((await read(shard, "k")).version).toBeNull();
    const recreated = await put(shard, "k", "one");
    // The same value, but a client holding the old version must not be
    // able to mistake the new key for the one it read.
    expect(recreated).toBeGreaterThan(first);
    const stale = await shard.putValue(
      "k",
      "x",
      {
        kind: "version",
        version: first,
      },
      unique("write"),
    );
    expect(codeOf(stale)).toBe("precondition_failed");
  });

  it("numbers commits per slot, independently of other slots", async () => {
    const shard = await freshShard();
    const [a1, a2] = keysInSlot(10, 2, "a") as [string, string];
    const [b1] = keysInSlot(11, 1, "b") as [string];
    expect(await put(shard, a1, "x")).toBe(1);
    expect(await put(shard, b1, "x")).toBe(1);
    expect(await put(shard, a2, "x")).toBe(2);
    expect(await put(shard, b1, "y")).toBe(2);
  });
});

describe("conditional writes", () => {
  it("creates only when absent", async () => {
    const shard = await freshShard();
    const created = await shard.putValue(
      "k",
      "one",
      { kind: "absent" },
      unique("write"),
    );
    expect(valueOf(created).outcome).toBe("created");
    const again = await shard.putValue(
      "k",
      "two",
      { kind: "absent" },
      unique("write"),
    );
    expect(codeOf(again)).toBe("precondition_failed");
    expect((await read(shard, "k")).value).toBe("one");
  });

  it("writes only when the version still matches", async () => {
    const shard = await freshShard();
    const version = await put(shard, "k", "one");
    const ok = await shard.putValue(
      "k",
      "two",
      { kind: "version", version },
      unique("write"),
    );
    expect(valueOf(ok).outcome).toBe("updated");
    // The same condition again is now stale.
    const stale = await shard.putValue(
      "k",
      "three",
      {
        kind: "version",
        version,
      },
      unique("write"),
    );
    expect(codeOf(stale)).toBe("precondition_failed");
    expect((await read(shard, "k")).value).toBe("two");
  });

  it("refuses a version condition on an absent key", async () => {
    const shard = await freshShard();
    const result = await shard.putValue(
      "k",
      "v",
      {
        kind: "version",
        version: 1,
      },
      unique("write"),
    );
    expect(codeOf(result)).toBe("precondition_failed");
    expect((await read(shard, "k")).value).toBeNull();
  });

  it("deletes only when the version still matches", async () => {
    const shard = await freshShard();
    const version = await put(shard, "k", "one");
    await put(shard, "k", "two");
    const stale = await shard.deleteValue(
      "k",
      { kind: "version", version },
      unique("write"),
    );
    expect(codeOf(stale)).toBe("precondition_failed");
    expect((await read(shard, "k")).value).toBe("two");
    const current = (await read(shard, "k")).version as number;
    expect(
      valueOf(
        await shard.deleteValue(
          "k",
          { kind: "version", version: current },
          unique("write"),
        ),
      ).existed,
    ).toBe(true);
    expect((await read(shard, "k")).value).toBeNull();
  });
});

describe("duplicate delivery of a single-key write", () => {
  it("applies a put once, however often it arrives", async () => {
    const shard = await freshShard();
    const key = autoKey();
    const first = valueOf(
      await shard.putValue("k", "v1", { kind: "any" }, key),
    );
    const second = valueOf(
      await shard.putValue("k", "v1", { kind: "any" }, key),
    );
    expect(first.replayed).toBe(false);
    expect(second).toMatchObject({ version: first.version, replayed: true });
  });

  it("does not let a late duplicate undo a newer write", async () => {
    const shard = await freshShard();
    const key = autoKey();
    valueOf(await shard.putValue("k", "mine", { kind: "any" }, key));
    // Another client writes after that...
    await put(shard, "k", "theirs");
    // ...and then the first write is delivered a second time (its reply
    // was lost and it was retried). Applied again, it would silently
    // overwrite the newer value.
    valueOf(await shard.putValue("k", "mine", { kind: "any" }, key));
    expect((await read(shard, "k")).value).toBe("theirs");
  });

  it("does not let a late duplicate of a delete remove a re-created key", async () => {
    const shard = await freshShard();
    await put(shard, "k", "old");
    const key = autoKey();
    valueOf(await shard.deleteValue("k", { kind: "any" }, key));
    await put(shard, "k", "new");
    valueOf(await shard.deleteValue("k", { kind: "any" }, key));
    expect((await read(shard, "k")).value).toBe("new");
  });

  it("reports a replayed create as created, as the original was", async () => {
    const shard = await freshShard();
    const key = autoKey();
    const first = valueOf(
      await shard.putValue("new", "v", { kind: "any" }, key),
    );
    const retry = valueOf(
      await shard.putValue("new", "v", { kind: "any" }, key),
    );
    expect(first.outcome).toBe("created");
    expect(retry).toEqual({ ...first, replayed: true });
  });

  it("reports a replayed delete as having found the key", async () => {
    const shard = await freshShard();
    await put(shard, "k", "v");
    const key = autoKey();
    const first = valueOf(await shard.deleteValue("k", { kind: "any" }, key));
    const retry = valueOf(await shard.deleteValue("k", { kind: "any" }, key));
    expect(first.existed).toBe(true);
    expect(retry).toEqual({ ...first, replayed: true });
  });

  it("rejects a key reused for a different write", async () => {
    const shard = await freshShard();
    const key = autoKey();
    valueOf(await shard.putValue("k", "one", { kind: "any" }, key));
    const reused = await shard.putValue("k", "two", { kind: "any" }, key);
    expect(codeOf(reused)).toBe("idempotency_conflict");
  });
});

describe("lost update", () => {
  /** Adds one to a counter the way a careless client would. */
  async function blindIncrement(shard: ShardStub, key: string): Promise<void> {
    const seen = await read(shard, key);
    await put(shard, key, String(Number(seen.value ?? "0") + 1));
  }

  /** Adds one, retrying when another writer got in between. */
  async function safeIncrement(shard: ShardStub, key: string): Promise<number> {
    for (let attempt = 1; ; attempt++) {
      const seen = await read(shard, key);
      const result = await shard.putValue(
        key,
        String(Number(seen.value ?? "0") + 1),
        seen.version === null
          ? { kind: "absent" }
          : { kind: "version", version: seen.version },
        unique("write"),
      );
      if (result.ok) {
        return attempt;
      }
      expect(result.error.code).toBe("precondition_failed");
    }
  }

  it("happens with unconditional writes (the anomaly being prevented)", async () => {
    const shard = await freshShard();
    await put(shard, "counter", "0");
    // Ten clients read, then all write what they computed.
    await Promise.all(
      Array.from({ length: 10 }, () => blindIncrement(shard, "counter")),
    );
    // Updates were overwritten: the counter is short.
    expect(Number((await read(shard, "counter")).value)).toBeLessThan(10);
  });

  it("is refused by a conditional write", async () => {
    const shard = await freshShard();
    const version = await put(shard, "counter", "0");
    // Two clients both read version `version`, both try to write "1".
    const results = await Promise.all([
      shard.putValue(
        "counter",
        "1",
        { kind: "version", version },
        unique("write"),
      ),
      shard.putValue(
        "counter",
        "1",
        { kind: "version", version },
        unique("write"),
      ),
    ]);
    expect(results.map(codeOf).sort()).toEqual(["ok", "precondition_failed"]);
  });

  it("cannot happen when clients retry on a failed condition", async () => {
    const shard = await freshShard();
    const CLIENTS = 12;
    const attempts = await Promise.all(
      Array.from({ length: CLIENTS }, () => safeIncrement(shard, "counter")),
    );
    expect((await read(shard, "counter")).value).toBe(String(CLIENTS));
    // The test only means something if clients really did collide.
    expect(Math.max(...attempts)).toBeGreaterThan(1);
  });
});

describe("write skew", () => {
  // The textbook case: two doctors are on call, and the rule is that at
  // least one must stay on call. Each may go off call only after checking
  // that the other is still on.
  const ALICE = "{oncall}:alice";
  const BOB = "{oncall}:bob";

  async function startShift(shard: ShardStub): Promise<KvItem[]> {
    valueOf(
      await shard.commitKeys(
        txn(
          [],
          [
            { key: ALICE, value: "on" },
            { key: BOB, value: "on" },
          ],
        ),
        REQUEST_ID,
      ),
    );
    return [...valueOf(await shard.readKeys([ALICE, BOB], null)).items];
  }

  async function onCall(shard: ShardStub): Promise<number> {
    const { items } = valueOf(await shard.readKeys([ALICE, BOB], null));
    return items.filter((item) => item.value === "on").length;
  }

  it("happens when a transaction validates only what it writes (the anomaly)", async () => {
    const shard = await freshShard();
    const [alice, bob] = (await startShift(shard)) as [KvItem, KvItem];
    // Each checks the other is on call, but only declares its own key.
    const results = await Promise.all([
      shard.commitKeys(
        txn(
          [{ key: ALICE, version: alice.version }],
          [{ key: ALICE, value: "off" }],
        ),
        REQUEST_ID,
      ),
      shard.commitKeys(
        txn([{ key: BOB, version: bob.version }], [{ key: BOB, value: "off" }]),
        REQUEST_ID,
      ),
    ]);
    expect(results.map(codeOf)).toEqual(["ok", "ok"]);
    // Both committed, and nobody is on call: the rule is broken.
    expect(await onCall(shard)).toBe(0);
  });

  it("is prevented when the commit lists everything it read", async () => {
    const shard = await freshShard();
    const [alice, bob] = (await startShift(shard)) as [KvItem, KvItem];
    const sawBothOnCall: KvRead[] = [
      { key: ALICE, version: alice.version },
      { key: BOB, version: bob.version },
    ];
    const results = await Promise.all([
      shard.commitKeys(
        txn(sawBothOnCall, [{ key: ALICE, value: "off" }]),
        REQUEST_ID,
      ),
      shard.commitKeys(
        txn(sawBothOnCall, [{ key: BOB, value: "off" }]),
        REQUEST_ID,
      ),
    ]);
    // Exactly one wins; the other learns that what it read is out of date.
    expect(results.map(codeOf).sort()).toEqual(["ok", "transaction_conflict"]);
    expect(await onCall(shard)).toBe(1);
  });

  it("refuses a commit when a key it only read has been deleted or created", async () => {
    const shard = await freshShard();
    const [alice] = (await startShift(shard)) as [KvItem, KvItem];
    const guard = "{oncall}:locked";

    // Read "guard is absent", then someone creates it.
    const sawNoGuard: KvRead[] = [{ key: guard, version: null }];
    await put(shard, guard, "yes");
    expect(
      codeOf(
        await shard.commitKeys(
          txn(sawNoGuard, [{ key: ALICE, value: "off" }]),
          REQUEST_ID,
        ),
      ),
    ).toBe("transaction_conflict");

    // Read alice at her version, then she is deleted.
    valueOf(await shard.deleteValue(ALICE, { kind: "any" }, autoKey()));
    expect(
      codeOf(
        await shard.commitKeys(
          txn(
            [{ key: ALICE, version: alice.version }],
            [{ key: BOB, value: "off" }],
          ),
          REQUEST_ID,
        ),
      ),
    ).toBe("transaction_conflict");
    expect((await read(shard, BOB)).value).toBe("on");
  });
});

describe("transactions", () => {
  it("writes all keys atomically at one version", async () => {
    const shard = await freshShard();
    const outcome = valueOf(
      await shard.commitKeys(
        txn(
          [],
          [
            { key: "{t}:a", value: "1" },
            { key: "{t}:b", value: "2" },
          ],
        ),
        REQUEST_ID,
      ),
    );
    const { items } = valueOf(await shard.readKeys(["{t}:a", "{t}:b"], null));
    expect(items.map((item) => item.version)).toEqual([
      outcome.snapshot,
      outcome.snapshot,
    ]);
  });

  it("writes nothing when validation fails", async () => {
    const shard = await freshShard();
    await put(shard, "{t}:a", "old");
    const result = await shard.commitKeys(
      txn(
        [{ key: "{t}:a", version: 999 }],
        [
          { key: "{t}:a", value: "new" },
          { key: "{t}:b", value: "new" },
        ],
      ),
      REQUEST_ID,
    );
    expect(codeOf(result)).toBe("transaction_conflict");
    expect((await read(shard, "{t}:a")).value).toBe("old");
    expect((await read(shard, "{t}:b")).value).toBeNull();
  });

  it("can delete keys, and deleting a missing key is harmless", async () => {
    const shard = await freshShard();
    await put(shard, "{t}:a", "1");
    valueOf(
      await shard.commitKeys(
        txn(
          [],
          [
            { key: "{t}:a", value: null },
            { key: "{t}:never-existed", value: null },
          ],
        ),
        REQUEST_ID,
      ),
    );
    expect((await read(shard, "{t}:a")).value).toBeNull();
  });

  it("replays a retried commit instead of failing its own validation", async () => {
    const shard = await freshShard();
    const version = await put(shard, "{t}:a", "old");
    const commit = txn(
      [{ key: "{t}:a", version }],
      [{ key: "{t}:a", value: "new" }],
    );

    const first = valueOf(await shard.commitKeys(commit, REQUEST_ID));
    expect(first.replayed).toBe(false);
    // The retry's read version is stale by now -- because of its own first
    // attempt. It must get the stored result, not a conflict.
    await evictDurableObject(shard);
    const retry = valueOf(await shard.commitKeys(commit, REQUEST_ID));
    expect(retry).toEqual({ ...first, replayed: true });
    expect((await read(shard, "{t}:a")).version).toBe(first.snapshot);
  });

  it("rejects an idempotency key reused for a different transaction", async () => {
    const shard = await freshShard();
    const key = unique("txn");
    valueOf(
      await shard.commitKeys(
        txn([], [{ key: "{t}:a", value: "1" }], key),
        REQUEST_ID,
      ),
    );
    const reused = await shard.commitKeys(
      txn([], [{ key: "{t}:a", value: "2" }], key),
      REQUEST_ID,
    );
    expect(codeOf(reused)).toBe("idempotency_conflict");
    expect((await read(shard, "{t}:a")).value).toBe("1");
  });

  it.each([
    ["no writes", txn([], [])],
    [
      "too many writes",
      txn(
        [],
        Array.from({ length: MAX_TXN_WRITES + 1 }, (_, index) => ({
          key: `{t}:${index}`,
          value: "v",
        })),
      ),
    ],
    [
      "too many reads",
      txn(
        Array.from({ length: MAX_TXN_READS + 1 }, (_, index) => ({
          key: `{t}:${index}`,
          version: null,
        })),
        [{ key: "{t}:a", value: "v" }],
      ),
    ],
    [
      "a key written twice",
      txn(
        [],
        [
          { key: "{t}:a", value: "1" },
          { key: "{t}:a", value: "2" },
        ],
      ),
    ],
    [
      "a read version of zero",
      txn([{ key: "{t}:a", version: 0 }], [{ key: "{t}:a", value: "v" }]),
    ],
    ["an empty key", txn([], [{ key: "", value: "v" }])],
  ])("rejects %s", async (_label, commit) => {
    const shard = await freshShard();
    expect(codeOf(await shard.commitKeys(commit, REQUEST_ID))).toBe(
      "invalid_request",
    );
  });

  it("rejects keys from different slots", async () => {
    const shard = await freshShard();
    const [a] = keysInSlot(1, 1) as [string];
    const [b] = keysInSlot(2, 1) as [string];
    const result = await shard.commitKeys(
      txn(
        [],
        [
          { key: a, value: "1" },
          { key: b, value: "2" },
        ],
      ),
      REQUEST_ID,
    );
    expect(codeOf(result)).toBe("keys_not_colocated");
    // A key that is only read counts too.
    expect(
      codeOf(
        await shard.commitKeys(
          txn([{ key: b, version: null }], [{ key: a, value: "1" }]),
          REQUEST_ID,
        ),
      ),
    ).toBe("keys_not_colocated");
    expect((await read(shard, a)).value).toBeNull();
  });
});

describe("snapshot reads", () => {
  it("shows the slot exactly as it was at an earlier commit", async () => {
    const shard = await freshShard();
    const first = valueOf(
      await shard.commitKeys(
        txn(
          [],
          [
            { key: "{s}:a", value: "a1" },
            { key: "{s}:b", value: "b1" },
          ],
        ),
        REQUEST_ID,
      ),
    ).snapshot;
    await put(shard, "{s}:a", "a2");
    valueOf(await shard.deleteValue("{s}:b", { kind: "any" }, autoKey()));
    await put(shard, "{s}:c", "c1");

    const then = valueOf(
      await shard.readKeys(["{s}:a", "{s}:b", "{s}:c"], first),
    );
    expect(then.snapshot).toBe(first);
    expect(then.items.map((item) => item.value)).toEqual(["a1", "b1", null]);

    const now = valueOf(
      await shard.readKeys(["{s}:a", "{s}:b", "{s}:c"], null),
    );
    expect(now.items.map((item) => item.value)).toEqual(["a2", null, "c1"]);
    expect(now.snapshot).toBeGreaterThan(first);

    // Snapshot 0 is the empty slot.
    const empty = valueOf(await shard.readKeys(["{s}:a"], 0));
    expect(empty.items[0]?.value).toBeNull();
  });

  it("never shows a half-applied transaction", async () => {
    const shard = await freshShard();
    const TOTAL = 1_000;
    valueOf(
      await shard.commitKeys(
        txn(
          [],
          [
            { key: "{bank}:x", value: String(TOTAL) },
            { key: "{bank}:y", value: "0" },
          ],
        ),
        REQUEST_ID,
      ),
    );
    // A stream of transactions moves value between x and y...
    const writers = Array.from({ length: 20 }, (_, index) =>
      shard.commitKeys(
        txn(
          [],
          [
            { key: "{bank}:x", value: String(TOTAL - index - 1) },
            { key: "{bank}:y", value: String(index + 1) },
          ],
        ),
        REQUEST_ID,
      ),
    );
    // ...while readers look at both keys. Every view must add up.
    const readers = Array.from({ length: 20 }, () =>
      shard.readKeys(["{bank}:x", "{bank}:y"], null),
    );
    const views = (await Promise.all([...writers, ...readers])).slice(20);
    for (const view of views as Result<{ items: KvItem[] }>[]) {
      const [x, y] = valueOf(view).items;
      expect(Number(x?.value) + Number(y?.value)).toBe(TOTAL);
    }
    // And so must every historical snapshot.
    for (let snapshot = 1; snapshot <= 21; snapshot++) {
      const { items } = valueOf(
        await shard.readKeys(["{bank}:x", "{bank}:y"], snapshot),
      );
      expect(Number(items[0]?.value) + Number(items[1]?.value)).toBe(TOTAL);
    }
  });

  it("rejects a snapshot from the future and malformed requests", async () => {
    const shard = await freshShard();
    const version = await put(shard, "{s}:a", "1");
    for (const snapshot of [version + 1, -1, 1.5]) {
      expect(codeOf(await shard.readKeys(["{s}:a"], snapshot))).toBe(
        "invalid_request",
      );
    }
    expect(codeOf(await shard.readKeys([], null))).toBe("invalid_request");
    const tooMany = Array.from(
      { length: MAX_READ_KEYS + 1 },
      (_, index) => `{s}:${index}`,
    );
    expect(codeOf(await shard.readKeys(tooMany, null))).toBe("invalid_request");
    const [other] = keysInSlot((slotOf("{s}:a") + 1) % 256, 1) as [string];
    expect(codeOf(await shard.readKeys(["{s}:a", other], null))).toBe(
      "keys_not_colocated",
    );
  });

  it("survives eviction: history is in SQLite, not in memory", async () => {
    const shard = await freshShard();
    const first = await put(shard, "{s}:a", "old");
    await put(shard, "{s}:a", "new");
    await evictDurableObject(shard);
    const then = valueOf(await shard.readKeys(["{s}:a"], first));
    expect(then.items[0]?.value).toBe("old");
  });
});

describe("garbage collection of old versions", () => {
  /** Pretends every stored version was written and superseded long ago. */
  async function ageEverything(shard: ShardStub): Promise<void> {
    const longAgo = runtimeNow() - VERSION_RETENTION_MS - 1_000;
    await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE kv_versions SET written_at = ?, superseded_at = CASE WHEN superseded_seq IS NULL THEN NULL ELSE ? END",
        longAgo,
        longAgo,
      );
    });
  }

  function versionRows(shard: ShardStub): Promise<number> {
    return runInDurableObject(
      shard,
      (_instance: Shard, state) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM kv_versions")
          .one().n,
    );
  }

  it("drops expired versions on a later write and expires their snapshots", async () => {
    const shard = await freshShard();
    const first = await put(shard, "{g}:a", "v1");
    const second = await put(shard, "{g}:a", "v2");
    await put(shard, "{g}:a", "v3");
    expect(await versionRows(shard)).toBe(3);

    await ageEverything(shard);
    // Any commit in the slot does a bounded amount of cleaning.
    const latest = await put(shard, "{g}:other", "x");

    // v1 and v2 are gone; v3 (current) stays however old it is.
    expect(await versionRows(shard)).toBe(2);
    expect((await read(shard, "{g}:a")).value).toBe("v3");

    // Snapshots that needed the dropped versions say so instead of lying.
    for (const expired of [first, second]) {
      expect(codeOf(await shard.readKeys(["{g}:a"], expired))).toBe(
        "snapshot_expired",
      );
    }
    // Snapshots from the floor upwards still work.
    const recent = valueOf(await shard.readKeys(["{g}:a"], latest));
    expect(recent.items[0]?.value).toBe("v3");
  });

  it("keeps versions that are still within the retention time", async () => {
    const shard = await freshShard();
    const first = await put(shard, "{g}:a", "v1");
    await put(shard, "{g}:a", "v2");
    await put(shard, "{g}:other", "x");
    expect(await versionRows(shard)).toBe(3);
    expect(
      valueOf(await shard.readKeys(["{g}:a"], first)).items[0]?.value,
    ).toBe("v1");
  });

  it("removes the tombstone of a key deleted long ago", async () => {
    const shard = await freshShard();
    await put(shard, "{g}:a", "v1");
    valueOf(await shard.deleteValue("{g}:a", { kind: "any" }, autoKey()));
    await ageEverything(shard);
    await put(shard, "{g}:other", "x");
    // Only the unrelated key remains; the deleted key left no rows behind.
    expect(await versionRows(shard)).toBe(1);
    expect((await read(shard, "{g}:a")).value).toBeNull();
    // Re-creating it still yields a fresh, higher version.
    expect(await put(shard, "{g}:a", "again")).toBeGreaterThan(3);
  });
});

describe("history and a slot move", () => {
  it("moves versions, the sequence and commit records with the slot", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const slot = slotOf("{m}:a");
    const first = await put(source, "{m}:a", "old");
    const commit = txn(
      [{ key: "{m}:a", version: first }],
      [
        { key: "{m}:a", value: "new" },
        { key: "{m}:b", value: "b" },
      ],
    );
    const committed = valueOf(await source.commitKeys(commit, REQUEST_ID));

    await moveSlot(source, target, slot, 2);

    // Current values and their versions are unchanged.
    expect(await read(target, "{m}:a")).toEqual({
      key: "{m}:a",
      value: "new",
      version: committed.snapshot,
    });
    // An old snapshot still reads on the new owner.
    expect(
      valueOf(await target.readKeys(["{m}:a"], first)).items[0]?.value,
    ).toBe("old");
    // A retry of the commit is recognised there too.
    expect(valueOf(await target.commitKeys(commit, REQUEST_ID))).toEqual({
      ...committed,
      replayed: true,
    });
    // The sequence continues; versions stay comparable across the move.
    expect(await put(target, "{m}:a", "newer")).toBe(committed.snapshot + 1);
    // A condition on the pre-move version is correctly stale.
    expect(
      codeOf(
        await target.putValue(
          "{m}:a",
          "x",
          {
            kind: "version",
            version: committed.snapshot,
          },
          unique("write"),
        ),
      ),
    ).toBe("precondition_failed");
  });
});

describe("replayed single-key writes", () => {
  it("report what the original write found even after old versions are collected", async () => {
    const shard = await freshShard();
    const key = unique("gc");
    const any = { kind: "any" } as const;
    valueOf(await shard.putValue(key, "a", any, autoKey()));
    const clientKey = unique("client");
    const first = valueOf(await shard.putValue(key, "b", any, clientKey));
    expect(first.outcome).toBe("updated");
    // The superseded version is garbage-collected while the idempotency
    // record (kept a day for a client key) is still there.
    await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "DELETE FROM kv_versions WHERE key = ? AND seq < ?",
        key,
        first.version,
      );
    });
    const retry = valueOf(await shard.putValue(key, "b", any, clientKey));
    expect(retry).toEqual({ ...first, replayed: true });

    const gone = unique("client");
    const deleted = valueOf(await shard.deleteValue(key, any, gone));
    expect(deleted.existed).toBe(true);
    await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "DELETE FROM kv_versions WHERE key = ? AND seq < ?",
        key,
        deleted.snapshot,
      );
    });
    expect(valueOf(await shard.deleteValue(key, any, gone)).existed).toBe(true);
  });
});
