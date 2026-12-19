import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type {
  VectorBindings,
  VectorMetadata,
} from "../../src/backup/feed-bindings";
import { NO_FEEDS, type FeedsConfig } from "../../src/backup/feeds";
import {
  extractText,
  ftsQuery,
  readSearchState,
  rebuildSearchIndex,
  SEARCH_LAG_SCAN_RECORDS,
  searchProgressIn,
} from "../../src/backup/search-index";
import { unwrap } from "../../src/core/errors";
import type { Shard } from "../../src/shard/shard";
import {
  FIRST_DELTA_CURSOR,
  FIRST_SLOT_CURSOR,
} from "../../src/shard/slot-data";
import { slotOf } from "../../src/slots/partition";
import {
  autoKey,
  clockPast,
  copySlot,
  del,
  freshShard,
  keysInSlot,
  moveSlot,
  put,
  unassignedShard,
  unique,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";

type ShardStub = DurableObjectStub<Shard>;

let version = 0;

/** Feed settings indexing `prefixes`, newer than any before in the file. */
function searchFeeds(
  ...prefixes: {
    prefix: string;
    text?: FeedsConfig["search"][number]["text"];
    embed?: FeedsConfig["search"][number]["embed"];
  }[]
): FeedsConfig {
  version += 1;
  return {
    version,
    search: prefixes.map((entry) => ({
      prefix: entry.prefix,
      text: entry.text === undefined ? "value" : entry.text,
      embed: entry.embed ?? null,
    })),
    push: [],
  };
}

/** Runs the shard's feeds as its alarm would, until nothing is left. */
async function index(shard: ShardStub): Promise<void> {
  for (let round = 0; round < 20; round++) {
    const busy = await runInDurableObject(shard, async (instance: Shard) => {
      await instance["runFeeds"]();
      return instance["feedWakeAt"](runtimeNow()) !== null;
    });
    if (!busy) {
      return;
    }
  }
  throw new Error("the index did not settle");
}

async function search(
  shard: ShardStub,
  query: string,
  prefixes: string[],
  limit = 10,
): Promise<{ key: string; version: number; snippet: string | undefined }[]> {
  const answer = unwrap(await shard.searchText({ query, prefixes, limit }));
  return answer.hits.map((hit) => ({
    key: hit.key,
    version: hit.version,
    snippet: hit.snippet,
  }));
}

function keysOf(hits: readonly { key: string }[]): string[] {
  return hits.map((hit) => hit.key);
}

/** A bag-of-words embedding: one dimension per word, by a small hash. */
function embedWords(text: string): number[] {
  const vector = Array.from({ length: 64 }, () => 0);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    let h = 0;
    for (const char of word) {
      h = (h * 31 + char.charCodeAt(0)) % 64;
    }
    vector[h] = (vector[h] ?? 0) + 1;
  }
  return vector;
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  a.forEach((x, i) => {
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  });
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** A stand-in for Workers AI and Vectorize, in memory. */
class FakeVectors implements VectorBindings {
  readonly stored = new Map<
    string,
    { values: number[]; metadata: VectorMetadata }
  >();
  embedded = 0;
  failing = false;

  readonly embedder = {
    embed: (texts: readonly string[]): Promise<number[][]> => {
      if (this.failing) {
        return Promise.reject(new Error("model unavailable"));
      }
      this.embedded += texts.length;
      return Promise.resolve(texts.map(embedWords));
    },
  };

  readonly index = {
    upsert: (
      vectors: readonly {
        id: string;
        values: number[];
        metadata: VectorMetadata;
      }[],
    ): Promise<void> => {
      for (const vector of vectors) {
        this.stored.set(vector.id, {
          values: vector.values,
          metadata: vector.metadata,
        });
      }
      return Promise.resolve();
    },
    deleteByIds: (ids: readonly string[]): Promise<void> => {
      for (const id of ids) {
        this.stored.delete(id);
      }
      return Promise.resolve();
    },
    metadataOf: (
      ids: readonly string[],
    ): Promise<{ id: string; metadata: Partial<VectorMetadata> }[]> =>
      Promise.resolve(
        ids.flatMap((id) => {
          const found = this.stored.get(id);
          return found === undefined ? [] : [{ id, metadata: found.metadata }];
        }),
      ),
    query: (
      vector: readonly number[],
      topK: number,
      range: { from: string; to: string | null },
    ): Promise<{ id: string; score: number; key: string | null }[]> =>
      Promise.resolve(
        [...this.stored.entries()]
          .filter(
            ([, stored]) =>
              stored.metadata.key >= range.from &&
              (range.to === null || stored.metadata.key < range.to),
          )
          .map(([id, stored]) => ({
            id,
            score: cosine(vector, stored.values),
            key: stored.metadata.key,
          }))
          .sort((a, b) => b.score - a.score)
          .slice(0, topK),
      ),
  };

  keys(): string[] {
    return [...this.stored.values()].map((stored) => stored.metadata.key);
  }
}

/** Hands the shard vector bindings (or none). */
async function bindVectors(
  shard: ShardStub,
  vectors: VectorBindings | null,
): Promise<void> {
  await runInDurableObject(shard, (instance: Shard) => {
    instance["feedVectors"] = () => vectors;
    instance["vectorRetryAt"] = 0;
  });
}

describe("search index", () => {
  it("does nothing, and keeps nothing, until a prefix is indexed", async () => {
    const shard = await freshShard();
    const prefix = `${unique("off")}/`;
    unwrap(await put(shard, `${prefix}a`, "quiet harbour"));
    const state = await runInDurableObject(
      shard,
      async (instance: Shard, ctx) => {
        await instance["runFeeds"]();
        return {
          wake: instance["feedWakeAt"](runtimeNow()),
          docs: ctx.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM search_docs")
            .one().n,
        };
      },
    );
    expect(state).toEqual({ wake: null, docs: 0 });
    const answer = unwrap(
      await shard.searchText({
        query: "harbour",
        prefixes: [prefix],
        limit: 5,
      }),
    );
    expect(answer.hits).toEqual([]);
    expect(answer.indexed).toEqual([]);
    const status = unwrap(await shard.feedStatus());
    expect(status.search.active).toBe(false);
    expect(status.push.active).toBe(false);
  });

  it("indexes what was there before, then follows the log", async () => {
    const shard = await freshShard();
    const prefix = `${unique("notes")}/`;
    unwrap(await put(shard, `${prefix}1`, "The harbour was quiet at dawn"));
    unwrap(await put(shard, `${prefix}2`, "Lighthouse keepers count ships"));
    unwrap(await put(shard, `other/${unique("x")}`, "harbour outside"));
    unwrap(await shard.applyFeeds(searchFeeds({ prefix })));
    await index(shard);
    expect(keysOf(await search(shard, "harbour", [prefix]))).toEqual([
      `${prefix}1`,
    ]);

    // A new key, an update and a delete reach the index from the log.
    unwrap(await put(shard, `${prefix}3`, "Ships leave the harbour"));
    unwrap(await put(shard, `${prefix}1`, "Fog over the bay"));
    unwrap(await del(shard, `${prefix}2`));
    await index(shard);
    expect(keysOf(await search(shard, "harbour", [prefix]))).toEqual([
      `${prefix}3`,
    ]);
    expect(keysOf(await search(shard, "fog", [prefix]))).toEqual([
      `${prefix}1`,
    ]);
    expect(await search(shard, "lighthouse", [prefix])).toEqual([]);
    // Stemmed, and the last word also as a prefix.
    expect(keysOf(await search(shard, "ship", [prefix]))).toEqual([
      `${prefix}3`,
    ]);
    expect(keysOf(await search(shard, "harb", [prefix]))).toEqual([
      `${prefix}3`,
    ]);
    const [hit] = await search(shard, "harbour", [prefix]);
    expect(hit?.snippet).toContain("**harbour**");
    const status = unwrap(await shard.feedStatus());
    expect(status.search.indexedLsn).toBe(status.search.currentLsn);
    expect(status.search.rebuilding).toBe(0);
  });

  it("answers the current version, never a deleted or expired key", async () => {
    const shard = await freshShard();
    const prefix = `${unique("live")}/`;
    unwrap(await shard.applyFeeds(searchFeeds({ prefix })));
    unwrap(await put(shard, `${prefix}kept`, "amber lantern"));
    unwrap(
      await shard.putValue(
        `${prefix}brief`,
        "amber candle",
        { kind: "any" },
        autoKey(),
        { ttlMs: 1 },
      ),
    );
    unwrap(await put(shard, `${prefix}gone`, "amber torch"));
    await index(shard);
    // Deleted after indexing: the index has not caught up yet.
    unwrap(await del(shard, `${prefix}gone`));
    const second = unwrap(
      await shard.putValue(
        `${prefix}kept`,
        "amber lantern, polished",
        { kind: "any" },
        autoKey(),
      ),
    );
    await clockPast(runtimeNow() + 2);
    const hits = await search(shard, "amber", [prefix]);
    expect(hits).toEqual([
      expect.objectContaining({
        key: `${prefix}kept`,
        version: second.version,
      }),
    ]);
  });

  it("indexes only the fields it is told to", async () => {
    const shard = await freshShard();
    const prefix = `${unique("docs")}/`;
    unwrap(
      await shard.applyFeeds(
        searchFeeds({ prefix, text: ["title", "author.name"] }),
      ),
    );
    unwrap(
      await put(
        shard,
        `${prefix}a`,
        JSON.stringify({
          title: "Gardening at night",
          author: { name: "Ruth" },
          body: "secret compost recipe",
        }),
      ),
    );
    await index(shard);
    expect(keysOf(await search(shard, "gardening", [prefix]))).toEqual([
      `${prefix}a`,
    ]);
    expect(keysOf(await search(shard, "ruth", [prefix]))).toEqual([
      `${prefix}a`,
    ]);
    expect(await search(shard, "compost", [prefix])).toEqual([]);
    expect(extractText('{"a":["x",2,{"b":"y"}],"c":true}', "value")).toBe(
      "x\n2\ny",
    );
    expect(extractText("plain words", "value")).toBe("plain words");
  });

  it("never answers outside the prefixes asked, though it indexes them", async () => {
    const shard = await freshShard();
    const base = unique("scope");
    unwrap(await shard.applyFeeds(searchFeeds({ prefix: `${base}/` })));
    unwrap(await put(shard, `${base}/a/1`, "copper kettle"));
    unwrap(await put(shard, `${base}/b/1`, "copper kettle"));
    unwrap(await put(shard, `${base}/ab`, "copper kettle"));
    await index(shard);
    expect(
      keysOf(await search(shard, "copper", [`${base}/`])).sort(),
    ).toHaveLength(3);
    expect(keysOf(await search(shard, "copper", [`${base}/a/`]))).toEqual([
      `${base}/a/1`,
    ]);
    const checked = unwrap(
      await shard.searchCheck({
        keys: [`${base}/a/1`, `${base}/b/1`],
        prefixes: [`${base}/a/`],
      }),
    );
    // Not embedded: a vector check finds nothing at all.
    expect(checked).toEqual([]);
  });

  it("escapes the query: no FTS5 syntax gets through", async () => {
    expect(ftsQuery('title:x OR "y" NEAR(z) -w')).toBe(
      '"title" OR "x" OR "OR" OR "y" OR "NEAR" OR "z" OR "w"*',
    );
    expect(ftsQuery("  ***  ")).toBeNull();
    const shard = await freshShard();
    const prefix = `${unique("syntax")}/`;
    unwrap(await shard.applyFeeds(searchFeeds({ prefix })));
    unwrap(await put(shard, `${prefix}a`, "body text"));
    await index(shard);
    expect(keysOf(await search(shard, 'body" OR "*', [prefix]))).toEqual([
      `${prefix}a`,
    ]);
  });

  it("removes a prefix's entries when it is dropped", async () => {
    const shard = await freshShard();
    const kept = `${unique("kept")}/`;
    const dropped = `${unique("dropped")}/`;
    unwrap(
      await shard.applyFeeds(
        searchFeeds({ prefix: kept }, { prefix: dropped }),
      ),
    );
    unwrap(await put(shard, `${kept}a`, "violet"));
    unwrap(await put(shard, `${dropped}a`, "violet"));
    await index(shard);
    expect(await search(shard, "violet", [kept, dropped])).toHaveLength(2);
    unwrap(await shard.applyFeeds(searchFeeds({ prefix: kept })));
    await index(shard);
    expect(keysOf(await search(shard, "violet", [kept, dropped]))).toEqual([
      `${kept}a`,
    ]);
    const docs = await runInDurableObject(
      shard,
      (_instance: Shard, ctx) =>
        ctx.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM search_docs WHERE prefix = ?",
            dropped,
          )
          .one().n,
    );
    expect(docs).toBe(0);
    // An older configuration is ignored.
    unwrap(
      await shard.applyFeeds({
        ...searchFeeds({ prefix: dropped }),
        version: 1,
      }),
    );
    expect(unwrap(await shard.feedStatus()).version).toBe(version - 1);
    // Turning everything off leaves the index inactive.
    unwrap(await shard.applyFeeds({ ...NO_FEEDS, version: version + 1 }));
    version += 1;
    await index(shard);
    expect(unwrap(await shard.feedStatus()).search.active).toBe(false);
  });

  it("is rebuilt from the data (a promotion, a gap in the log)", async () => {
    const shard = await freshShard();
    const prefix = `${unique("rebuild")}/`;
    unwrap(await shard.applyFeeds(searchFeeds({ prefix })));
    unwrap(await put(shard, `${prefix}a`, "granite"));
    await index(shard);
    // Entries the data no longer backs (as a restored copy would have).
    await runInDurableObject(shard, (_instance: Shard, ctx) => {
      ctx.storage.transactionSync(() => {
        ctx.storage.sql.exec(
          "DELETE FROM kv_versions WHERE key = ?",
          `${prefix}a`,
        );
        rebuildSearchIndex(ctx.storage.sql);
      });
    });
    unwrap(await put(shard, `${prefix}b`, "granite"));
    await index(shard);
    expect(keysOf(await search(shard, "granite", [prefix]))).toEqual([
      `${prefix}b`,
    ]);

    // Records missing ahead of the cursor: rebuilt from the data.
    unwrap(await put(shard, `${prefix}c`, "granite"));
    await runInDurableObject(shard, (_instance: Shard, ctx) => {
      ctx.storage.sql.exec(
        "DELETE FROM changelog WHERE lsn > (SELECT indexed_lsn FROM search_state)",
      );
    });
    await index(shard);
    expect(keysOf(await search(shard, "granite", [prefix])).sort()).toEqual([
      `${prefix}b`,
      `${prefix}c`,
    ]);
  });

  it("runs from the alarm a write arms", async () => {
    const shard = await freshShard();
    const prefix = `${unique("alarm")}/`;
    unwrap(await shard.applyFeeds(searchFeeds({ prefix })));
    unwrap(await put(shard, `${prefix}a`, "saffron"));
    await clockPast(runtimeNow() + 1_100);
    for (let run = 0; run < 5; run++) {
      if ((await search(shard, "saffron", [prefix])).length > 0) {
        break;
      }
      await runDurableObjectAlarm(shard);
    }
    expect(keysOf(await search(shard, "saffron", [prefix]))).toEqual([
      `${prefix}a`,
    ]);
  });

  it("follows a slot that moves: the target answers, the source stops", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    await target.assignSlots([], 1);
    const tag = unique("move");
    const prefix = `{${tag}}/`;
    const slot = slotOf(prefix);
    const feeds = searchFeeds({ prefix });
    unwrap(await source.applyFeeds(feeds));
    unwrap(await target.applyFeeds(feeds));
    unwrap(await put(source, `${prefix}a`, "cobalt"));
    await index(source);
    await moveSlot(source, target, slot, 2, async () => {
      unwrap(await put(source, `${prefix}b`, "cobalt"));
    });
    await index(source);
    await index(target);
    expect(await search(source, "cobalt", [prefix])).toEqual([]);
    expect(keysOf(await search(target, "cobalt", [prefix])).sort()).toEqual([
      `${prefix}a`,
      `${prefix}b`,
    ]);
    unwrap(await target.searchText({ query: null, prefixes: [], limit: 1 }));
    const answer = unwrap(
      await target.searchText({ query: null, prefixes: [prefix], limit: 1 }),
    );
    expect(answer.servedSlots).toContain(slot);
    expect(keysInSlot(slot, 1, prefix)).toHaveLength(1);
  });

  it("scores a hit from its own text: keys outside the scope change neither the scores nor the order", async () => {
    const shard = await freshShard();
    const base = unique("tenant");
    const mine = `${base}/mine/`;
    const theirs = `${base}/theirs/`;
    unwrap(await shard.applyFeeds(searchFeeds({ prefix: `${base}/` })));
    unwrap(await put(shard, `${mine}a`, "zebra crossing on the zebra road"));
    unwrap(
      await put(shard, `${mine}b`, "a zebra among many other animals here"),
    );
    unwrap(await put(shard, `${mine}c`, "zebra stripes and lions"));
    await index(shard);
    const ask = async (): Promise<{ key: string; score: number }[]> =>
      unwrap(
        await shard.searchText({
          query: "zebra lions",
          prefixes: [mine],
          limit: 10,
        }),
      ).hits.map((hit) => ({ key: hit.key, score: hit.score }));
    const before = await ask();
    expect(before.map((hit) => hit.key)).toEqual([
      `${mine}c`,
      `${mine}a`,
      `${mine}b`,
    ]);
    for (let i = 0; i < 5; i++) {
      unwrap(await put(shard, `${theirs}${i}`, "zebra zebra lions lions"));
    }
    for (let i = 0; i < 30; i++) {
      unwrap(await put(shard, `${theirs}x${i}`, "lions only"));
    }
    await index(shard);
    expect(await ask()).toEqual(before);
    // The index's progress counts only the keys asked about.
    unwrap(await put(shard, `${theirs}late`, "zebra"));
    const answer = unwrap(
      await shard.searchText({ query: "zebra", prefixes: [mine], limit: 1 }),
    );
    expect(answer.progress).toEqual({
      lagRecords: 0,
      rebuilding: 0,
      vectorQueue: 0,
    });
  });

  it("counts its own lag once per record, in one bounded pass over the unread log", async () => {
    const shard = await freshShard();
    const root = unique("lag");
    const one = `${root}/one/`;
    const two = `${root}/two/`;
    const theirs = `${root}/theirs/`;
    unwrap(
      await shard.applyFeeds(
        searchFeeds({ prefix: one }, { prefix: two }, { prefix: theirs }),
      ),
    );
    await index(shard);
    for (let i = 0; i < 3; i++) {
      unwrap(await put(shard, `${one}${i}`, "x"));
    }
    for (let i = 0; i < 2; i++) {
      unwrap(await put(shard, `${two}${i}`, "x"));
    }
    for (let i = 0; i < 4; i++) {
      unwrap(await put(shard, `${theirs}${i}`, "x"));
    }
    const progress = (prefixes: string[]) =>
      runInDurableObject(shard, (_instance: Shard, state) =>
        searchProgressIn(state.storage.sql, prefixes),
      );
    // Overlapping prefixes count a record once; others' writes not at all.
    expect((await progress([one, two, `${one}0`])).lagRecords).toBe(5);
    expect((await progress([`${root}/`])).lagRecords).toBe(9);
    // Records past the scan's window are not read: the count is then a
    // lower bound, and the cost does not grow with the lag.
    await runInDurableObject(shard, (_instance: Shard, state) => {
      const { indexedLsn } = readSearchState(state.storage.sql);
      state.storage.sql.exec(
        "UPDATE search_state SET indexed_lsn = ?",
        indexedLsn - SEARCH_LAG_SCAN_RECORDS,
      );
    });
    expect((await progress([one, two])).lagRecords).toBe(0);
  });

  it("gives a snippet only from the version it indexed", async () => {
    const shard = await freshShard();
    const prefix = `${unique("snip")}/`;
    unwrap(await shard.applyFeeds(searchFeeds({ prefix })));
    unwrap(await put(shard, `${prefix}k`, "walnut table and chairs"));
    await index(shard);
    const [fresh] = await search(shard, "walnut", [prefix]);
    expect(fresh?.snippet).toBe("**walnut** table and chairs");
    // A newer version the index has not read: no snippet of it yet.
    const newer = unwrap(
      await shard.putValue(
        `${prefix}k`,
        "oak table",
        { kind: "any" },
        autoKey(),
      ),
    );
    const [stale] = await search(shard, "walnut", [prefix]);
    expect(stale).toEqual({
      key: `${prefix}k`,
      version: newer.version,
      snippet: undefined,
    });
  });

  it("gives up following the log past its lag limit, rebuilds from the data, and says so", async () => {
    const shard = await freshShard();
    const prefix = `${unique("lag")}/`;
    unwrap(await shard.applyFeeds(searchFeeds({ prefix })));
    await index(shard);
    for (let i = 0; i < 6; i++) {
      unwrap(await put(shard, `${prefix}${i}`, `basalt ${i}`));
    }
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const after = await runInDurableObject(
        shard,
        async (instance: Shard, ctx) => {
          instance["feedLagAlertRecords"] = () => 3;
          instance["alertFeedLag"]();
          instance["searchLagLimit"] = () => 3;
          await instance["runFeeds"]();
          return ctx.storage.sql
            .exec<{ lsn: number }>(
              "SELECT indexed_lsn AS lsn FROM search_state",
            )
            .one().lsn;
        },
      );
      const lines = logged.mock.calls.map((call) => String(call[0]));
      expect(
        lines.some((line) =>
          line.includes("search backlog: the index trails the change log"),
        ),
      ).toBe(true);
      expect(
        lines.some((line) =>
          line.includes("search index too far behind the log; rebuilding"),
        ),
      ).toBe(true);
      const status = unwrap(await shard.feedStatus());
      expect(after).toBe(status.search.currentLsn);
    } finally {
      logged.mockRestore();
    }
    await index(shard);
    expect(await search(shard, "basalt", [prefix], 20)).toHaveLength(6);
  });
});

describe("search vectors", () => {
  it("embeds what is indexed for meaning, once, and deletes what goes", async () => {
    const shard = await freshShard();
    const vectors = new FakeVectors();
    await bindVectors(shard, vectors);
    const prefix = `${unique("meaning")}/`;
    unwrap(
      await shard.applyFeeds(
        searchFeeds({ prefix, text: null, embed: "value" }),
      ),
    );
    unwrap(await put(shard, `${prefix}a`, "red apples and pears"));
    unwrap(await put(shard, `${prefix}b`, "blue ocean waves"));
    await index(shard);
    expect(vectors.keys().sort()).toEqual([`${prefix}a`, `${prefix}b`]);
    expect(vectors.embedded).toBe(2);

    // Embedded text unchanged: not embedded again after a rebuild.
    await runInDurableObject(shard, (_instance: Shard, ctx) => {
      ctx.storage.transactionSync(() => rebuildSearchIndex(ctx.storage.sql));
    });
    await index(shard);
    expect(vectors.embedded).toBe(2);

    unwrap(await put(shard, `${prefix}a`, "green apples"));
    unwrap(await del(shard, `${prefix}b`));
    await index(shard);
    expect(vectors.keys()).toEqual([`${prefix}a`]);
    expect(vectors.embedded).toBe(3);

    const checked = unwrap(
      await shard.searchCheck({
        keys: [`${prefix}a`, `${prefix}b`, `other/${unique("o")}`],
        prefixes: [prefix],
      }),
    );
    expect(checked.map((hit) => hit.key)).toEqual([`${prefix}a`]);
  });

  it("backs off while the model fails, then catches up", async () => {
    const shard = await freshShard();
    const vectors = new FakeVectors();
    vectors.failing = true;
    await bindVectors(shard, vectors);
    const prefix = `${unique("retry")}/`;
    unwrap(
      await shard.applyFeeds(
        searchFeeds({ prefix, text: null, embed: "value" }),
      ),
    );
    unwrap(await put(shard, `${prefix}a`, "pine forest"));
    const retryAt = await runInDurableObject(shard, async (instance: Shard) => {
      await instance["runFeeds"]();
      return instance["vectorRetryAt"];
    });
    expect(retryAt).toBeGreaterThan(runtimeNow());
    expect(unwrap(await shard.feedStatus()).search.vectorQueue).toBe(1);
    vectors.failing = false;
    await bindVectors(shard, vectors);
    await index(shard);
    expect(vectors.keys()).toEqual([`${prefix}a`]);
    expect(unwrap(await shard.feedStatus()).search.vectorQueue).toBe(0);
  });

  it("deletes a removed prefix's vectors before the index turns off", async () => {
    const shard = await freshShard();
    const vectors = new FakeVectors();
    await bindVectors(shard, vectors);
    const prefix = `${unique("drop")}/`;
    unwrap(await shard.applyFeeds(searchFeeds({ prefix, embed: "value" })));
    for (let i = 0; i < 5; i++) {
      unwrap(await put(shard, `${prefix}${i}`, `river stone ${i}`));
    }
    await index(shard);
    expect(vectors.keys()).toHaveLength(5);
    version += 1;
    unwrap(await shard.applyFeeds({ ...NO_FEEDS, version }));
    await index(shard);
    expect(vectors.keys()).toEqual([]);
    const status = unwrap(await shard.feedStatus());
    expect(status.search).toMatchObject({
      active: false,
      vectorQueue: 0,
      documents: 0,
    });
  });

  it("deletes its own vectors of a slot that moves away, a delete during the move included", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    await target.assignSlots([], 1);
    const vectors = new FakeVectors();
    await bindVectors(source, vectors);
    await bindVectors(target, vectors);
    const prefix = `{${unique("vmove")}}/`;
    const slot = slotOf(prefix);
    const feeds = searchFeeds({ prefix, text: null, embed: "value" });
    unwrap(await source.applyFeeds(feeds));
    unwrap(await target.applyFeeds(feeds));
    unwrap(await put(source, `${prefix}kept`, "copper kettle"));
    unwrap(await put(source, `${prefix}gone`, "copper pot"));
    await index(source);
    expect(vectors.keys().sort()).toEqual([`${prefix}gone`, `${prefix}kept`]);
    // The move, step by step: the delete is made while the source still
    // serves the slot, and its vector work runs once it is exporting.
    const moveId = `move-${slot}-2`;
    unwrap(await target.beginSlotImport(slot, moveId, 21));
    unwrap(await source.beginSlotTracking(slot, moveId, 21));
    await copySlot(source, target, slot, moveId, FIRST_SLOT_CURSOR, 22);
    await index(target);
    unwrap(await del(source, `${prefix}gone`));
    unwrap(await source.beginSlotExport(slot, moveId, 23));
    await index(source);
    // The source's vector of it is gone; the target's own (made from the
    // copy) waits for the delete to reach it.
    expect(
      vectors.keys().filter((key) => key === `${prefix}gone`),
    ).toHaveLength(1);
    await copySlot(source, target, slot, moveId, FIRST_DELTA_CURSOR, 24);
    // The target takes the delete while it is still importing.
    await index(target);
    unwrap(await target.activateSlot(slot, 2, moveId, 25));
    unwrap(await source.releaseSlot(slot, 2, moveId, 26));
    await index(source);
    await index(target);
    // The target's own vector of the key that stayed, and nothing else.
    expect(vectors.keys()).toEqual([`${prefix}kept`]);
  });
});
