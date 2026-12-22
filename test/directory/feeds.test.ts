/**
 * The Directory's feed settings (src/directory/feeds.ts): nothing called
 * until a feed is set; then handed to every shard, to a move's target
 * before it imports, and tried again for a shard that did not answer,
 * without holding up anything else.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { unwrap } from "../../src/core/errors";
import {
  parsePublishedSearch,
  SEARCH_PREFIXES_KV_KEY,
} from "../../src/backup/feeds";
import { INITIAL_SHARD_COUNT, shardNames } from "../../src/cluster/shard-map";
import type { Directory } from "../../src/directory/directory";
import {
  directory,
  finishRebalance,
  planRebalance,
  resetCluster,
  shardStub,
} from "../support/cluster";
import { stopwatch } from "../support/clock";

beforeEach(resetCluster);

const SEARCH = {
  feed: "search",
  prefix: "notes/",
  settings: { prefix: "notes/", text: "value", embed: null },
} as const;

describe("feed settings", () => {
  it("call no shard until a feed is set", async () => {
    await directory().getMap();
    const sync = await runInDurableObject(
      directory(),
      async (instance: Directory) => {
        const refuse = (): never => {
          throw new Error("not while no feed is set");
        };
        instance["callShard"] = refuse;
        instance["shard"] = refuse;
        // Nothing but the settings' one row is read.
        instance["readMap"] = refuse;
        instance["readMoves"] = refuse;
        await instance["requireFeedsAt"](["shard-1"]);
        return [await instance.syncFeeds(), await instance.syncFeeds(true)];
      },
    );
    expect(sync).toEqual([
      { shards: 0, synced: 0, pending: 0 },
      { shards: 0, synced: 0, pending: 0 },
    ]);
    expect((await directory().getFeeds()).version).toBe(0);
  });

  it("are set before the first data request, and reach the shards the map is then made of", async () => {
    // No getMap: the cluster has not been bootstrapped yet.
    const set = await directory().setFeedPrefix(SEARCH);
    expect(set.sync).toEqual({
      shards: INITIAL_SHARD_COUNT,
      synced: INITIAL_SHARD_COUNT,
      pending: 0,
    });
    await directory().getMap();
    for (const name of shardNames(INITIAL_SHARD_COUNT)) {
      const status = unwrap(await shardStub(name).feedStatus());
      expect(status.version, name).toBe(1);
    }
  });

  it("publish the search prefixes to KV before answering", async () => {
    await env.SHARD_MAP.delete(SEARCH_PREFIXES_KV_KEY);
    await directory().setFeedPrefix(SEARCH);
    expect(
      parsePublishedSearch(
        await env.SHARD_MAP.get(SEARCH_PREFIXES_KV_KEY, "json"),
      ),
    ).toEqual({
      version: 1,
      prefixes: [{ prefix: "notes/", text: true, embed: false }],
    });
    // A push prefix leaves the record as it is.
    await directory().setFeedPrefix({
      feed: "push",
      prefix: "orders/",
      settings: { prefix: "orders/", values: true },
    });
    expect(
      parsePublishedSearch(
        await env.SHARD_MAP.get(SEARCH_PREFIXES_KV_KEY, "json"),
      )?.version,
    ).toBe(1);
    await directory().setFeedPrefix({ ...SEARCH, settings: null });
    expect(
      parsePublishedSearch(
        await env.SHARD_MAP.get(SEARCH_PREFIXES_KV_KEY, "json"),
      ),
    ).toEqual({ version: 3, prefixes: [] });
  });

  it("reach every shard, and a move's target before it imports", async () => {
    await directory().getMap();
    const set = await directory().setFeedPrefix(SEARCH);
    expect(set.config.version).toBe(1);
    expect(set.sync).toEqual({
      shards: INITIAL_SHARD_COUNT,
      synced: INITIAL_SHARD_COUNT,
      pending: 0,
    });
    for (const name of shardNames(INITIAL_SHARD_COUNT)) {
      const status = unwrap(await shardStub(name).feedStatus());
      expect(status.version, name).toBe(1);
      expect(status.search.active, name).toBe(true);
    }
    // A shard added by a rebalance has them before it serves.
    unwrap(await planRebalance(INITIAL_SHARD_COUNT + 1));
    await finishRebalance();
    const added = shardNames(INITIAL_SHARD_COUNT + 1).at(-1) ?? "";
    const status = unwrap(await shardStub(added).feedStatus());
    expect(status.version).toBe(1);
    expect(status.search.active).toBe(true);
    // Nothing left to hand on.
    expect((await directory().syncFeeds()).synced).toBe(0);
  });

  it("try a shard that does not answer again, holding up nothing else", async () => {
    await directory().getMap();
    const down = "shard-2";
    const outcome = await runInDurableObject(
      directory(),
      async (instance: Directory, state) => {
        const real = instance["callShard"].bind(instance);
        instance["callShard"] = ((name, call) =>
          name === down
            ? Promise.reject(new Error("unreachable"))
            : real(name, call)) as typeof real;
        await state.storage.deleteAlarm();
        const set = await instance.setFeedPrefix(SEARCH);
        const alarm = await state.storage.getAlarm();
        const required = await instance["requireFeedsAt"]([down]).then(
          () => "ok",
          () => "refused",
        );
        instance["callShard"] = real;
        return { sync: set.sync, alarm, required };
      },
    );
    expect(outcome.sync).toEqual({
      shards: INITIAL_SHARD_COUNT,
      synced: INITIAL_SHARD_COUNT - 1,
      pending: 1,
    });
    expect(outcome.alarm).not.toBeNull();
    expect(outcome.required).toBe("refused");
    expect(unwrap(await shardStub(down).feedStatus()).version).toBe(0);
    // The retry hands it on.
    const retried = await directory().syncFeeds();
    expect(retried).toMatchObject({ synced: 1, pending: 0 });
    expect(unwrap(await shardStub(down).feedStatus()).version).toBe(1);
  });

  it("from the alarm, come after the move and promotion steps, one bounded try per shard", async () => {
    await directory().getMap();
    await directory().setFeedPrefix(SEARCH);
    await directory().setFeedPrefix({ ...SEARCH, prefix: "more/" });
    const run = await runInDurableObject(
      directory(),
      async (instance: Directory, state) => {
        const order: string[] = [];
        const step = instance["stepMoves"].bind(instance);
        instance["stepMoves"] = () => {
          order.push("steps");
          return step();
        };
        // Every shard is behind, and none answers: each try is given up
        // at the deadline, never retried.
        instance["sql"].exec("DELETE FROM feed_synced");
        let tries = 0;
        instance["shard"] = (() => ({
          applyFeeds: () => {
            tries += 1;
            order.push("sync");
            return new Promise(() => undefined);
          },
        })) as unknown as Directory["shard"];
        instance["feedSyncDeadlineMs"] = () => 20;
        await state.storage.deleteAlarm();
        const elapsed = await stopwatch();
        await instance.alarm();
        return {
          order,
          tries,
          took: await elapsed(),
          alarm: await state.storage.getAlarm(),
        };
      },
    );
    expect(run.order[0]).toBe("steps");
    expect(run.order.filter((what) => what === "sync")).toHaveLength(
      INITIAL_SHARD_COUNT,
    );
    expect(run.tries).toBe(INITIAL_SHARD_COUNT);
    // Deadlines of 20 ms each, not the minutes a shard that never answers
    // would take: far under this on the busiest runner.
    expect(run.took).toBeLessThan(30_000);
    // Tried again about a minute later.
    expect(run.alarm).not.toBeNull();
  });

  // Found by the cluster simulation (test/sim, seed 533 at concurrency 3):
  // the operator's promote ran every step itself without handing the
  // copy the settings, and only the alarm (which nothing had set) would
  // have, so the promoted copy indexed and pushed nothing for good.
  it("reach a promoted copy before it serves, when the operator's request runs the promotion", async () => {
    await directory().getMap();
    await directory().setFeedPrefix(SEARCH);
    const source = "shard-1";
    const copy = `${source}-promoted-feeds`;
    const { currentLsn } = await shardStub(source).flushLog();
    unwrap(await shardStub(copy).restoreFrom(source, { lsn: currentLsn }));
    expect(unwrap(await shardStub(copy).feedStatus()).version).toBe(0);
    await runInDurableObject(directory(), (_instance, state) =>
      state.storage.deleteAlarm(),
    );
    unwrap(await directory().promote(copy));
    const status = unwrap(await shardStub(copy).feedStatus());
    expect(status.version).toBe(1);
    expect(status.search.active).toBe(true);
  });

  it("reach a copy discarded and restored again before it is promoted", async () => {
    await directory().getMap();
    await directory().setFeedPrefix(SEARCH);
    const source = "shard-1";
    const copy = `${source}-promoted-again`;
    const restore = async (): Promise<void> => {
      const { currentLsn } = await shardStub(source).flushLog();
      unwrap(await shardStub(copy).restoreFrom(source, { lsn: currentLsn }));
    };
    await restore();
    // Handed the settings as a promotion's copy would be, then discarded.
    await runInDurableObject(directory(), (instance: Directory) =>
      instance["requireFeedsAt"]([copy]),
    );
    expect(unwrap(await shardStub(copy).feedStatus()).version).toBe(1);
    unwrap(await shardStub(copy).discardCopy());
    await restore();
    expect(unwrap(await shardStub(copy).feedStatus()).version).toBe(0);
    await runInDurableObject(directory(), (_instance, state) =>
      state.storage.deleteAlarm(),
    );
    unwrap(await directory().promote(copy));
    expect(unwrap(await shardStub(copy).feedStatus()).version).toBe(1);
  });
});
