/**
 * POST /search through the Worker (src/routes/search.ts) and the
 * operator's /admin/search and /admin/push routes (src/routes/backup.ts):
 * settings kept by the Directory and handed to every shard, the token's
 * scope applied before any shard or vector index is asked, every hit
 * checked against the data, and hybrid ranking by reciprocal rank. The
 * vector bindings are fakes (overrideFeedBindings).
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  overrideFeedBindings,
  type VectorBindings,
  type VectorMetadata,
} from "../../src/backup/feed-bindings";
import { clearClientCache } from "../../src/worker/clients";
import { fuseRanks, RRF_K } from "../../src/routes/search";
import { Shard } from "../../src/shard/shard";
import { SEARCH_PREFIXES_KV_KEY } from "../../src/backup/feeds";
import { clearSearchCoverageCache } from "../../src/worker/search-coverage";
import { allShardNames, shardStub } from "../support/cluster";
import {
  call,
  callAnonymous,
  callJson,
  unique,
  type ErrorBody,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";

afterEach(() => {
  overrideFeedBindings(null);
  clearClientCache();
});

interface SearchAnswer {
  mode: string;
  results: { key: string; version: number; score: number; snippet?: string }[];
  index: {
    lagRecords: number;
    rebuilding: number;
    vectorQueue: number;
    shards: number;
  } | null;
}

function adminPath(feed: string, prefix: string): string {
  return `/admin/${feed}/${prefix.split("/").map(encodeURIComponent).join("/")}`;
}

async function enable(
  feed: "search" | "push",
  prefix: string,
  body: unknown = {},
): Promise<Record<string, unknown>> {
  const response = await callJson("PUT", adminPath(feed, prefix), body);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json<Record<string, unknown>>();
}

async function putKey(key: string, value: string): Promise<number> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: value,
  });
  expect(response.status).toBeLessThan(300);
  await response.body?.cancel();
  return Number(response.headers.get("etag")?.replaceAll('"', ""));
}

/** Every shard's alarm part for the feeds, until none has work left. */
async function indexAll(): Promise<void> {
  for (let round = 0; round < 20; round++) {
    let busy = false;
    for (const name of allShardNames()) {
      // semguard: -typescript/no-await-in-loop -- shards one at a time keeps the test's order plain
      const more = await runInDurableObject(
        shardStub(name),
        async (instance: Shard) => {
          await instance["runFeeds"]();
          return instance["feedWakeAt"](runtimeNow()) !== null;
        },
      );
      busy ||= more;
    }
    if (!busy) {
      return;
    }
  }
  throw new Error("the index did not settle");
}

function search(
  body: Record<string, unknown>,
  token?: string,
): Promise<Response> {
  return token === undefined
    ? callJson("POST", "/search", body)
    : callAnonymous("/search", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
}

async function results(
  body: Record<string, unknown>,
  token?: string,
): Promise<SearchAnswer> {
  const response = await search(body, token);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json<SearchAnswer>();
}

async function createClient(scope: unknown): Promise<string> {
  const response = await callJson("POST", "/admin/clients", {
    name: unique("srch").toLowerCase().slice(0, 32),
    scope,
  });
  expect(response.status).toBe(201);
  return (await response.json<{ token: string }>()).token;
}

/** Bag-of-words vectors, so that shared words mean near. */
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

/** Workers AI and Vectorize, in memory; records each query's range. */
function fakeVectors(): VectorBindings & {
  stored: Map<string, { values: number[]; metadata: VectorMetadata }>;
  ranges: { from: string; to: string | null }[];
} {
  const stored = new Map<
    string,
    { values: number[]; metadata: VectorMetadata }
  >();
  const ranges: { from: string; to: string | null }[] = [];
  return {
    stored,
    ranges,
    embedder: {
      embed: (texts) => Promise.resolve(texts.map(embedWords)),
    },
    index: {
      upsert: (vectors) => {
        for (const vector of vectors) {
          stored.set(vector.id, {
            values: vector.values,
            metadata: vector.metadata,
          });
        }
        return Promise.resolve();
      },
      deleteByIds: (ids) => {
        for (const id of ids) {
          stored.delete(id);
        }
        return Promise.resolve();
      },
      metadataOf: (ids) =>
        Promise.resolve(
          ids.flatMap((id) => {
            const found = stored.get(id);
            return found === undefined
              ? []
              : [{ id, metadata: found.metadata }];
          }),
        ),
      query: (vector, topK, range) => {
        ranges.push(range);
        return Promise.resolve(
          [...stored.entries()]
            .filter(
              ([, item]) =>
                item.metadata.key >= range.from &&
                (range.to === null || item.metadata.key < range.to),
            )
            .map(([id, item]) => ({
              id,
              score: cosine(vector, item.values),
              key: item.metadata.key,
            }))
            .sort((a, b) => b.score - a.score)
            .slice(0, topK),
        );
      },
    },
  };
}

describe("POST /search", () => {
  it("answers search_unavailable where no prefix is indexed", async () => {
    const response = await search({
      query: "anything",
      prefix: `${unique("none")}/`,
    });
    expect(response.status).toBe(409);
    const body = await response.json<ErrorBody>();
    expect(body.error).toBe("search_unavailable");
    expect(body.retryable).toBe(false);
  });

  describe("a search no index covers", () => {
    /** Calls `run` and says how many shards it asked. */
    async function shardsAsked(run: () => Promise<void>): Promise<number> {
      const spy = vi.spyOn(Shard.prototype, "searchText");
      try {
        await run();
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    }

    async function expectStatus(
      body: Record<string, unknown>,
      status: number,
    ): Promise<void> {
      const response = await search(body);
      expect(response.status, await response.clone().text()).toBe(status);
      await response.body?.cancel();
    }

    it("is refused again without asking the shards, until a prefix is indexed", async () => {
      // Some other prefix indexed: the Directory publishes the record.
      await enable("search", `${unique("other")}/`);
      clearSearchCoverageCache();
      const prefix = `${unique("uncovered")}/`;
      const body = { query: "words", prefix };
      expect(await shardsAsked(() => expectStatus(body, 409))).toBeGreaterThan(
        0,
      );
      expect(await shardsAsked(() => expectStatus(body, 409))).toBe(0);
      // Another prefix, or another mode, is asked once.
      expect(
        await shardsAsked(() =>
          expectStatus({ ...body, prefix: `${prefix}x/` }, 409),
        ),
      ).toBeGreaterThan(0);
      // Indexed now: served at once, by the shards.
      await enable("search", prefix);
      await putKey(`${prefix}a`, "some words");
      expect(await shardsAsked(() => expectStatus(body, 200))).toBeGreaterThan(
        0,
      );
    });

    it("asks the shards every time while the prefixes are not published", async () => {
      clearSearchCoverageCache();
      await env.SHARD_MAP.delete(SEARCH_PREFIXES_KV_KEY);
      const body = { query: "words", prefix: `${unique("unpublished")}/` };
      for (let round = 0; round < 2; round++) {
        // semguard: -typescript/no-await-in-loop -- in order: each must ask the shards
        expect(
          await shardsAsked(() => expectStatus(body, 409)),
        ).toBeGreaterThan(0);
      }
    });

    it("serves a prefix the published record misses", async () => {
      // As after a failed publish, or settings an older release changed.
      const prefix = `${unique("missed")}/`;
      await enable("search", prefix);
      await putKey(`${prefix}a`, "some words");
      const published = await env.SHARD_MAP.get<{ version: number }>(
        SEARCH_PREFIXES_KV_KEY,
        "json",
      );
      expect(published?.version).toBeGreaterThan(0);
      await env.SHARD_MAP.put(
        SEARCH_PREFIXES_KV_KEY,
        JSON.stringify({ version: published?.version, prefixes: [] }),
      );
      clearSearchCoverageCache();
      const body = { query: "words", prefix };
      await expectStatus(body, 200);
      await expectStatus(body, 200);
    });
  });

  it("refuses a malformed request before anything is asked", async () => {
    for (const body of [
      {},
      { query: "" },
      { query: "x".repeat(1_001) },
      { query: "x", mode: "fuzzy" },
      { query: "x", limit: 0 },
      { query: "x", limit: 51 },
      { query: "x", prefix: 7 },
      { query: "x", filter: {} },
    ]) {
      const response = await search(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      await response.body?.cancel();
    }
  });

  it("finds keys by their words across every shard, with current versions", async () => {
    const prefix = `${unique("wiki")}/`;
    const answer = await enable("search", prefix);
    expect(answer).toMatchObject({ vectors: false });
    expect(answer["synced"]).toBe(answer["shards"]);
    const keys = Array.from({ length: 12 }, (_, i) => `${prefix}page-${i}`);
    for (const [i, key] of keys.entries()) {
      await putKey(key, i % 3 === 0 ? `Tidal energy page ${i}` : `Page ${i}`);
    }
    await indexAll();
    const found = await results({ query: "tidal", prefix });
    expect(found.mode).toBe("text");
    expect(found.results.map((hit) => hit.key).sort()).toEqual(
      keys.filter((_, i) => i % 3 === 0).sort(),
    );
    expect(found.index).toMatchObject({ lagRecords: 0, rebuilding: 0 });
    expect(found.index?.shards).toBeGreaterThan(1);
    // An update is answered with its new version.
    const key = keys[0] ?? "";
    const version = await putKey(key, "Tidal energy, revised");
    await indexAll();
    const again = await results({ query: "revised", prefix });
    expect(again.results).toEqual([expect.objectContaining({ key, version })]);
    expect(again.results[0]?.snippet).toContain("**revised**");
    // The limit.
    expect(
      (await results({ query: "page", prefix, limit: 2 })).results,
    ).toHaveLength(2);
  });

  it("never shows a token a key outside its scope, even one the index holds", async () => {
    const base = unique("tenant");
    await enable("search", `${base}/`);
    await putKey(`${base}/a/1`, "shared secret word");
    await putKey(`${base}/b/1`, "shared secret word");
    await indexAll();
    const token = await createClient({ keys: [`${base}/a/`] });
    // Its own prefixes, when it names none.
    const own = await results({ query: "secret" }, token);
    expect(own.results.map((hit) => hit.key)).toEqual([`${base}/a/1`]);
    // A prefix outside the scope is refused before anything is read.
    const outside = await search(
      { query: "secret", prefix: `${base}/` },
      token,
    );
    expect(outside.status).toBe(403);
    await outside.body?.cancel();
    const other = await search(
      { query: "secret", prefix: `${base}/b/` },
      token,
    );
    expect(other.status).toBe(403);
    await other.body?.cancel();
    // The unscoped token sees both.
    expect(
      (await results({ query: "secret", prefix: `${base}/` })).results,
    ).toHaveLength(2);
  });

  it("tells a token nothing of keys outside its scope: not by score, order or lag", async () => {
    const base = unique("leak");
    await enable("search", `${base}/`);
    await putKey(`${base}/mine/1`, "zebra in the long grass");
    await putKey(`${base}/mine/2`, "zebra zebra");
    await indexAll();
    const token = await createClient({ keys: [`${base}/mine/`] });
    const before = await results({ query: "zebra" }, token);
    for (let i = 0; i < 5; i++) {
      await putKey(`${base}/theirs/${i}`, "zebra zebra zebra");
    }
    await indexAll();
    // Written, not indexed yet: no lag for this token.
    await putKey(`${base}/theirs/late`, "zebra");
    const after = await results({ query: "zebra" }, token);
    expect(after.results).toEqual(before.results);
    expect(after.results.map((hit) => hit.key)).toEqual([
      `${base}/mine/2`,
      `${base}/mine/1`,
    ]);
    expect(after.index?.lagRecords).toBe(0);
  });

  it("is a read: read-only tokens may search", async () => {
    const prefix = `${unique("ro")}/`;
    await enable("search", prefix);
    await putKey(`${prefix}k`, "readable");
    await indexAll();
    const token = await createClient({ keys: [prefix], readOnly: true });
    expect((await results({ query: "readable" }, token)).results).toHaveLength(
      1,
    );
  });

  it("passes the kill switch: a suspended client neither searches nor gets a write indexed, and a search is not a write in its log", async () => {
    const prefix = `${unique("halt")}/`;
    await enable("search", prefix);
    const response = await callJson("POST", "/admin/clients", {
      name: unique("halt").toLowerCase().slice(0, 32),
      scope: { keys: [prefix] },
    });
    expect(response.status).toBe(201);
    const { name, token } = await response.json<{
      name: string;
      token: string;
    }>();
    const as = (
      method: string,
      path: string,
      body: string,
    ): Promise<Response> =>
      callAnonymous(path, {
        method,
        headers: { authorization: `Bearer ${token}` },
        body,
      });
    const before = await as("PUT", `/kv/${prefix}early`, "harbour lights");
    expect(before.status).toBe(201);
    await before.body?.cancel();
    await indexAll();
    expect((await results({ query: "harbour" }, token)).results).toHaveLength(
      1,
    );
    // Searching wrote nothing: the log holds the one write only.
    const log = await callAnonymous("/me/activity", {
      headers: { authorization: `Bearer ${token}` },
    });
    const entries = (await log.json<{ entries: { route: string }[] }>())
      .entries;
    expect(entries.map((entry) => entry.route)).toEqual(["/kv"]);

    const suspended = await call(`/admin/clients/${name}/suspend`, {
      method: "POST",
    });
    expect(suspended.status).toBe(200);
    await suspended.body?.cancel();
    const write = await as("PUT", `/kv/${prefix}late`, "harbour fog");
    expect(write.status).toBe(403);
    expect((await write.json<ErrorBody>()).error).toBe("client_suspended");
    const refused = await search({ query: "harbour" }, token);
    expect(refused.status).toBe(403);
    expect((await refused.json<ErrorBody>()).error).toBe("client_suspended");
    // The refused write reached no shard: nothing to index or push.
    await indexAll();
    expect(
      (await results({ query: "harbour", prefix })).results.map(
        (hit) => hit.key,
      ),
    ).toEqual([`${prefix}early`]);
    expect((await call(`/kv/${prefix}late`)).status).toBe(404);
  });

  it("answers search_unavailable for meaning without the vector bindings", async () => {
    const prefix = `${unique("nosem")}/`;
    await enable("search", prefix);
    for (const mode of ["semantic", "hybrid"]) {
      const response = await search({ query: "x", prefix, mode });
      expect(response.status).toBe(409);
      expect((await response.json<ErrorBody>()).error).toBe(
        "search_unavailable",
      );
    }
  });

  it("ranks by meaning, and fuses both rankings in hybrid", async () => {
    const vectors = fakeVectors();
    overrideFeedBindings({ vectors });
    const base = unique("hybrid");
    const prefix = `${base}/`;
    const answer = await enable("search", prefix, {
      text: true,
      embed: true,
    });
    expect(answer["vectors"]).toBe(true);
    await putKey(`${prefix}fruit`, "apple banana cherry");
    await putKey(`${prefix}sea`, "ocean waves tide");
    await putKey(`${prefix}mixed`, "apple ocean");
    await indexAll();
    expect(vectors.stored.size).toBe(3);

    const semantic = await results({
      query: "banana cherry",
      prefix,
      mode: "semantic",
    });
    expect(semantic.results[0]?.key).toBe(`${prefix}fruit`);
    // The vector query was bounded by the scope's range.
    expect(vectors.ranges.at(-1)).toEqual({ from: prefix, to: `${base}0` });

    const hybrid = await results({ query: "apple", prefix, mode: "hybrid" });
    const keys = hybrid.results.map((hit) => hit.key);
    expect(keys).toContain(`${prefix}fruit`);
    expect(keys).toContain(`${prefix}mixed`);
    expect(hybrid.results[0]?.score).toBeLessThanOrEqual(2 / (RRF_K + 1));

    // A deleted key's vector goes; a hit the data no longer backs is dropped.
    const removed = await call(`/kv/${encodeURIComponent(`${prefix}fruit`)}`, {
      method: "DELETE",
    });
    expect(removed.status).toBe(204);
    const stale = await results({
      query: "banana cherry",
      prefix,
      mode: "semantic",
    });
    expect(stale.results.map((hit) => hit.key)).not.toContain(`${prefix}fruit`);
    await indexAll();
    expect(vectors.stored.size).toBe(2);
  });

  it("fuses rankings by reciprocal rank", () => {
    const fused = fuseRanks([
      [{ key: "a" }, { key: "b" }],
      [{ key: "b" }, { key: "c" }],
    ]);
    expect(fused.get("b")).toBeCloseTo(1 / (RRF_K + 2) + 1 / (RRF_K + 1));
    expect(fused.get("a")).toBeCloseTo(1 / (RRF_K + 1));
    expect(fused.get("c")).toBeCloseTo(1 / (RRF_K + 2));
    expect([...fused.entries()].sort((x, y) => y[1] - x[1])[0]?.[0]).toBe("b");
  });
});

describe("the operator's feed routes", () => {
  it("take the admin token only", async () => {
    for (const [method, path] of [
      ["GET", "/admin/search"],
      ["PUT", adminPath("search", "x/")],
      ["DELETE", adminPath("push", "x/")],
    ] as const) {
      const response = await callAnonymous(path, {
        method,
        headers: { authorization: `Bearer ${env.API_TOKEN}` },
        ...(method === "PUT" ? { body: "{}" } : {}),
      });
      expect(response.status, `${method} ${path}`).toBe(401);
      await response.body?.cancel();
    }
  });

  it("store, list and remove prefixes; refuse bad bodies", async () => {
    const prefix = `${unique("feed")}/`;
    await enable("push", prefix, { values: false });
    const listed = await (
      await call("/admin/push")
    ).json<{
      prefixes: { prefix: string; values: boolean }[];
      queue: boolean;
      shards: { shard: string; push?: { active: boolean } }[];
    }>();
    expect(listed.prefixes).toContainEqual({ prefix, values: false });
    // No queue binding: kept, but nothing is pushed.
    expect(listed.queue).toBe(false);
    expect(listed.shards.length).toBeGreaterThan(0);
    expect(listed.shards.every((shard) => shard.push?.active === false)).toBe(
      true,
    );
    // A longer prefix inside it: its own settings win for its keys.
    const inner = await enable("push", `${prefix}inner/`, {});
    expect(inner["prefixes"]).toContainEqual({
      prefix: `${prefix}inner/`,
      values: true,
    });
    for (const [path, body] of [
      [adminPath("push", `${unique("p")}/`), { values: "yes" }],
      [adminPath("search", `${unique("s")}/`), { text: false }],
      [adminPath("search", `${unique("s")}/`), { text: ["a..b"] }],
      [adminPath("search", `${unique("s")}/`), { other: true }],
    ] as const) {
      const response = await callJson("PUT", path, body);
      expect(response.status, path).toBe(400);
      await response.body?.cancel();
    }
    const removed = await call(adminPath("push", prefix), { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(
      (await removed.json<{ prefixes: { prefix: string }[] }>()).prefixes.some(
        (entry) => entry.prefix === prefix,
      ),
    ).toBe(false);
    const search = await call("/admin/search");
    expect(search.status).toBe(200);
    expect(await search.json()).toMatchObject({ vectors: false });
  });
});
