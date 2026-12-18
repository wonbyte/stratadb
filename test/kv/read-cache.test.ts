import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/core/digest";
import {
  POINTER_REFRESH_MS,
  readThroughCache,
  SMALL_VALUE_CHARS,
  type CacheStore,
  type LatestRead,
  type ReadDeps,
  type ReadOptions,
} from "../../src/kv/read-cache";

const KEY = "greeting";

/**
 * A value too large to skip the cache lookup (SMALL_VALUE_CHARS): only
 * such a value is served from the cache after the shard confirms it.
 */
function big(text: string): string {
  return text.padEnd(SMALL_VALUE_CHARS + 1, ".");
}

/** An in-memory stand-in for the Cache API that records what it is asked. */
class FakeStore implements CacheStore {
  /**
   * Bodies by URL. A write is recorded the moment it starts (its body is
   * read later), so a read that follows finds it even though cache writes
   * now run in the background.
   */
  readonly entries = new Map<string, string | Promise<string>>();
  puts = 0;
  /** When false, `put` stores nothing -- as the real cache is allowed to. */
  storing = true;

  async match(url: string): Promise<Response | undefined> {
    const body = await this.entries.get(url);
    return body === undefined ? undefined : new Response(body);
  }

  put(url: string, response: Response): Promise<void> {
    this.puts += 1;
    if (this.storing) {
      this.entries.set(url, response.text());
    }
    return Promise.resolve();
  }
}

/** A stand-in for the shard: one key with a value, a version and a snapshot. */
class FakeShard {
  value: string | null = null;
  version: number | null = null;
  snapshot = 0;
  /** The `knownVersion` argument of every call, in order. */
  readonly calls: (number | null)[] = [];

  write(value: string | null): void {
    this.snapshot += 1;
    this.value = value;
    this.version = value === null ? null : this.snapshot;
  }

  loadLatest = async (knownVersion: number | null): Promise<LatestRead> => {
    this.calls.push(knownVersion);
    const unchanged = this.version !== null && this.version === knownVersion;
    return {
      item: {
        key: KEY,
        value: unchanged ? null : this.value,
        version: this.version,
      },
      snapshot: this.snapshot,
      unchanged,
      ...(unchanged ? { digest: await sha256Hex(this.value ?? "") } : {}),
    };
  };
}

function setup(): {
  store: FakeStore;
  shard: FakeShard;
  clock: { now: number };
  deps: ReadDeps;
} {
  const store = new FakeStore();
  const shard = new FakeShard();
  const clock = { now: 1_000_000 };
  const deps: ReadDeps = {
    store,
    loadLatest: shard.loadLatest,
    origin: "https://cache.test",
    now: () => clock.now,
    // Cache writes run in the background; the fake store records them as
    // soon as they start, which is all these tests look at.
    background: (work) => void work,
  };
  return { store, shard, clock, deps };
}

const CONSISTENT: ReadOptions = {
  maxStaleMs: 0,
  minSnapshot: 0,
  pointerTtlSeconds: 30,
};

function stale(maxStaleMs: number, minSnapshot = 0): ReadOptions {
  return { maxStaleMs, minSnapshot, pointerTtlSeconds: 30 };
}

describe("confirmed reads (the default)", () => {
  it("misses first, then hits without the value leaving the shard", async () => {
    const { shard, deps } = setup();
    shard.write(big("hello"));

    const first = await readThroughCache(deps, KEY, CONSISTENT);
    expect(first).toMatchObject({
      item: { key: KEY, value: big("hello"), version: 1 },
      snapshot: 1,
      cache: "miss",
    });
    const second = await readThroughCache(deps, KEY, CONSISTENT);
    expect(second).toMatchObject({
      item: { value: big("hello"), version: 1 },
      cache: "hit",
    });
    // First call knew nothing; second asked "still version 1?".
    expect(shard.calls).toEqual([null, 1]);
  });

  it("always asks the shard, so a new value is seen at once", async () => {
    const { shard, deps } = setup();
    shard.write(big("old"));
    await readThroughCache(deps, KEY, CONSISTENT);
    shard.write(big("new"));

    const read = await readThroughCache(deps, KEY, CONSISTENT);
    expect(read).toMatchObject({
      item: { value: big("new"), version: 2 },
      cache: "miss",
    });
    // And the new version is what is cached from here on.
    expect((await readThroughCache(deps, KEY, CONSISTENT)).cache).toBe("hit");
  });

  it("sees a delete at once, and the re-created key after it", async () => {
    const { shard, deps } = setup();
    shard.write("v");
    await readThroughCache(deps, KEY, CONSISTENT);
    shard.write(null);
    expect((await readThroughCache(deps, KEY, CONSISTENT)).item).toEqual({
      key: KEY,
      value: null,
      version: null,
    });
    shard.write("back");
    expect((await readThroughCache(deps, KEY, CONSISTENT)).item.value).toBe(
      "back",
    );
  });

  it("stays correct when the cache stores nothing at all", async () => {
    const { store, shard, deps } = setup();
    store.storing = false;
    shard.write("hello");
    for (let read = 0; read < 3; read++) {
      const result = await readThroughCache(deps, KEY, CONSISTENT);
      expect(result).toMatchObject({
        item: { value: "hello" },
        cache: "miss",
      });
    }
    // Never claimed to know a version it could not supply the value for.
    expect(shard.calls).toEqual([null, null, null]);
  });

  it("does not claim a version whose value entry was evicted", async () => {
    const { store, shard, deps } = setup();
    shard.write("hello");
    await readThroughCache(deps, KEY, CONSISTENT);
    for (const url of [...store.entries.keys()]) {
      if (url.includes("/value/")) {
        store.entries.delete(url);
      }
    }
    const read = await readThroughCache(deps, KEY, CONSISTENT);
    expect(read).toMatchObject({ item: { value: "hello" }, cache: "miss" });
    expect(shard.calls).toEqual([null, null]);
  });

  it("ignores a corrupt pointer entry", async () => {
    const { store, shard, deps } = setup();
    shard.write("hello");
    await readThroughCache(deps, KEY, CONSISTENT);
    for (const url of [...store.entries.keys()]) {
      if (url.includes("/pointer/")) {
        store.entries.set(url, "not json");
      }
    }
    const read = await readThroughCache(deps, KEY, stale(60_000));
    expect(read).toMatchObject({ item: { value: "hello" }, cache: "miss" });
  });

  it("never serves a cached value that does not match the shard's digest", async () => {
    const { store, shard, deps } = setup();
    shard.write(big("genuine"));
    await readThroughCache(deps, KEY, CONSISTENT);
    // Another Worker on the zone plants a different value under the same
    // (key, version) entry.
    for (const url of [...store.entries.keys()]) {
      if (url.includes("/value/")) {
        store.entries.set(url, "FORGED");
      }
    }
    const read = await readThroughCache(deps, KEY, CONSISTENT);
    expect(read).toMatchObject({
      item: { value: big("genuine") },
      cache: "miss",
    });
    // Asked "still version 1?", got a digest that did not match, and then
    // asked for the value itself.
    expect(shard.calls).toEqual([null, 1, null]);
    // The bad entry was overwritten, so the next read is a hit again.
    expect(await readThroughCache(deps, KEY, CONSISTENT)).toMatchObject({
      item: { value: big("genuine") },
      cache: "hit",
    });
  });

  it("does not serve a cached value when the shard sends no digest", async () => {
    const { shard, deps } = setup();
    shard.write("hello");
    await readThroughCache(deps, KEY, CONSISTENT);
    const withoutDigest: ReadDeps = {
      ...deps,
      loadLatest: async (known) => {
        const { digest: _digest, ...rest } = await shard.loadLatest(known);
        return rest;
      },
    };
    const read = await readThroughCache(withoutDigest, KEY, CONSISTENT);
    expect(read).toMatchObject({ item: { value: "hello" }, cache: "miss" });
  });

  it("keeps deployments apart by origin", async () => {
    const { shard, deps } = setup();
    shard.write("hello");
    await readThroughCache(deps, KEY, CONSISTENT);
    const other = { ...deps, origin: "https://other.test" };
    expect((await readThroughCache(other, KEY, CONSISTENT)).cache).toBe("miss");
  });

  it("rewrites the pointer at most once per refresh interval", async () => {
    const { store, shard, clock, deps } = setup();
    shard.write(big("hello"));
    await readThroughCache(deps, KEY, CONSISTENT);
    const afterFirst = store.puts;
    // One value entry and one pointer.
    expect(afterFirst).toBe(2);

    for (let read = 0; read < 5; read++) {
      await readThroughCache(deps, KEY, CONSISTENT);
    }
    expect(store.puts).toBe(afterFirst);

    clock.now += POINTER_REFRESH_MS;
    await readThroughCache(deps, KEY, CONSISTENT);
    expect(store.puts).toBe(afterFirst + 1);
  });

  it("writes no pointer when stale reads are switched off", async () => {
    const { store, shard, deps } = setup();
    shard.write("hello");
    await readThroughCache(deps, KEY, { ...CONSISTENT, pointerTtlSeconds: 0 });
    expect(
      [...store.entries.keys()].some((url) => url.includes("/pointer/")),
    ).toBe(false);
  });
});

describe("small values (SMALL_VALUE_CHARS)", () => {
  /** Counts the cache lookups `read` makes. */
  async function lookups(
    store: FakeStore,
    read: () => Promise<unknown>,
  ): Promise<string[]> {
    const urls: string[] = [];
    const match = store.match.bind(store);
    store.match = (url) => {
      urls.push(url);
      return match(url);
    };
    try {
      await read();
      return urls;
    } finally {
      store.match = match;
    }
  }

  it("are fetched with the version check: one lookup, the pointer", async () => {
    const { store, shard, deps } = setup();
    shard.write("x".repeat(SMALL_VALUE_CHARS));
    await readThroughCache(deps, KEY, CONSISTENT);
    const urls = await lookups(store, async () => {
      expect(await readThroughCache(deps, KEY, CONSISTENT)).toMatchObject({
        item: { value: "x".repeat(SMALL_VALUE_CHARS), version: 1 },
        cache: "miss",
      });
    });
    expect(urls.map((url) => url.includes("/pointer/"))).toEqual([true]);
    expect(shard.calls).toEqual([null, null]);
  });

  it("records the size in the pointer, and a larger value is looked up", async () => {
    const { store, shard, deps } = setup();
    shard.write(big("v"));
    await readThroughCache(deps, KEY, CONSISTENT);
    const pointer = [...store.entries.entries()].find(([url]) =>
      url.includes("/pointer/"),
    );
    expect(JSON.parse(await (pointer?.[1] ?? "{}"))).toMatchObject({
      version: 1,
      size: SMALL_VALUE_CHARS + 1,
    });
    expect(
      (await lookups(store, () => readThroughCache(deps, KEY, CONSISTENT)))
        .length,
    ).toBe(2);
  });

  it("treat a pointer without a size (an older release's) as before", async () => {
    const { store, shard, deps } = setup();
    shard.write("hello");
    await readThroughCache(deps, KEY, CONSISTENT);
    for (const [url, body] of [...store.entries.entries()]) {
      if (url.includes("/pointer/")) {
        const { size: _size, ...older } = JSON.parse(await body) as Record<
          string,
          unknown
        >;
        store.entries.set(url, JSON.stringify(older));
      }
    }
    const urls = await lookups(store, async () => {
      expect(await readThroughCache(deps, KEY, CONSISTENT)).toMatchObject({
        item: { value: "hello" },
        cache: "hit",
      });
    });
    expect(urls.length).toBe(2);
    expect(shard.calls).toEqual([null, 1]);
  });

  it("are not written to the cache again on every read", async () => {
    const { store, shard, deps } = setup();
    shard.write("hello");
    await readThroughCache(deps, KEY, CONSISTENT);
    const afterFirst = store.puts;
    expect(afterFirst).toBe(2);
    for (let read = 0; read < 5; read++) {
      // semguard: -typescript/no-await-in-loop -- reads one after the other
      await readThroughCache(deps, KEY, CONSISTENT);
    }
    expect(store.puts).toBe(afterFirst);
    // A stale-tolerant reader still finds the value entry.
    expect((await readThroughCache(deps, KEY, stale(60_000))).cache).toBe(
      "stale",
    );
  });
});

describe("cache failures", () => {
  it("still answers the read when a cache write fails", async () => {
    const { store, shard, deps } = setup();
    store.put = () => Promise.reject(new Error("cache is broken"));
    shard.write("hello");
    const read = await readThroughCache(deps, KEY, CONSISTENT);
    expect(read).toMatchObject({ item: { value: "hello" }, cache: "miss" });
  });

  // The Cache API's messages quote the entry's URL, which holds the key.
  it("logs a failed cache write by its name, never its message", async () => {
    const { store, shard, deps } = setup();
    const key = `secret-key-${crypto.randomUUID()}`;
    const written: Promise<unknown>[] = [];
    store.put = (url) => Promise.reject(new TypeError(`cannot put ${url}`));
    shard.write("hello");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await readThroughCache(
        { ...deps, background: (work) => void written.push(work) },
        key,
        CONSISTENT,
      );
      await Promise.all(written);
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes("cache write failed"))).toBe(
        true,
      );
      expect(lines.join("\n")).not.toContain("secret-key");
      expect(lines.join("\n")).toContain('"errorName":"TypeError"');
    } finally {
      warn.mockRestore();
    }
  });

  it("answers from the shard when a cache read fails, logging no URL", async () => {
    const { store, shard, deps } = setup();
    const key = `secret-key-${crypto.randomUUID()}`;
    store.match = (url) => Promise.reject(new TypeError(`cannot match ${url}`));
    shard.write("hello");
    const logged = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    try {
      const read = await readThroughCache(deps, key, stale(10_000));
      expect(read).toMatchObject({ item: { value: "hello" }, cache: "miss" });
      const lines = logged.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes("cache read failed"))).toBe(
        true,
      );
      expect(lines.join("\n")).not.toContain("secret-key");
    } finally {
      logged.mockRestore();
    }
  });

  it("does not wait for cache writes before answering", async () => {
    const { store, shard, deps } = setup();
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    store.put = () => blocked;
    shard.write("hello");
    const read = await readThroughCache(deps, KEY, CONSISTENT);
    expect(read.item.value).toBe("hello");
    release();
  });
});

describe("stale-tolerant reads (client opt-in)", () => {
  it("answers from the cache alone while the pointer is young enough", async () => {
    const { shard, clock, deps } = setup();
    shard.write("hello");
    await readThroughCache(deps, KEY, CONSISTENT);

    clock.now += 4_000;
    const read = await readThroughCache(deps, KEY, stale(5_000));
    expect(read).toMatchObject({
      item: { value: "hello", version: 1 },
      snapshot: 1,
      cache: "stale",
    });
    // The shard was not asked again.
    expect(shard.calls).toEqual([null]);
  });

  it("can therefore be out of date, by at most what the client allowed", async () => {
    const { shard, clock, deps } = setup();
    shard.write("old");
    await readThroughCache(deps, KEY, CONSISTENT);
    shard.write("new");

    clock.now += 4_000;
    expect((await readThroughCache(deps, KEY, stale(5_000))).item.value).toBe(
      "old",
    );
    // Past the allowed age, the shard is asked and the truth comes back.
    clock.now += 2_000;
    expect((await readThroughCache(deps, KEY, stale(5_000))).item.value).toBe(
      "new",
    );
  });

  it("guarantees read-your-writes with the writer's snapshot", async () => {
    const { shard, deps } = setup();
    shard.write("old");
    await readThroughCache(deps, KEY, CONSISTENT);
    // The client writes and is told its write is snapshot 2.
    shard.write("mine");
    const myWrite = shard.snapshot;

    // The cached pointer is from snapshot 1: too old for this client.
    const read = await readThroughCache(deps, KEY, stale(60_000, myWrite));
    expect(read.item.value).toBe("mine");
    expect(read.cache).not.toBe("stale");

    // From now on the cache is new enough for that same client.
    const again = await readThroughCache(deps, KEY, stale(60_000, myWrite));
    expect(again).toMatchObject({ item: { value: "mine" }, cache: "stale" });
  });

  it("applies read-your-writes to deletes too", async () => {
    const { shard, deps } = setup();
    shard.write("doomed");
    await readThroughCache(deps, KEY, CONSISTENT);
    shard.write(null);
    const read = await readThroughCache(
      deps,
      KEY,
      stale(60_000, shard.snapshot),
    );
    expect(read.item.value).toBeNull();

    // The absence itself is then served stale.
    const again = await readThroughCache(deps, KEY, stale(60_000));
    expect(again).toMatchObject({
      item: { value: null, version: null },
      cache: "stale",
    });
    expect(shard.calls).toHaveLength(2);
  });

  it("falls back to the shard when the value entry is gone", async () => {
    const { store, shard, deps } = setup();
    shard.write("hello");
    await readThroughCache(deps, KEY, CONSISTENT);
    for (const url of [...store.entries.keys()]) {
      if (url.includes("/value/")) {
        store.entries.delete(url);
      }
    }
    const read = await readThroughCache(deps, KEY, stale(60_000));
    expect(read).toMatchObject({ item: { value: "hello" }, cache: "miss" });
  });

  it("never serves stale without the opt-in", async () => {
    const { shard, deps } = setup();
    shard.write("old");
    await readThroughCache(deps, KEY, CONSISTENT);
    shard.write("new");
    expect((await readThroughCache(deps, KEY, CONSISTENT)).item.value).toBe(
      "new",
    );
  });
});
