/**
 * The key-value change feed: GET /kv-changes and the shard's kvChanges
 * (src/kv/kv.ts readChanges). Each case is one the model in
 * specs/change-feed.spock checks: pages that stop early skip nothing, a
 * cursor survives a slot move, collected history answers cursor_expired,
 * and prepared writes are not shown.
 */

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { unwrap } from "../../src/core/errors";
import {
  collectGarbage,
  readChanges,
  VERSION_RETENTION_MS,
} from "../../src/kv/kv";
import { slotOf } from "../../src/slots/partition";
import { decodeChangeCursor, encodeChangeCursor } from "../../src/routes/kv";
import type { Shard } from "../../src/shard/shard";
import {
  directory,
  finishRebalance,
  planRebalance,
  resetCluster,
  shardStub,
  status,
} from "../support/cluster";
import {
  ALL_SLOTS,
  autoKey,
  call,
  callJson,
  freshShard,
  initialOwner,
  moveSlot,
  unassignedShard,
  unique,
  waitingForWrite,
  type ErrorBody,
} from "../support/helpers";
import { INITIAL_SHARD_COUNT, ownerOfSlot } from "../../src/cluster/shard-map";
import { runtimeNow, stopwatch } from "../support/clock";

beforeEach(async () => {
  await resetCluster();
  await directory().getMap();
});

interface Change {
  key: string;
  version: number;
  value?: string;
  deleted?: true;
  large?: true;
  size?: number;
  expiresAt?: number;
}

interface Page {
  slot: number;
  cursor: string;
  changes: Change[];
  more: boolean;
}

async function changes(query: string): Promise<Page> {
  const response = await call(`/kv-changes?${query}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

function feed(prefix: string, cursor?: string, extra = ""): Promise<Page> {
  const at = cursor === undefined ? "" : `&cursor=${cursor}`;
  return changes(`prefix=${encodeURIComponent(prefix)}${at}${extra}`);
}

async function put(key: string, value: string): Promise<void> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: value,
  });
  expect(response.status, await response.text()).toBeLessThan(300);
}

async function remove(key: string): Promise<void> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "DELETE",
  });
  expect(response.status).toBe(204);
}

async function commit(
  writes: { key: string; value: string | null }[],
): Promise<void> {
  const response = await callJson(
    "POST",
    "/transactions/commit",
    {
      writes: writes.map(({ key, value }) =>
        value === null ? { key, delete: true } : { key, value },
      ),
    },
    { "idempotency-key": unique("feed-txn") },
  );
  expect(response.status, await response.text()).toBeLessThan(300);
}

/** Reads the feed page by page until it has nothing more. */
async function drain(
  prefix: string,
  cursor: string,
  limit: number,
): Promise<{ changes: Change[]; cursor: string; pages: number }> {
  const all: Change[] = [];
  let pages = 0;
  for (;;) {
    const page = await feed(prefix, cursor, `&limit=${limit}`);
    pages += 1;
    all.push(...page.changes);
    cursor = page.cursor;
    if (!page.more) {
      return { changes: all, cursor, pages };
    }
  }
}

describe("GET /kv-changes", () => {
  it("starts at the head, then reports puts, deletes and multi-key commits in commit order", async () => {
    const tag = `{${unique("feed")}}`;
    const prefix = `${tag}:doc:`;
    const head = await feed(prefix);
    expect(head.changes).toEqual([]);
    expect(head.more).toBe(false);
    expect(head.slot).toBe(slotOf(prefix));

    await put(`${prefix}a`, "1");
    await put(`${tag}:other`, "not under the prefix");
    await put(`${prefix}b`, "2");
    await remove(`${prefix}a`);
    // Deleting a key that is not there records nothing.
    await remove(`${prefix}never`);
    await commit([
      { key: `${prefix}c`, value: "3" },
      { key: `${prefix}b`, value: null },
    ]);

    const page = await feed(prefix, head.cursor);
    expect(page.more).toBe(false);
    const shown = page.changes.map(({ key, value, deleted }) => ({
      key,
      ...(deleted ? { deleted } : { value }),
    }));
    expect(shown).toEqual([
      { key: `${prefix}a`, value: "1" },
      { key: `${prefix}b`, value: "2" },
      { key: `${prefix}a`, deleted: true },
      // One commit: one version, its keys in key order.
      { key: `${prefix}b`, deleted: true },
      { key: `${prefix}c`, value: "3" },
    ]);
    const versions = page.changes.map((change) => change.version);
    expect(versions[3]).toBe(versions[4]);
    expect(versions.slice(0, 4)).toEqual(versions.slice(0, 4).toSorted());

    // Nothing new: the same cursor comes back, with no changes.
    const again = await feed(prefix, page.cursor);
    expect(again.changes).toEqual([]);
    expect(again.cursor).toBe(page.cursor);
  });

  it("shows its own part of a multi-slot transaction, once it commits", async () => {
    const left = `{${unique("left")}}:`;
    let right = `{${unique("right")}}:`;
    while (slotOf(right) === slotOf(left)) {
      right = `{${unique("right")}}:`;
    }
    const leftHead = await feed(left);
    const rightHead = await feed(right);
    await commit([
      { key: `${left}x`, value: "L" },
      { key: `${right}y`, value: "R" },
    ]);
    const leftPage = await feed(left, leftHead.cursor);
    const rightPage = await feed(right, rightHead.cursor);
    expect(leftPage.changes.map((change) => change.key)).toEqual([`${left}x`]);
    expect(rightPage.changes.map((change) => change.key)).toEqual([
      `${right}y`,
    ]);
  });

  it("pages by limit without skipping, and never splits a commit", async () => {
    const prefix = `{${unique("pages")}}:`;
    const head = await feed(prefix);
    const keys = Array.from({ length: 7 }, (_, index) => `${prefix}${index}`);
    for (const key of keys) {
      await put(key, `v${key}`);
    }
    // A commit of three keys, more than one page holds.
    await commit([
      { key: `${prefix}t1`, value: "t" },
      { key: `${prefix}t2`, value: "t" },
      { key: `${prefix}t3`, value: "t" },
    ]);
    const first = await feed(prefix, head.cursor, "&limit=2");
    expect(first.changes.map((change) => change.key)).toEqual(keys.slice(0, 2));
    expect(first.more).toBe(true);

    const { changes: rest, pages } = await drain(prefix, first.cursor, 2);
    expect(rest.map((change) => change.key)).toEqual([
      ...keys.slice(2),
      `${prefix}t1`,
      `${prefix}t2`,
      `${prefix}t3`,
    ]);
    // Two pages of two puts; then the last put, and the commit of three
    // whole although the page holds two.
    expect(pages).toBe(3);
  });

  it("marks large values, and reports a time-to-live", async () => {
    const prefix = `{${unique("large")}}:`;
    const head = await feed(prefix);
    await put(`${prefix}big`, "x".repeat(70_000));
    const response = await call(`/kv/${encodeURIComponent(`${prefix}ttl`)}`, {
      method: "PUT",
      body: "soon",
      headers: { "x-stratadb-ttl": "60" },
    });
    expect(response.status).toBe(201);
    const page = await feed(prefix, head.cursor);
    expect(page.changes[0]).toMatchObject({
      key: `${prefix}big`,
      large: true,
      size: 70_000,
    });
    expect(page.changes[0]).not.toHaveProperty("value");
    expect(page.changes[1]?.value).toBe("soon");
    expect(page.changes[1]?.expiresAt).toBeGreaterThan(runtimeNow());
  });

  it("validates the prefix, the cursor, the limit and the wait", async () => {
    const prefix = `{${unique("bad")}}:`;
    const head = await feed(prefix);
    let other = `{${unique("other")}}:`;
    while (slotOf(other) === slotOf(prefix)) {
      other = `{${unique("other")}}:`;
    }
    const otherHead = await feed(other);
    const encoded = encodeURIComponent(prefix);
    for (const query of [
      "",
      "prefix=user:",
      `prefix=${encoded}&cursor=nonsense`,
      `prefix=${encoded}&cursor=2.0.0`,
      `prefix=${encoded}&cursor=${otherHead.cursor}`,
      `prefix=${encoded}&cursor=1.0.zzzzzzzzzzz`,
      `prefix=${encoded}&limit=0`,
      `prefix=${encoded}&limit=1001`,
      `prefix=${encoded}&wait=26`,
      `prefix=${encoded}&wait=-1`,
    ]) {
      const response = await call(`/kv-changes?${query}`);
      expect(response.status, query).toBe(400);
      expect((await response.json<ErrorBody>()).error).toBe("invalid_request");
    }
    expect((await feed(prefix, head.cursor, "&wait=0")).changes).toEqual([]);
    const post = await call(`/kv-changes?prefix=${encoded}`, {
      method: "POST",
    });
    expect(post.status).toBe(405);
  });

  it("answers cursor_expired for a cursor ahead of the slot's history", async () => {
    const prefix = `{${unique("ahead")}}:`;
    const ahead = encodeChangeCursor(slotOf(prefix), 1_000_000);
    const response = await call(
      `/kv-changes?prefix=${encodeURIComponent(prefix)}&cursor=${ahead}`,
    );
    expect(response.status).toBe(410);
    expect((await response.json<ErrorBody>()).error).toBe("cursor_expired");
  });

  it("long-polls: a wait ends when a commit lands under the prefix", async () => {
    const prefix = `{${unique("poll")}}:`;
    const head = await feed(prefix);
    const elapsed = await stopwatch();
    const waiting = feed(prefix, head.cursor, "&wait=20");
    // A commit of another prefix of the same slot (or none) does not end
    // it; this one does.
    await waitingForWrite(shardStub(initialOwner(prefix)));
    await put(`${prefix}k`, "woke");
    const page = await waiting;
    expect(page.changes.map((change) => change.value)).toEqual(["woke"]);
    expect(await elapsed()).toBeLessThan(15_000);
  });

  it("keeps its cursor across a slot move", async () => {
    const plan = unwrap(await planRebalance(INITIAL_SHARD_COUNT + 1));
    expect(plan.plannedMoves).toBeGreaterThan(0);
    const [move] = (await status()).moves;
    if (move === undefined) {
      throw new Error("no move planned");
    }
    let prefix = `{${unique("moving")}}:`;
    while (slotOf(prefix) !== move.slot) {
      prefix = `{${unique("moving")}}:`;
    }
    const before = ownerOfSlot(await directory().getMap(), move.slot);
    const head = await feed(prefix);
    await put(`${prefix}1`, "before");
    const first = await feed(prefix, head.cursor);
    expect(first.changes.map((change) => change.value)).toEqual(["before"]);
    await put(`${prefix}2`, "during");
    await finishRebalance();
    expect(ownerOfSlot(await directory().getMap(), move.slot)).not.toBe(before);
    await put(`${prefix}3`, "after");
    const second = await feed(prefix, first.cursor);
    expect(second.changes.map((change) => change.value)).toEqual([
      "during",
      "after",
    ]);
  });
});

describe("Shard.kvChanges", () => {
  async function head(
    shard: DurableObjectStub<Shard>,
    prefix: string,
  ): Promise<number> {
    return unwrap(
      await shard.kvChanges({ prefix, from: null, limit: 10, waitMs: 0 }),
    ).cursor;
  }

  it("serves the same cursor at the move's target, and refuses at the source", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const prefix = `{${unique("slot")}}:`;
    const slot = slotOf(prefix);
    const start = await head(source, prefix);
    unwrap(
      await source.putValue(`${prefix}a`, "1", { kind: "any" }, autoKey()),
    );
    await moveSlot(source, target, slot, 2, async () => {
      // Written during the live copy: reaches the target as a change.
      unwrap(
        await source.putValue(`${prefix}b`, "2", { kind: "any" }, autoKey()),
      );
    });
    const refused = await source.kvChanges({
      prefix,
      from: start,
      limit: 10,
      waitMs: 0,
    });
    expect(refused.ok ? null : refused.error.code).toBe("stale_map");
    const page = unwrap(
      await target.kvChanges({ prefix, from: start, limit: 10, waitMs: 0 }),
    );
    expect(page.changes.map((change) => change.value)).toEqual(["1", "2"]);
    expect(page.cursor).toBe(await head(target, prefix));
  });

  it("answers cursor_expired once collection took history after the cursor", async () => {
    const shard = await freshShard();
    const prefix = `{${unique("gc")}}:`;
    const key = `${prefix}k`;
    const start = await head(shard, prefix);
    unwrap(await shard.putValue(key, "1", { kind: "any" }, autoKey()));
    unwrap(await shard.putValue(key, "2", { kind: "any" }, autoKey()));
    const middle = await head(shard, prefix);
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      const later = runtimeNow() + VERSION_RETENTION_MS + 1_000;
      state.storage.transactionSync(() =>
        collectGarbage(sql, slotOf(key), later),
      );
      // The first version is gone: a feed from before it cannot be served.
      expect(() =>
        readChanges(sql, { prefix, from: start, limit: 10 }),
      ).toThrowError(expect.objectContaining({ code: "cursor_expired" }));
      // From where it was superseded on, the feed is whole.
      expect(
        readChanges(sql, { prefix, from: middle, limit: 10 }).changes,
      ).toEqual([]);
    });
    const refused = await shard.kvChanges({
      prefix,
      from: start,
      limit: 10,
      waitMs: 0,
    });
    expect(refused.ok ? null : refused.error.code).toBe("cursor_expired");
  });

  it("raises the floor past a key's only version when it expires and is collected", async () => {
    const shard = await freshShard();
    const prefix = `{${unique("ttl")}}:`;
    const key = `${prefix}k`;
    const start = await head(shard, prefix);
    unwrap(
      await shard.putValue(key, "brief", { kind: "any" }, autoKey(), {
        ttlMs: 1_000,
      }),
    );
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      const later = runtimeNow() + VERSION_RETENTION_MS + 10_000;
      state.storage.transactionSync(() =>
        collectGarbage(sql, slotOf(key), later),
      );
      expect(
        sql.exec("SELECT 1 FROM kv_versions WHERE key = ?", key).toArray(),
      ).toHaveLength(0);
      // Without the floor at the collected version, this would answer an
      // empty page at the head: the put never seen, and no error.
      expect(() =>
        readChanges(sql, { prefix, from: start, limit: 10 }),
      ).toThrowError(expect.objectContaining({ code: "cursor_expired" }));
    });
  });

  it("never shows a prepared transaction part", async () => {
    const shard = await freshShard();
    const prefix = `{${unique("prep")}}:`;
    const key = `${prefix}k`;
    const start = await head(shard, prefix);
    const txnId = unique("txn");
    // An attempt number is at least the time it was made (coordinator.ts).
    const attempt = runtimeNow();
    unwrap(
      await shard.prepareKvPart(
        {
          txnId,
          slot: slotOf(key),
          attempt,
          reads: [],
          writes: [{ key, value: "pending" }],
          fingerprint: "f",
          peers: [],
        },
        "request",
      ),
    );
    const pending = unwrap(
      await shard.kvChanges({ prefix, from: start, limit: 10, waitMs: 0 }),
    );
    expect(pending.changes).toEqual([]);
    expect(pending.cursor).toBe(start);
    unwrap(
      await shard.commitKvPart(
        { txnId, slot: slotOf(key), attempt },
        "request",
      ),
    );
    const committed = unwrap(
      await shard.kvChanges({ prefix, from: start, limit: 10, waitMs: 0 }),
    );
    expect(committed.changes.map((change) => change.value)).toEqual([
      "pending",
    ]);
  });

  it("wakes a waiting read at a commit in its slot", async () => {
    const shard = await freshShard();
    const prefix = `{${unique("wake")}}:`;
    const start = await head(shard, prefix);
    const waiting = shard.kvChanges({
      prefix,
      from: start,
      limit: 10,
      waitMs: 20_000,
    });
    await waitingForWrite(shard);
    unwrap(
      await shard.putValue(`${prefix}k`, "now", { kind: "any" }, autoKey()),
    );
    const page = unwrap(await waiting);
    expect(page.changes.map((change) => change.value)).toEqual(["now"]);
  });

  it("ends a wait at its deadline with the cursor other prefixes moved", async () => {
    const shard = await freshShard();
    const prefix = `{${unique("quiet")}}:`;
    // Another prefix in the same slot.
    let other = `{${unique("noisy")}}:`;
    while (slotOf(other) !== slotOf(prefix)) {
      other = `{${unique("noisy")}}:`;
    }
    const start = await head(shard, prefix);
    const waiting = shard.kvChanges({
      prefix,
      from: start,
      limit: 10,
      waitMs: 300,
    });
    unwrap(await shard.putValue(`${other}k`, "x", { kind: "any" }, autoKey()));
    const page = unwrap(await waiting);
    expect(page.changes).toEqual([]);
    expect(page.cursor).toBe(start + 1);
  });

  it("loses nothing when the shard is evicted mid-wait", async () => {
    const name = unique("evicted-shard");
    // A new stub for every call after the reset, as the router makes.
    const stub = (): DurableObjectStub<Shard> => env.SHARD.getByName(name);
    await stub().assignSlots(ALL_SLOTS, 1);
    const prefix = `{${unique("evict")}}:`;
    const start = await head(stub(), prefix);
    const elapsed = await stopwatch();
    const waiting = stub()
      .kvChanges({ prefix, from: start, limit: 10, waitMs: 20_000 })
      .then(
        (result) => ({ settled: "answered" as const, result }),
        () => ({ settled: "failed" as const }),
      );
    await waitingForWrite(stub());
    // Resets the object as an eviction or a deploy does, its in-memory
    // waiters with it (evictDurableObject would wait for the call).
    await runInDurableObject(stub(), (_instance, state) => {
      state.abort("evicted by the test");
    }).catch(() => undefined);
    // The wait ends early, and the call fails: the router retries it with
    // the same cursor, which nothing has moved.
    const ended = await waiting;
    expect(ended.settled).toBe("failed");
    expect(await elapsed()).toBeLessThan(10_000);
    unwrap(
      await stub().putValue(`${prefix}k`, "after", { kind: "any" }, autoKey()),
    );
    const page = unwrap(
      await stub().kvChanges({ prefix, from: start, limit: 10, waitMs: 0 }),
    );
    expect(page.changes.map((change) => change.value)).toEqual(["after"]);
  });

  it("refuses a bad wait or limit", async () => {
    const shard = await freshShard();
    const prefix = `{${unique("args")}}:`;
    for (const request of [
      { prefix, from: null, limit: 10, waitMs: -1 },
      { prefix, from: null, limit: 0, waitMs: 0 },
      { prefix: "no-tag", from: null, limit: 10, waitMs: 0 },
      { prefix, from: -1, limit: 10, waitMs: 0 },
    ]) {
      const result = await shard.kvChanges(request);
      expect(result.ok ? null : result.error.code).toBe("invalid_request");
    }
  });
});

describe("change cursors", () => {
  it("round-trip, and name their slot", () => {
    const cursor = encodeChangeCursor(255, Number.MAX_SAFE_INTEGER);
    expect(decodeChangeCursor(cursor, 255)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => decodeChangeCursor(cursor, 3)).toThrowError(
      expect.objectContaining({ code: "invalid_request" }),
    );
    expect(encodeChangeCursor(0, 0)).toBe("1.0.0");
  });
});
