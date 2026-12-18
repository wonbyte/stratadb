import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearConfigCache,
  CONFIG_KV_KEY,
  DEFAULT_CONFIG,
  type RuntimeConfig,
} from "../../src/core/config";
import type { Account } from "../../src/ledger/ledger";
import { cacheOrigin } from "../../src/routes/kv";
import { SMALL_VALUE_CHARS } from "../../src/kv/read-cache";
import {
  call,
  callJson,
  present,
  unique,
  uniqueOnShard,
  type ErrorBody,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";

/**
 * These tests go through the Worker and use the real Cache API of the test
 * runtime. They can show hits, misses and the read-your-writes rule, but
 * not multi-region behaviour or TTL expiry (the cache simulator ignores
 * fake timers); read-cache.test.ts covers expiry with an injected clock.
 */

afterEach(async () => {
  await env.CONFIG.delete(CONFIG_KV_KEY);
  clearConfigCache();
});

function kvPath(key: string): string {
  return `/kv/${encodeURIComponent(key)}`;
}

async function put(key: string, value: string): Promise<number> {
  const response = await call(kvPath(key), { method: "PUT", body: value });
  await response.body?.cancel();
  return Number(response.headers.get("x-stratadb-snapshot"));
}

interface Read {
  status: number;
  body: string;
  cache: string | null;
  snapshot: number;
}

async function get(
  key: string,
  headers: Record<string, string> = {},
): Promise<Read> {
  const response = await call(kvPath(key), { headers });
  return {
    status: response.status,
    body: await response.text(),
    cache: response.headers.get("x-stratadb-cache"),
    snapshot: Number(response.headers.get("x-stratadb-snapshot")),
  };
}

const STALE_OK = { "cache-control": "max-stale=30" };

async function setConfig(config: Partial<RuntimeConfig>): Promise<Response> {
  return callJson("PUT", "/admin/config", { ...DEFAULT_CONFIG, ...config });
}

describe("cached key-value reads", () => {
  // Values longer than SMALL_VALUE_CHARS: a smaller one is sent by the
  // shard with its version check, never looked up (read-cache.ts).
  const ONE = "one".padEnd(SMALL_VALUE_CHARS + 1, ".");
  const TWO = "two".padEnd(SMALL_VALUE_CHARS + 1, ".");

  it("misses once, then hits, and a write is visible immediately", async () => {
    const key = unique("k");
    await put(key, ONE);

    expect(await get(key)).toMatchObject({ body: ONE, cache: "miss" });
    expect(await get(key)).toMatchObject({ body: ONE, cache: "hit" });

    await put(key, TWO);
    // Confirmed reads never return the old value, cached or not.
    expect(await get(key)).toMatchObject({ body: TWO, cache: "miss" });
    expect(await get(key)).toMatchObject({ body: TWO, cache: "hit" });
  });

  it("makes the hit rate measurable from the response header", async () => {
    const READS = 20;
    async function statusesOf(value: string): Promise<Record<string, number>> {
      const key = unique("k");
      await put(key, value);
      const statuses = new Map<string, number>();
      for (let read = 0; read < READS; read++) {
        // semguard: -typescript/no-await-in-loop -- reads one after the other
        const { cache } = await get(key);
        statuses.set(cache ?? "none", (statuses.get(cache ?? "none") ?? 0) + 1);
      }
      return Object.fromEntries(statuses);
    }
    expect(await statusesOf(ONE)).toEqual({ miss: 1, hit: READS - 1 });
    // A small value always comes from the shard.
    expect(await statusesOf("v")).toEqual({ miss: READS });
  });

  it("reports the snapshot of every read and write", async () => {
    const key = unique("k");
    const written = await put(key, "v");
    expect(written).toBeGreaterThan(0);
    expect((await get(key)).snapshot).toBe(written);

    const deleted = await call(kvPath(key), { method: "DELETE" });
    expect(Number(deleted.headers.get("x-stratadb-snapshot"))).toBe(
      written + 1,
    );
  });

  it("answers 304 to If-None-Match with the current version", async () => {
    const key = unique("k");
    await put(key, "v");
    const first = await call(kvPath(key));
    const etag = present(first.headers.get("etag"), "an ETag");
    await first.body?.cancel();

    const unchanged = await call(kvPath(key), {
      headers: { "if-none-match": etag },
    });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("etag")).toBe(etag);
    expect(await unchanged.text()).toBe("");

    await put(key, "changed");
    const changed = await call(kvPath(key), {
      headers: { "if-none-match": etag },
    });
    expect(changed.status).toBe(200);
    expect(await changed.text()).toBe("changed");
  });

  it.each([
    ["a weak validator", (etag: string) => `W/${etag}`],
    ["a list holding it", (etag: string) => `"999999", ${etag}`],
    ["*", () => "*"],
  ])(
    "answers 304 to If-None-Match with %s (RFC 9110)",
    async (_label, header) => {
      const key = unique("k");
      await put(key, "v");
      const first = await call(kvPath(key));
      const etag = present(first.headers.get("etag"), "an ETag");
      await first.body?.cancel();
      const unchanged = await call(kvPath(key), {
        headers: { "if-none-match": header(etag) },
      });
      expect(unchanged.status).toBe(304);
      await unchanged.body?.cancel();
      const other = await call(kvPath(key), {
        headers: { "if-none-match": `"999999", W/"999998"` },
      });
      expect(other.status).toBe(200);
      await other.body?.cancel();
    },
  );

  it("marks key-value reads as revalidate-only for downstream caches", async () => {
    const key = unique("k");
    await put(key, "v");
    const response = await call(kvPath(key));
    await response.body?.cancel();
    expect(response.headers.get("cache-control")).toBe("private, no-cache");
  });

  it("does not cache snapshot reads", async () => {
    const key = unique("k");
    const snapshot = await put(key, "v");
    for (let read = 0; read < 2; read++) {
      expect(
        (await call(`${kvPath(key)}?snapshot=${snapshot}`)).headers.get(
          "x-stratadb-cache",
        ),
      ).toBe("bypass");
    }
  });

  it("reports a missing key with the cache status too", async () => {
    const response = await call(kvPath(unique("missing")));
    expect(response.status).toBe(404);
    expect(response.headers.get("x-stratadb-cache")).toBe("miss");
    expect((await response.json<ErrorBody>()).error).toBe("not_found");
  });
});

describe("cache entries planted by another Worker on the zone", () => {
  async function plant(key: string, version: number): Promise<void> {
    const origin = cacheOrigin(env);
    const encoded = encodeURIComponent(key);
    await caches.default.put(
      `${origin}/__cache/v1/value/${encoded}?version=${version}`,
      new Response("FORGED", { headers: { "cache-control": "max-age=3600" } }),
    );
    await caches.default.put(
      `${origin}/__cache/v1/pointer/${encoded}`,
      new Response(
        JSON.stringify({ version, snapshot: version, storedAt: runtimeNow() }),
        { headers: { "cache-control": "max-age=60" } },
      ),
    );
  }

  it("are checked against the shard's digest and never served", async () => {
    const key = unique("planted");
    const version = await put(key, "genuine");
    await plant(key, version);
    const read = await get(key);
    expect(read).toMatchObject({ status: 200, body: "genuine", cache: "miss" });
    // The genuine value replaced the planted entry.
    expect(await get(key)).toMatchObject({ body: "genuine", cache: "hit" });
  });
});

describe("read-your-writes with stale-tolerant reads", () => {
  it("serves from the cache alone when the client allows staleness", async () => {
    const key = unique("k");
    await put(key, "v");
    await get(key);
    expect(await get(key, STALE_OK)).toMatchObject({
      body: "v",
      cache: "stale",
    });
  });

  it("can show an old value to a client that did not say what it wrote", async () => {
    const key = unique("k");
    await put(key, "old");
    await get(key);
    await put(key, "new");
    // This is the staleness the client asked for.
    expect(await get(key, STALE_OK)).toMatchObject({
      body: "old",
      cache: "stale",
    });
  });

  it("never shows a writer anything older than its own write", async () => {
    const key = unique("k");
    await put(key, "old");
    await get(key);
    const mine = await put(key, "mine");

    const read = await get(key, {
      ...STALE_OK,
      "x-stratadb-min-snapshot": String(mine),
    });
    expect(read.body).toBe("mine");
    expect(read.snapshot).toBeGreaterThanOrEqual(mine);
  });

  it("holds for a delete as well", async () => {
    const key = unique("k");
    await put(key, "doomed");
    await get(key);
    const deleted = await call(kvPath(key), { method: "DELETE" });
    const mine = deleted.headers.get("x-stratadb-snapshot") as string;

    const read = await get(key, {
      ...STALE_OK,
      "x-stratadb-min-snapshot": mine,
    });
    expect(read.status).toBe(404);
  });

  it("holds through a burst of writes each followed by a stale-tolerant read", async () => {
    const key = unique("k");
    for (let round = 0; round < 15; round++) {
      const mine = await put(key, `value-${round}`);
      const read = await get(key, {
        ...STALE_OK,
        "x-stratadb-min-snapshot": String(mine),
      });
      expect(read.body).toBe(`value-${round}`);
    }
  });

  it("rejects a malformed min-snapshot header", async () => {
    const key = unique("k");
    await put(key, "v");
    const response = await call(kvPath(key), {
      headers: { "x-stratadb-min-snapshot": "soon" },
    });
    expect(response.status).toBe(400);
    await response.body?.cancel();
  });
});

describe("ledger balances are never served from a cache", () => {
  const HOME = "shard-1";

  async function balanceOf(
    accountId: string,
    headers: Record<string, string> = {},
  ): Promise<{ balance: number; response: Response }> {
    const response = await call(`/ledger/accounts/${accountId}`, { headers });
    const account = await response.json<Account>();
    return { balance: account.balance, response };
  }

  it("marks every ledger response no-store and never touches the read cache", async () => {
    const account = uniqueOnShard("acct", HOME);
    const created = await callJson("PUT", `/ledger/accounts/${account}`, {});
    await created.body?.cancel();
    expect(created.headers.get("cache-control")).toBe("no-store");

    const { response } = await balanceOf(account);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-stratadb-cache")).toBeNull();
    expect(response.headers.get("etag")).toBeNull();
  });

  it("returns the exact balance after every transfer, even to a client asking for stale data", async () => {
    const bank = uniqueOnShard("bank", HOME);
    const user = uniqueOnShard("user", HOME);
    // A second account on another shard, so both transfer paths are used.
    const remote = uniqueOnShard("user", "shard-2");
    await (
      await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
    ).body?.cancel();
    for (const account of [user, remote]) {
      await (
        await callJson("PUT", `/ledger/accounts/${account}`, {})
      ).body?.cancel();
    }

    let expectedUser = 0;
    let expectedRemote = 0;
    for (let round = 1; round <= 12; round++) {
      const toRemote = round % 2 === 0;
      const transfer = await callJson(
        "POST",
        "/ledger/transfers",
        {
          fromAccount: bank,
          toAccount: toRemote ? remote : user,
          amount: round,
        },
        { "idempotency-key": unique("pay") },
      );
      expect(transfer.status).toBe(201);
      await transfer.body?.cancel();
      if (toRemote) {
        expectedRemote += round;
      } else {
        expectedUser += round;
      }
      // The client explicitly invites a stale answer; a balance must not
      // take the invitation.
      expect((await balanceOf(user, STALE_OK)).balance).toBe(expectedUser);
      expect((await balanceOf(remote, STALE_OK)).balance).toBe(expectedRemote);
    }
  });

  it("never lets concurrent readers see a balance that was never true", async () => {
    const bank = uniqueOnShard("bank", HOME);
    const user = uniqueOnShard("user", HOME);
    await (
      await callJson("PUT", `/ledger/accounts/${bank}`, { kind: "system" })
    ).body?.cancel();
    await (
      await callJson("PUT", `/ledger/accounts/${user}`, {})
    ).body?.cancel();

    const TRANSFERS = 20;
    const writes = Array.from({ length: TRANSFERS }, () =>
      callJson(
        "POST",
        "/ledger/transfers",
        { fromAccount: bank, toAccount: user, amount: 5 },
        { "idempotency-key": unique("pay") },
      ),
    );
    const reads = Array.from({ length: TRANSFERS }, () => balanceOf(user));
    const [, balances] = await Promise.all([
      Promise.all(writes).then((responses) =>
        Promise.all(responses.map((response) => response.body?.cancel())),
      ),
      Promise.all(reads),
    ]);
    for (const { balance } of balances) {
      // Every observed balance is a whole number of committed transfers.
      expect(balance % 5).toBe(0);
      expect(balance).toBeGreaterThanOrEqual(0);
      expect(balance).toBeLessThanOrEqual(TRANSFERS * 5);
    }
    expect((await balanceOf(user)).balance).toBe(TRANSFERS * 5);
  });
});

describe("runtime configuration", () => {
  it("GET /admin/config shows the defaults when nothing is stored", async () => {
    const response = await call("/admin/config");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(DEFAULT_CONFIG);
  });

  it("PUT /admin/config stores a configuration and takes effect here at once", async () => {
    const response = await setConfig({ maxStaleSeconds: 5 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ maxStaleSeconds: 5 });
    expect(await (await call("/admin/config")).json()).toMatchObject({
      maxStaleSeconds: 5,
    });
    expect(await env.CONFIG.get(CONFIG_KV_KEY, "json")).toMatchObject({
      maxStaleSeconds: 5,
    });
  });

  it.each([
    ["an incomplete configuration", { cacheEnabled: true }],
    ["a wrong type", { ...DEFAULT_CONFIG, readOnly: "no" }],
    ["an out-of-range value", { ...DEFAULT_CONFIG, maxStaleSeconds: 9_999 }],
  ])("answers 400 for %s and stores nothing", async (_label, body) => {
    const response = await callJson("PUT", "/admin/config", body);
    expect(response.status).toBe(400);
    await response.body?.cancel();
    expect(await env.CONFIG.get(CONFIG_KV_KEY)).toBeNull();
  });

  it("cacheEnabled: false bypasses the cache", async () => {
    const key = unique("k");
    await put(key, "v");
    await (await setConfig({ cacheEnabled: false })).body?.cancel();
    for (let read = 0; read < 2; read++) {
      expect(await get(key)).toMatchObject({ body: "v", cache: "bypass" });
    }
  });

  it("maxStaleSeconds: 0 turns stale reads off whatever the client asks", async () => {
    const key = unique("k");
    await (await setConfig({ maxStaleSeconds: 0 })).body?.cancel();
    await put(key, "old");
    await get(key);
    await put(key, "new");
    expect((await get(key, STALE_OK)).body).toBe("new");
  });

  it("caps the staleness a client may ask for", async () => {
    const key = unique("k");
    await (await setConfig({ maxStaleSeconds: 1 })).body?.cancel();
    await put(key, "old");
    await get(key);
    await put(key, "new");
    // Asked for an hour; allowed one second, which has not passed yet.
    const read = await get(key, { "cache-control": "max-stale=3600" });
    expect(read.cache).toBe("stale");
  });
});

describe("read-only mode", () => {
  it("refuses writes with 503 and Retry-After, and still serves reads", async () => {
    const key = unique("k");
    await put(key, "v");
    await (await setConfig({ readOnly: true })).body?.cancel();

    const refused: [string, RequestInit][] = [
      [kvPath(key), { method: "PUT", body: "x" }],
      [kvPath(key), { method: "DELETE" }],
      [`/ledger/accounts/${unique("a")}`, { method: "PUT" }],
      ["/ledger/transfers", { method: "POST", body: "{}" }],
      ["/transactions/commit", { method: "POST", body: "{}" }],
    ];
    for (const [path, init] of refused) {
      const response = await call(path, init);
      expect(response.status, `${init.method} ${path}`).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect((await response.json<ErrorBody>()).error).toBe("read_only");
    }

    expect((await get(key)).body).toBe("v");
    const read = await callJson("POST", "/transactions/read", { keys: [key] });
    expect(read.status).toBe(200);
    await read.body?.cancel();
    const health = await call("/health");
    expect(health.status).toBe(200);
    await health.body?.cancel();
  });

  it("can be switched off again, because admin routes stay writable", async () => {
    const key = unique("k");
    await (await setConfig({ readOnly: true })).body?.cancel();
    const off = await setConfig({ readOnly: false });
    expect(off.status).toBe(200);
    await off.body?.cancel();
    expect(await put(key, "v")).toBeGreaterThan(0);
  });
});
