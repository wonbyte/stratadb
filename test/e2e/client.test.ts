/**
 * The TypeScript client (client/src), against the real Worker.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LIMITS,
  type KvChange,
  MAX_RESPONSE_BYTES,
  Strata,
  // semguard: -typescript/no-deep-package-imports -- imported by its package name; vitest.config.ts and test/tsconfig.json map that name to the source on purpose, so the tests run the client as written, not a build (semguard reports the import on its last name)
  StrataError,
} from "@wonbyte/stratadb-client";
import { runInDurableObject } from "cloudflare:test";
import type { Shard } from "../../src/shard/shard";
import { allShardNames, resetCluster, shardStub } from "../support/cluster";
import { callJson, present, unique, uniqueOnShard } from "../support/helpers";
import { compareKeys } from "../../src/kv/kv";
import { slotOf } from "../../src/slots/partition";
import { encodeChangeCursor } from "../../src/routes/kv";
import {
  runtimeNow,
  START_EARLY_TIMEOUT_MS,
  startEarlyInBudgetWindow,
  stopwatch,
} from "../support/clock";

function worker(request: Request): Promise<Response> {
  return exports.default.fetch(request);
}

function client(
  options: Partial<ConstructorParameters<typeof Strata>[0]> = {},
): Strata {
  return new Strata({
    url: "https://stratadb.test",
    token: env.API_TOKEN,
    fetch: worker,
    retryBaseMs: 1,
    ...options,
  });
}

beforeEach(async () => {
  await resetCluster();
});

/** `error`, which the test expects to be an Error. */
function asError(error: unknown): Error {
  if (!(error instanceof Error)) {
    throw new Error(`expected an Error, got ${String(error)}`);
  }
  return error;
}

/** `error`, which the test expects to be a StrataError. */
function asStrataError(error: unknown): StrataError {
  if (!(error instanceof StrataError)) {
    throw new Error(`expected a StrataError, got ${String(error)}`);
  }
  return error;
}

describe("client: key-value", () => {
  it("writes, reads, updates conditionally and deletes", async () => {
    const db = client();
    const key = unique("client/a b");
    expect(await db.kv.get(key)).toBeNull();

    const created = await db.kv.put(key, "one", { ifAbsent: true });
    expect(created).toMatchObject({ key, created: true, replayed: false });
    const read = await db.kv.get(key);
    expect(read).toMatchObject({ value: "one", version: created.version });
    expect(read?.snapshot).toBeGreaterThan(0);

    const updated = await db.kv.put(key, "two", {
      ifVersion: created.version,
    });
    expect(updated.created).toBe(false);
    const stale = await db.kv
      .put(key, "three", { ifVersion: created.version })
      .catch((error: unknown) => error);
    expect(stale).toBeInstanceOf(StrataError);
    expect(stale).toMatchObject({ status: 412, code: "precondition_failed" });

    await db.kv.delete(key, { ifVersion: updated.version });
    expect(await db.kv.get(key)).toBeNull();
    // Deleting again still succeeds.
    await db.kv.delete(key);
  });

  it("addresses keys with slashes, encoded slashes and dots exactly", async () => {
    const db = client();
    const base = unique("client-path");
    for (const key of [`${base}/a/b`, `${base}%2Fx`, `${base}/..x/.y`]) {
      await db.kv.put(key, key);
      expect((await db.kv.get(key))?.value).toBe(key);
      await db.kv.delete(key);
      expect(await db.kv.get(key)).toBeNull();
    }
  });

  it('refuses a key or account id of "." or "..", which would change the route', async () => {
    const db = client();
    for (const id of [".", ".."]) {
      for (const attempt of [
        () => db.kv.get(id),
        () => db.kv.put(id, "x"),
        () => db.kv.delete(id),
        () => db.ledger.openAccount(id),
        () => db.ledger.account(id),
        () => db.ledger.entries(id),
      ]) {
        await expect(attempt()).rejects.toThrow(TypeError);
      }
    }
  });

  it("round-trips bytes and JSON, and expiring keys", async () => {
    const db = client();
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
    const key = unique("client-bytes");
    await db.kv.put(key, bytes);
    expect((await db.kv.getBytes(key))?.value).toEqual(bytes);

    const doc = unique("client-json");
    await db.kv.putJson(doc, { items: [1, 2] }, { ttlSeconds: 60 });
    const read = await db.kv.getJson<{ items: number[] }>(doc);
    expect(read?.value.items).toEqual([1, 2]);
    expect(read?.expiresAt).toBeGreaterThan(runtimeNow());
  });

  it("replays a write sent again with the same idempotency key", async () => {
    const db = client();
    const key = unique("client-idem");
    const first = await db.kv.put(key, "v", { idempotencyKey: "same" });
    const again = await db.kv.put(key, "v", { idempotencyKey: "same" });
    expect(again).toMatchObject({ version: first.version, replayed: true });
  });

  it("lists every key under a tag, page by page, and reads many", async () => {
    const db = client();
    const tag = `{${unique("client-list")}}`;
    const keys = Array.from({ length: 7 }, (_, i) => `${tag}:${i}`);
    for (const key of keys) {
      await db.kv.put(key, `value ${key}`);
    }
    const page = await db.kv.list(`${tag}:`, { limit: 3 });
    expect(page.items.map((item) => item.key)).toEqual(keys.slice(0, 3));
    expect(page.next).toBe(keys[2]);

    const all: string[] = [];
    for await (const item of db.kv.listAll(`${tag}:`, { limit: 2 })) {
      all.push(item.key);
    }
    expect(all).toEqual(keys);

    const batch = await db.kv.getMany([
      present(keys[0], "key 0"),
      "client-missing",
    ]);
    expect(batch.items).toEqual([
      expect.objectContaining({ key: keys[0], value: `value ${keys[0]}` }),
      { key: "client-missing", value: null, version: null },
    ]);
  });
});

describe("client: change feed", () => {
  it("watches a prefix from now, and resumes from a batch's cursor", async () => {
    const db = client();
    const prefix = `{${unique("watch")}}:`;
    const watch = db.kv.watchPrefix(prefix, { waitSeconds: 5 });
    // The first batch is the cursor of now, with no changes.
    const start = await watch.next();
    expect(start.done).toBe(false);
    expect(start.value?.changes).toEqual([]);
    const cursor = present(start.value?.cursor, "a cursor");

    await db.kv.put(`${prefix}a`, "1");
    const first = await watch.next();
    expect(
      first.value?.changes.map((change: KvChange) => change.value),
    ).toEqual(["1"]);
    await watch.return(undefined);

    await db.kv.delete(`${prefix}a`);
    const resumed = db.kv.watchPrefix(prefix, { cursor, waitSeconds: 0 });
    const replay = await resumed.next();
    expect(replay.value?.changes).toEqual([
      expect.objectContaining({ key: `${prefix}a`, value: "1" }),
      expect.objectContaining({ key: `${prefix}a`, deleted: true }),
    ]);
    await resumed.return(undefined);
    const page = await db.kv.changes(prefix, { cursor });
    expect(page.changes).toHaveLength(2);
    expect(page.more).toBe(false);
  });

  it("retries a request that got no answer with the same cursor", async () => {
    const prefix = `{${unique("watch-retry")}}:`;
    const cursors: (string | null)[] = [];
    let failures = 0;
    const db = client({
      retries: 0,
      fetch: (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/kv-changes") {
          cursors.push(url.searchParams.get("cursor"));
          if (cursors.length === 2 && failures < 2) {
            failures += 1;
            cursors.pop();
            return Promise.reject(new Error("connection reset"));
          }
        }
        return worker(request);
      },
    });
    const watch = db.kv.watchPrefix(prefix, { waitSeconds: 0 });
    const start = await watch.next();
    await db.kv.put(`${prefix}k`, "v");
    const next = await watch.next();
    expect(failures).toBe(2);
    expect(next.value?.changes.map((change: KvChange) => change.key)).toEqual([
      `${prefix}k`,
    ]);
    expect(cursors[1]).toBe(start.value?.cursor);
    await watch.return(undefined);
  });

  it("throws cursor_expired for a cursor the feed cannot serve", async () => {
    const db = client();
    const prefix = `{${unique("watch-expired")}}:`;
    const ahead = encodeChangeCursor(slotOf(prefix), 1_000_000);
    const watch = db.kv.watchPrefix(prefix, { cursor: ahead });
    const error = await watch.next().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(StrataError);
    expect(error).toMatchObject({ status: 410, code: "cursor_expired" });
  });

  it("stops when the caller's signal aborts", async () => {
    const db = client();
    const prefix = `{${unique("watch-stop")}}:`;
    const stop = new AbortController();
    const watch = db.kv.watchPrefix(prefix, {
      waitSeconds: 5,
      signal: stop.signal,
    });
    await watch.next();
    const waiting = watch.next().catch((thrown: unknown) => thrown);
    stop.abort(new Error("stopped"));
    expect(await waiting).toMatchObject({ message: "stopped" });
  });

  // With a wait of 0 (given, or from a timeoutMs under 3 seconds) a
  // quiet prefix was asked again at once, without end, until rate limited.
  it.each([
    ["waitSeconds: 0", { waitSeconds: 0 }, {}],
    ["timeoutMs: 2_000", {}, { timeoutMs: 2_000 }],
  ] as const)(
    "pauses between empty pages that did not wait (%s)",
    async (_name, watchOptions, clientOptions) => {
      const prefix = `{${unique("watch-idle")}}:`;
      let requests = 0;
      const stop = new AbortController();
      const db = client({
        ...clientOptions,
        fetch: (request) => {
          if (new URL(request.url).pathname === "/kv-changes") {
            requests += 1;
            // A loop that does not pause may never let a timer run.
            if (requests > 20) {
              stop.abort(new Error("stopped"));
            }
          }
          return worker(request);
        },
      });
      const watch = db.kv.watchPrefix(prefix, {
        ...watchOptions,
        signal: stop.signal,
      });
      await watch.next();
      const waiting = watch.next().catch((thrown: unknown) => thrown);
      // What is checked is that nothing is asked for half a second: there
      // is no event to wait on, and the client takes no clock or sleep.
      // semguard: -tests-inject-time -- as below
      // semguard: -typescript/no-sleep-in-tests -- the test asserts the absence of a request over a real interval; the client's pause is a real timer it cannot be handed
      await new Promise((resolve) => setTimeout(resolve, 500));
      stop.abort(new Error("stopped"));
      expect(await waiting).toMatchObject({ message: "stopped" });
      // The first request, the empty one after it, and no more: the
      // pause is at least a second.
      expect(requests).toBeLessThanOrEqual(2);
    },
  );

  // A wait at or above the attempt's time limit made every attempt time
  // out instead of answering an empty page.
  it("gives a long poll the time limit plus its wait", async () => {
    const db = client({ timeoutMs: 1_000, retries: 0 });
    const prefix = `{${unique("changes-wait")}}:`;
    const start = await db.kv.changes(prefix);
    const elapsed = await stopwatch();
    const page = await db.kv.changes(prefix, {
      cursor: start.cursor,
      waitSeconds: 2,
    });
    expect(page.changes).toEqual([]);
    expect(page.cursor).toBe(start.cursor);
    // The server held it for the wait: the attempt outlived timeoutMs.
    expect(await elapsed()).toBeGreaterThanOrEqual(1_000);
  });

  it("waits no longer than its attempts' time limit allows", () => {
    expect(client({ timeoutMs: 10_000 }).longPollSeconds()).toBe(8);
    expect(client({ timeoutMs: 0 }).longPollSeconds()).toBe(20);
    expect(client({ timeoutMs: 60_000 }).longPollSeconds()).toBe(20);
    expect(client({ timeoutMs: 1_000 }).longPollSeconds()).toBe(0);
  });
});

describe("client: more", () => {
  it("splits a batch read above 100 keys", async () => {
    const db = client();
    const tag = `{${unique("client-many")}}`;
    const keys = Array.from({ length: 150 }, (_, i) => `${tag}:${i}`);
    await db.kv.put(present(keys[149], "key 149"), "last");
    const batch = await db.kv.getMany(keys);
    expect(batch.items).toHaveLength(150);
    expect(batch.items[149]).toMatchObject({ value: "last" });
  });

  it("cancels a call with its signal, without another attempt", async () => {
    let calls = 0;
    const controller = new AbortController();
    const db = client({
      fetch: (request) => {
        calls += 1;
        return new Promise((_, reject) =>
          request.signal.addEventListener("abort", () =>
            reject(request.signal.reason),
          ),
        );
      },
    });
    const pending = db.kv.get("k", { signal: controller.signal });
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
    expect(calls).toBe(1);
  });

  it("reports no answer as a StrataError whose outcome is unknown", async () => {
    const db = client({
      retries: 0,
      fetch: () => Promise.reject(new Error("connection reset")),
    });
    const error = await db.kv.put("k", "v").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StrataError);
    expect(error).toMatchObject({ status: 0, code: "network" });
    expect(asStrataError(error).outcomeUnknown).toBe(true);
    const readOnly = new StrataError(503, "read_only", "r", null, 1);
    expect(readOnly.outcomeUnknown).toBe(false);
  });

  it("counts every 5xx that may follow an applied write as outcome unknown", () => {
    for (const [status, code] of [
      [503, "transfer_in_progress"],
      [503, "overloaded"],
      [500, "internal"],
      [500, "transaction_not_prepared"],
      [500, "http_error"],
      [502, "http_error"],
      [504, "http_error"],
      [524, "http_error"],
      [200, "bad_response"],
    ] as const) {
      const error = new StrataError(status, code, "r", null, null);
      expect(error.outcomeUnknown, `${status} ${code}`).toBe(true);
    }
    for (const [status, code] of [
      [503, "read_only"],
      [503, "key_locked"],
      [503, "stale_map"],
      [503, "slot_migrating"],
      [503, "misconfigured"],
      [429, "rate_limited"],
      [409, "transaction_conflict"],
      [404, "http_error"],
      [0, "invalid_request"],
    ] as const) {
      const error = new StrataError(status, code, "r", null, null);
      expect(error.outcomeUnknown, `${status} ${code}`).toBe(false);
    }
  });

  it("exposes the server's retryable and hint, and null from an older server", async () => {
    const db = client();
    const conflict = await db.kv
      .put(unique("client-hint"), "v", { ifVersion: 999_999 })
      .catch((e: unknown) => e);
    expect(conflict).toBeInstanceOf(StrataError);
    expect(conflict).toMatchObject({
      status: 412,
      code: "precondition_failed",
      retryable: false,
    });
    expect(asStrataError(conflict).hint).toMatch(/re-read/);
    const older = client({
      retries: 0,
      fetch: () =>
        Promise.resolve(
          Response.json(
            { error: "forbidden", reason: "no", requestId: "r" },
            { status: 403 },
          ),
        ),
    });
    const refused = await older.kv.get("k").catch((e: unknown) => e);
    expect(refused).toMatchObject({
      code: "forbidden",
      retryable: null,
      hint: null,
    });
    // Malformed fields are not taken.
    const odd = client({
      retries: 0,
      fetch: () =>
        Promise.resolve(
          Response.json(
            { error: "forbidden", reason: "no", retryable: "yes", hint: 7 },
            { status: 403 },
          ),
        ),
    });
    expect(await odd.kv.get("k").catch((e: unknown) => e)).toMatchObject({
      retryable: null,
      hint: null,
    });
  });

  it("stops retrying when the server says retryable false, and only then", async () => {
    for (const [retryable, expected] of [
      [false, 1],
      [true, 3],
      [undefined, 3],
    ] as const) {
      let calls = 0;
      const db = client({
        retries: 2,
        fetch: () => {
          calls += 1;
          return Promise.resolve(
            Response.json(
              {
                error: "misconfigured",
                reason: "r",
                ...(retryable === undefined ? {} : { retryable }),
              },
              { status: 503, headers: { "retry-after": "0" } },
            ),
          );
        },
      });
      const error = await db.kv.get("k").catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 503, code: "misconfigured" });
      expect(calls, String(retryable)).toBe(expected);
    }
    // A 4xx is never retried, whatever it says.
    let calls = 0;
    const db = client({
      retries: 2,
      fetch: () => {
        calls += 1;
        return Promise.resolve(
          Response.json(
            { error: "invalid_request", reason: "r", retryable: true },
            { status: 400 },
          ),
        );
      },
    });
    await db.kv.get("k").catch((e: unknown) => e);
    expect(calls).toBe(1);
  });

  it("keeps retryable and hint on an error after an unknown outcome", async () => {
    let calls = 0;
    const db = client({
      retries: 1,
      fetch: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new TypeError("connection reset"))
          : Promise.resolve(
              Response.json(
                {
                  error: "rate_limited",
                  reason: "slow",
                  retryable: true,
                  hint: "Slow down.",
                },
                { status: 429, headers: { "retry-after": "3600" } },
              ),
            );
      },
    });
    const error = await db.kv.put("k", "v").catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "rate_limited",
      earlierOutcomeUnknown: true,
      retryable: true,
      hint: "Slow down.",
    });
  });

  it("takes an error's code and reason only from text, in an object", async () => {
    // Review: another service's JSON error became a code that was an
    // object or a number, which no comparison matches.
    for (const body of [
      '{"error":{"code":1102,"message":"worker exceeded"},"reason":7,"requestId":[1]}',
      '{"error":1015}',
      '"bad gateway"',
      "[1,2]",
      "null",
    ]) {
      const db = client({
        retries: 0,
        fetch: () =>
          Promise.resolve(
            new Response(body, {
              status: 502,
              statusText: "Bad Gateway",
              headers: { "content-type": "application/json" },
            }),
          ),
      });
      // semguard: -typescript/no-await-in-loop -- one body after another
      const error = asStrataError(
        await db.kv.get("k").catch((e: unknown) => e),
      );
      expect(error.code, body).toBe("http_error");
      expect(error.message, body).not.toContain("[object Object]");
      expect(
        typeof error.requestId === "string" || error.requestId === null,
      ).toBe(true);
      expect(Object.keys(error.details), body).not.toContain("0");
    }
  });

  it("reports a value that is not JSON as a StrataError from getJson", async () => {
    const db = client();
    const key = unique("notjson");
    await db.kv.put(key, "plain <secret> text");
    const error = asStrataError(
      await db.kv.getJson(key).catch((e: unknown) => e),
    );
    expect(error.code).toBe("bad_response");
    expect(error.message).not.toContain("secret");
  });

  it("reports a gateway's HTML error page as outcome unknown", async () => {
    const db = client({
      retries: 0,
      fetch: () =>
        Promise.resolve(
          new Response("<html>bad gateway</html>", {
            status: 502,
            headers: { "content-type": "text/html" },
          }),
        ),
    });
    const error = await db.kv.put("k", "v").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StrataError);
    expect(error).toMatchObject({ status: 502, code: "http_error" });
    expect(asStrataError(error).outcomeUnknown).toBe(true);
  });

  it("reports a success that is not JSON as a StrataError, not a SyntaxError", async () => {
    const db = client({
      fetch: () =>
        Promise.resolve(
          new Response("<html>captive portal</html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        ),
    });
    const error = await db.kv.put("k", "v").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StrataError);
    expect(error).toMatchObject({ status: 200, code: "bad_response" });
    expect(asStrataError(error).outcomeUnknown).toBe(true);
  });

  it("keeps the outcome unknown when a retry of a lost write is refused", async () => {
    // Before, a write whose first attempt got no answer and whose retry
    // got a 429 or a read_only 503 ended with outcomeUnknown false, so a
    // caller would send it again under a new key and apply it twice
    // (found by the security audit).
    for (const [status, code] of [
      [429, "rate_limited"],
      [503, "read_only"],
    ] as const) {
      let calls = 0;
      const db = client({
        retries: 1,
        fetch: () => {
          calls += 1;
          return calls === 1
            ? Promise.reject(new TypeError("connection reset"))
            : Promise.resolve(
                Response.json(
                  { error: code, reason: "refused" },
                  { status, headers: { "retry-after": "3600" } },
                ),
              );
        },
      });
      const error = await db.kv.put("k", "v").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StrataError);
      expect(error).toMatchObject({
        status,
        code,
        earlierOutcomeUnknown: true,
      });
      expect(asStrataError(error).outcomeUnknown, code).toBe(true);
      expect(calls).toBe(2);
    }
  });

  it("refuses a fetch with a binding but no url", () => {
    // Before, it sent the token over the network to stratadb.internal, a
    // host the application never named (found by the security audit).
    expect(
      () =>
        new Strata({
          binding: { fetch: worker },
          fetch: worker,
          token: env.API_TOKEN,
        }),
    ).toThrow(/url/);
  });

  it("refuses a request it cannot build, without sending or retrying it", async () => {
    // Before, the Headers TypeError was retried and reported as a network
    // error of unknown outcome (found in review).
    let calls = 0;
    const db = client({
      fetch: () => {
        calls += 1;
        return Promise.resolve(Response.json({}));
      },
    });
    for (const idempotencyKey of ["bad\nkey", "nul\u0000key"]) {
      const error = await db.kv
        .put("k", "v", { idempotencyKey })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StrataError);
      expect(error).toMatchObject({ status: 0, code: "invalid_request" });
      expect(asStrataError(error).outcomeUnknown).toBe(false);
    }
    expect(calls).toBe(0);
  });

  it("leaves no abort listener behind on a long-lived signal", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    const add = vi.spyOn(signal, "addEventListener");
    const remove = vi.spyOn(signal, "removeEventListener");
    const listening = (): number =>
      add.mock.calls.length - remove.mock.calls.length;
    const db = client({
      fetch: () => Promise.resolve(new Response("x", { status: 200 })),
    });
    for (let call = 0; call < 50; call++) {
      await db.kv.get("k", { signal });
    }
    expect(listening()).toBe(0);
    // Where AbortSignal.any is missing, the listener is removed after
    // each attempt instead.
    add.mockClear();
    remove.mockClear();
    const any = Object.getOwnPropertyDescriptor(AbortSignal, "any");
    Object.defineProperty(AbortSignal, "any", {
      value: undefined,
      configurable: true,
    });
    try {
      for (let call = 0; call < 50; call++) {
        await db.kv.get("k", { signal });
      }
    } finally {
      if (any !== undefined) {
        Object.defineProperty(AbortSignal, "any", any);
      }
    }
    expect(add).toHaveBeenCalledTimes(50);
    expect(listening()).toBe(0);
  });

  it("keeps at most four batch reads in flight", async () => {
    let inFlight = 0;
    let most = 0;
    // The first four reads are held until the fourth arrives, so all
    // four are in flight at once; a fifth sent while they are held would
    // make `most` 5. (With fewer than four allowed it would never arrive,
    // and the test would time out.)
    let release = (): void => undefined;
    const fourInFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const db = client({
      fetch: async (request) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        if (new URL(request.url).pathname === "/batch/get") {
          started += 1;
          if (started === 4) {
            release();
          }
          if (started <= 4) {
            await fourInFlight;
          }
        }
        const response = await worker(request);
        inFlight -= 1;
        return response;
      },
    });
    const tag = `{${unique("client-concurrency")}}`;
    const keys = Array.from({ length: 1_000 }, (_, i) => `${tag}:${i}`);
    await db.kv.put(present(keys[999], "key 999"), "last");
    const batch = await db.kv.getMany(keys);
    expect(batch.items).toHaveLength(1_000);
    expect(batch.items[999]).toMatchObject({ value: "last" });
    expect(batch.items[0]).toMatchObject({ key: keys[0] });
    expect(most).toBe(4);
  });

  it("keeps each slot's keys in one batch request", async () => {
    // Splitting at every 100th key read one slot's keys at two snapshots
    // (found in review).
    const sent: string[][] = [];
    const db = client({
      fetch: async (request) => {
        if (new URL(request.url).pathname === "/batch/get") {
          sent.push((await request.clone().json<{ keys: string[] }>()).keys);
        }
        return worker(request);
      },
    });
    const tags: string[] = [];
    while (tags.length < 3) {
      const tag = `{${unique("client-slot")}}`;
      if (!tags.some((other) => slotOf(other) === slotOf(tag))) {
        tags.push(tag);
      }
    }
    // 60 keys of each tag, interleaved: the first 100 keys hold some of
    // every tag.
    const keys = Array.from(
      { length: 180 },
      (_, i) => `${tags[i % 3]}:${Math.floor(i / 3)}`,
    );
    await db.kv.put(present(keys[100], "key 100"), "there");
    const batch = await db.kv.getMany(keys);
    expect(batch.items.map((item) => item.key)).toEqual(keys);
    expect(batch.items[100]).toMatchObject({ value: "there" });
    expect(sent.length).toBe(3);
    for (const tag of tags) {
      const slot = slotOf(`${tag}:0`);
      expect(
        sent.filter((chunk) => chunk.some((key) => slotOf(key) === slot)),
      ).toHaveLength(1);
    }
    expect(new Set(Object.keys(batch.snapshots))).toEqual(
      new Set(tags.map((tag) => String(slotOf(`${tag}:0`)))),
    );
  });

  it("splits a batch read whose body would pass the server's limit", async () => {
    // 100 keys of control characters, six bytes each as JSON, made a body
    // the server refuses (413) with only the key count checked (found in
    // review).
    const sent: number[] = [];
    const db = client({
      fetch: async (request) => {
        if (new URL(request.url).pathname === "/batch/get") {
          sent.push((await request.clone().arrayBuffer()).byteLength);
        }
        return worker(request);
      },
    });
    const tag = `{${unique("client-bytes")}}`;
    const keys = Array.from({ length: 100 }, (_, i) =>
      `${tag}:${i}:`.padEnd(400, "\u0001"),
    );
    await db.kv.put(present(keys[99], "key 99"), "last");
    const batch = await db.kv.getMany(keys);
    expect(batch.items).toHaveLength(100);
    expect(batch.items[99]).toMatchObject({ value: "last" });
    expect(sent.length).toBeGreaterThan(1);
    for (const bytes of sent) {
      expect(bytes).toBeLessThanOrEqual(LIMITS.batchBodyBytes);
    }
  });

  it("stops a batch read's other requests after one fails", async () => {
    let calls = 0;
    let aborted = 0;
    const db = client({
      fetch: async (request) => {
        calls += 1;
        if (calls === 1) {
          return Response.json(
            { error: "forbidden", reason: "no", requestId: "r" },
            { status: 403 },
          );
        }
        // Answered only when aborted: the failure must abort the others.
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => {
            aborted += 1;
            reject(request.signal.reason);
          });
        });
      },
    });
    const keys = Array.from(
      { length: 1_000 },
      (_, i) => `{${unique("client-stop")}}:${i}`,
    );
    const failed = await db.kv.getMany(keys).catch((error: unknown) => error);
    expect(failed).toMatchObject({ status: 403, code: "forbidden" });
    expect(calls).toBe(4);
    expect(aborted).toBe(3);
  });

  it("tells a token what it may do with whoami", async () => {
    expect(await client().whoami()).toMatchObject({
      client: "default",
      auth: "api-token",
      scope: { keys: null, ledger: "system", accounts: null, readOnly: false },
      readOnly: false,
    });
    const name = unique("client-agent").toLowerCase().slice(0, 32);
    const created = await callJson("POST", "/admin/clients", {
      name,
      scope: { keys: ["agent/"], ledger: "read", readOnly: true },
    });
    expect(created.status).toBe(201);
    const { token } = await created.json<{ token: string }>();
    const agent = client({ token });
    const who = await agent.whoami();
    expect(who).toMatchObject({
      client: name,
      auth: "client-token",
      scope: { keys: ["agent/"], ledger: "read", readOnly: true },
    });
    expect(who.limits["maxKeyBytes"]).toBeGreaterThan(0);
    const write = await agent.kv
      .put(`agent/${unique("k")}`, "v")
      .catch((e: unknown) => e);
    expect(write).toMatchObject({
      status: 403,
      code: "forbidden",
      retryable: false,
    });
    expect(asStrataError(write).hint).toContain("/whoami");
    expect(await agent.kv.get(`agent/${unique("absent")}`)).toBeNull();
  });

  it("reads its own activity, and is told when it is suspended", async () => {
    const name = unique("client-act").toLowerCase().slice(0, 32);
    const created = await callJson("POST", "/admin/clients", { name });
    expect(created.status).toBe(201);
    const { token } = await created.json<{ token: string }>();
    const agent = client({ token });
    expect((await agent.whoami()).suspended).toBeNull();
    const key = `{${unique("act")}}:k`;
    await agent.kv.put(key, "v");
    await vi.waitFor(async () => {
      const page = await agent.activity({ limit: 10 });
      expect(page.recorded).toBe(true);
      expect(page.entries).toHaveLength(1);
      expect(page.entries[0]).toMatchObject({
        route: "/kv",
        method: "PUT",
        status: 201,
        outcome: "done",
      });
    });
    const suspended = await callJson(
      "POST",
      `/admin/clients/${name}/suspend`,
      {},
    );
    expect(suspended.status).toBe(200);
    await suspended.body?.cancel();
    const write = await agent.kv.put(key, "w").catch((e: unknown) => e);
    expect(write).toMatchObject({
      status: 403,
      code: "client_suspended",
      retryable: false,
    });
    expect((await agent.whoami()).suspended).not.toBeNull();
  });

  it("names a default transfer id under the debited account", async () => {
    const created = await callJson("POST", "/admin/clients", {
      name: unique("client-tenant").toLowerCase().slice(0, 32),
      scope: { ledger: "write", accounts: ["tenant:"] },
    });
    expect(created.status).toBe(201);
    const { token } = await created.json<{ token: string }>();
    const operator = client();
    const tenant = client({ token });
    const bank = unique("client-bank");
    const from = unique("tenant:from");
    const to = unique("other:to");
    await operator.ledger.openAccount(bank, "system");
    await tenant.ledger.openAccount(from);
    await operator.ledger.openAccount(to);
    await operator.ledger.transfer({ from: bank, to: from, amount: 10 });
    const sent = await tenant.ledger.transfer({ from, to, amount: 3 });
    expect(sent.transferId.startsWith(`${from}.`)).toBe(true);
    // An account id too long for `<from>.<uuid>` keeps as much of itself
    // as fits, which still starts with the prefix; a bare UUID, which it
    // fell back to, was refused 403 (found in review).
    const long = `tenant:${unique("long")}`.padEnd(128, "x");
    await tenant.ledger.openAccount(long);
    await operator.ledger.transfer({ from: bank, to: long, amount: 5 });
    const fromLong = await tenant.ledger.transfer({
      from: long,
      to,
      amount: 2,
    });
    expect(fromLong.transferId).toHaveLength(128);
    expect(fromLong.transferId.startsWith(`${long.slice(0, 91)}.`)).toBe(true);
  });

  it("passes a signal through transactions and the ledger", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stopped"));
    let calls = 0;
    const db = client({
      fetch: (request) => {
        calls += 1;
        return worker(request);
      },
    });
    const signal = controller.signal;
    for (const attempt of [
      () => db.transactions.read(["k"], { signal }),
      () => db.transactions.update(["k"], () => [], { signal }),
      () => db.ledger.openAccount("a", "user", { signal }),
      () => db.ledger.account("a", { signal }),
      () => db.ledger.entries("a", { signal }),
      () => db.ledger.transfer({ from: "a", to: "b", amount: 1 }, { signal }),
    ]) {
      await expect(attempt()).rejects.toThrow("stopped");
    }
    expect(calls).toBe(0);
  });

  it("names every written key's version, in one slot too", async () => {
    const db = client();
    const tag = `{${unique("client-ver")}}`;
    const result = await db.transactions.commit({
      writes: [
        { key: `${tag}:a`, value: "1" },
        { key: `${tag}:b`, value: "2" },
      ],
    });
    expect(result.versions[`${tag}:a`]).toBe(result.snapshot);
    expect((await db.kv.get(`${tag}:a`))?.version).toBe(
      result.versions[`${tag}:a`],
    );
  });
});

describe("client: transactions", () => {
  it("commits across slots and retries an update after a conflict", async () => {
    const db = client();
    const a = `{${unique("ta")}}:n`;
    const b = `{${unique("tb")}}:n`;
    const committed = await db.transactions.commit({
      writes: [
        { key: a, value: "1" },
        { key: b, value: "1" },
      ],
    });
    expect(Object.keys(committed.versions).sort(compareKeys)).toEqual(
      [a, b].sort(compareKeys),
    );

    // A counter under one tag, with a competing write the first time round.
    const counter = `{${unique("tc")}}:count`;
    await db.kv.put(counter, "0");
    let runs = 0;
    const result = await db.transactions.update([counter], async (items) => {
      runs += 1;
      const current = Number(items.get(counter)?.value ?? 0);
      if (runs === 1) {
        await db.kv.put(counter, "10");
      }
      return [{ key: counter, value: String(current + 1) }];
    });
    expect(runs).toBe(2);
    expect(result.snapshot).toBeGreaterThan(0);
    expect((await db.kv.get(counter))?.value).toBe("11");
  });
});

describe("client: leases and queues", () => {
  it("acquires, renews and releases a lease, and fences writes with it", async () => {
    const db = client();
    const tag = unique("{lease-client}");
    const lease = `${tag}:lock`;
    const key = `${tag}:data`;

    const grant = await db.leases.acquire(lease, "agent-1", 10_000);
    expect(grant).toMatchObject({ name: lease, holder: "agent-1" });
    expect(grant.token).toBeGreaterThan(0);
    expect(await db.leases.get(lease)).toMatchObject({
      held: true,
      holder: "agent-1",
      token: grant.token,
    });
    const busy = await db.leases
      .acquire(lease, "agent-2", 10_000)
      .catch(asStrataError);
    expect(busy).toMatchObject({ status: 409, code: "lease_held" });

    const fence = { lease, token: grant.token };
    await db.kv.put(key, "one", { fence });
    await db.transactions.commit(
      { writes: [{ key, value: "two" }] },
      { fence },
    );
    expect((await db.kv.get(key))?.value).toBe("two");

    const renewed = await db.leases.renew(lease, grant.token, 20_000);
    expect(renewed.token).toBe(grant.token);
    await db.leases.release(lease, grant.token);

    // The lease passed on: the old token's writes are refused.
    const next = await db.leases.acquire(lease, "agent-2", 10_000);
    expect(next.token).toBeGreaterThan(grant.token);
    const late = await db.kv.put(key, "late", { fence }).catch(asStrataError);
    expect(late).toMatchObject({ status: 409, code: "lease_lost" });
    const lateDelete = await db.kv.delete(key, { fence }).catch(asStrataError);
    expect(lateDelete).toMatchObject({ code: "lease_lost" });
    expect((await db.kv.get(key))?.value).toBe("two");
    const lateRenew = await db.leases
      .renew(lease, grant.token, 10_000)
      .catch(asStrataError);
    expect(lateRenew).toMatchObject({ code: "lease_lost" });
  });

  it("replays an acquire sent again with the same idempotency key", async () => {
    const db = client();
    const lease = unique("{lease-replay}:lock");
    const first = await db.leases.acquire(lease, "a", 10_000, {
      idempotencyKey: "acquire-1",
    });
    const again = await db.leases.acquire(lease, "a", 10_000, {
      idempotencyKey: "acquire-1",
    });
    expect(again).toMatchObject({ token: first.token, replayed: true });
  });

  it("refuses a fence in another slot than the write", async () => {
    const db = client();
    const lease = unique("{fence-a}:lock");
    const grant = await db.leases.acquire(lease, "a", 10_000);
    const refused = await db.kv
      .put(unique("{fence-b}:data"), "x", {
        fence: { lease, token: grant.token },
      })
      .catch(asStrataError);
    expect(refused).toMatchObject({ code: "keys_not_colocated" });
    const badToken = await db.kv
      .put(unique("{fence-c}:data"), "x", { fence: { lease, token: 0 } })
      .catch(asStrataError);
    expect(badToken).toMatchObject({ status: 400, code: "invalid_request" });
  });

  it("enqueues, claims, acks, releases and dead-letters items", async () => {
    const db = client();
    const queue = unique("{queue-client}:jobs");
    const first = await db.queues.enqueue(queue, { job: 1 });
    const second = await db.queues.enqueue(
      queue,
      { job: 2 },
      { maxAttempts: 1 },
    );
    expect(second.id).toBeGreaterThan(first.id);
    expect(await db.queues.stats(queue)).toMatchObject({ ready: 2, total: 2 });

    const claimed = await db.queues.claim<{ job: number }>(queue, { max: 2 });
    expect(claimed.map((item) => item.value.job)).toEqual([1, 2]);
    expect(await db.queues.claim(queue)).toEqual([]);
    const [one, two] = claimed;
    const extended = await db.queues.extend(queue, present(one, "one"), 60_000);
    expect(extended.claimExpiresAt).toBeGreaterThan(runtimeNow());
    await db.queues.ack(queue, present(one, "one"));
    const late = await db.queues
      .ack(queue, present(one, "one"))
      .catch(asStrataError);
    expect(late).toMatchObject({ status: 409, code: "claim_lost" });

    // One attempt allowed: released, it is dead.
    expect(await db.queues.release(queue, present(two, "two"))).toMatchObject({
      dead: true,
    });
    const dead = await db.queues.dead<{ job: number }>(queue);
    expect(dead.items.map((item) => item.value.job)).toEqual([2]);
    await db.queues.requeue(queue, second.id);
    const again = await db.queues.claim(queue);
    expect(again.map((item) => item.id)).toEqual([second.id]);
    await db.queues.release(queue, present(again[0], "again"));
    await db.queues.deleteDead(queue, second.id);
    expect(await db.queues.stats(queue)).toMatchObject({ total: 0 });
  });

  it("enqueues once per idempotency key", async () => {
    const db = client();
    const queue = unique("{queue-once}:jobs");
    const first = await db.queues.enqueue(queue, "x", {
      idempotencyKey: "enqueue-1",
    });
    const again = await db.queues.enqueue(queue, "x", {
      idempotencyKey: "enqueue-1",
    });
    expect(again).toEqual({ id: first.id, replayed: true });
    expect((await db.queues.stats(queue)).total).toBe(1);
  });
});

describe("client: ledger", () => {
  it("opens accounts, moves money once and pages history", async () => {
    const db = client();
    const bank = uniqueOnShard("client-bank", "shard-0");
    const alice = uniqueOnShard("client-alice", "shard-1");
    await db.ledger.openAccount(bank, "system");
    await db.ledger.openAccount(alice);
    expect(await db.ledger.account(unique("nobody"))).toBeNull();

    const id = unique("order");
    const first = await db.ledger.transfer({
      from: bank,
      to: alice,
      amount: 500,
      id,
    });
    const again = await db.ledger.transfer({
      from: bank,
      to: alice,
      amount: 500,
      id,
    });
    expect(first).toMatchObject({ transferId: id, replayed: false });
    expect(again.replayed).toBe(true);
    expect((await db.ledger.account(alice))?.balance).toBe(500);

    const history = await db.ledger.entries(alice);
    expect(history.entries).toEqual([
      expect.objectContaining({ transferId: id, amount: 500 }),
    ]);

    const broke = await db.ledger
      .transfer({ from: alice, to: bank, amount: 10_000 })
      .catch((error: unknown) => error);
    expect(broke).toMatchObject({ status: 422, code: "insufficient_funds" });
  });
});

describe("client: guard rails", () => {
  // Budgets count in hour windows: each test stays inside one.
  beforeEach(startEarlyInBudgetWindow, START_EARLY_TIMEOUT_MS);

  async function policyClient(
    policy: unknown,
    scope?: unknown,
    options: Partial<ConstructorParameters<typeof Strata>[0]> = {},
  ): Promise<Strata> {
    const name = unique("client-guard").toLowerCase().slice(0, 32);
    const response = await callJson("POST", "/admin/clients", {
      name,
      scope,
      policy,
    });
    expect(response.status).toBe(201);
    const { token } = await response.json<{ token: string }>();
    return client({ token, ...options });
  }

  it("follows a transfer held for approval", async () => {
    const db = await policyClient(
      { approval: { transferOverMinor: 10 } },
      { ledger: "system" },
    );
    const bank = uniqueOnShard("client-bank", "shard-0");
    const alice = uniqueOnShard("client-alice", "shard-1");
    await client().ledger.openAccount(bank, "system");
    await client().ledger.openAccount(alice);
    const id = unique("client-held");
    expect(
      await db.ledger.transfer(
        { from: bank, to: alice, amount: 50, id },
        { dryRun: true },
      ),
    ).toMatchObject({ dryRun: true, status: "pending_approval" });
    expect(await db.ledger.transferStatus(id)).toBeNull();
    const held = await db.ledger.transfer({
      from: bank,
      to: alice,
      amount: 50,
      id,
    });
    expect(held).toMatchObject({
      transferId: id,
      status: "pending_approval",
      replayed: false,
    });
    expect(held.approvalId).toMatch(/^apr_/);
    expect(await db.ledger.transferStatus(id)).toMatchObject({
      status: "pending_approval",
      approvalId: held.approvalId,
    });
    expect(await db.ledger.transferStatus(unique("client-none"))).toBeNull();

    const decided = await exports.default.fetch(
      new Request(
        `https://stratadb.test/admin/approvals/${held.approvalId ?? ""}/reject`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
        },
      ),
    );
    expect(decided.status).toBe(200);
    await decided.body?.cancel();
    const refused = await db.ledger
      .transfer({ from: bank, to: alice, amount: 50, id })
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ status: 409, code: "approval_refused" });

    const small = await db.ledger.transfer({
      from: bank,
      to: alice,
      amount: 5,
    });
    expect(small.status).toBe("committed");
  });

  it("mints, lists and revokes a token for a sub-agent, and stops at its budget", async () => {
    // Budgets are counted in UTC-hour windows, and a refusal's Retry-After
    // is the rest of the hour: a client that waits out 429s would, in the
    // last 30 seconds of an hour, sleep into the next window and succeed.
    // So this client does not retry.
    const db = await policyClient(
      { delegation: true, budget: { writesPerHour: 3 } },
      undefined,
      { retries: 0 },
    );
    const minted = await db.mintToken({
      label: "helper",
      ttlSeconds: 300,
      scope: { ledger: "read" },
    });
    expect(minted.token).toMatch(/^sdbt_/);
    const sub = client({ token: minted.token });
    expect(await sub.whoami()).toMatchObject({
      auth: "delegated-token",
      expiresAt: minted.expiresAt,
    });
    expect((await db.listTokens()).map((one) => one.id)).toEqual([minted.id]);
    await db.revokeToken(minted.id);
    expect(await db.listTokens()).toEqual([]);

    // The mint was one write, the revoke another: one left.
    await db.kv.put(unique("client-budget"), "v");
    const over = await db.kv
      .put(unique("client-budget"), "v")
      .catch((error: unknown) => error);
    expect(over).toMatchObject({ status: 429, code: "budget_exceeded" });
    expect(asStrataError(over).retryAfter).toBeGreaterThan(0);
  });
});

describe("client: dry runs, attribution and undo", () => {
  it("dry-runs writes, writing nothing", async () => {
    const db = client();
    const key = `{${unique("cdry")}}:k`;
    const rehearsed = await db.kv.put(key, "v", { dryRun: true });
    expect(rehearsed).toMatchObject({
      key,
      created: true,
      dryRun: true,
      replayed: false,
    });
    expect(await db.kv.get(key)).toBeNull();
    const written = await db.kv.put(key, "v", { idempotencyKey: "ck-1" });
    expect(written.dryRun).toBe(false);
    expect(
      await db.kv.put(key, "v", { idempotencyKey: "ck-1", dryRun: true }),
    ).toMatchObject({ replayed: true, dryRun: true });
    expect(await db.kv.delete(key, { dryRun: true })).toEqual({
      dryRun: true,
      key,
      outcome: "deleted",
    });
    expect(await db.kv.delete(key)).toBeUndefined();
    const commit = await db.transactions.commit(
      { writes: [{ key, value: "c" }] },
      { dryRun: true },
    );
    expect(commit.dryRun).toBe(true);
    expect(await db.kv.get(key)).toBeNull();

    const bank = uniqueOnShard("cdry-bank", "shard-0");
    const alice = uniqueOnShard("cdry-alice", "shard-1");
    expect(
      await db.ledger.openAccount(bank, "system", { dryRun: true }),
    ).toMatchObject({ dryRun: true, outcome: "created" });
    expect(await db.ledger.account(bank)).toBeNull();
    await db.ledger.openAccount(bank, "system");
    const opened = await db.ledger.openAccount(alice);
    expect(opened.createdBy).toBe("default");
    const transfer = await db.ledger.transfer(
      { from: bank, to: alice, amount: 5 },
      { dryRun: true },
    );
    expect(transfer).toMatchObject({ dryRun: true, replayed: false });
    expect((await db.ledger.account(alice))?.balance).toBe(0);
  });

  it("reads who wrote, and undoes, keeping the error's details", async () => {
    const db = client();
    const prefix = `{${unique("cund")}}:`;
    await db.kv.put(`${prefix}a`, "0");
    const point = (await db.kv.changes(prefix)).cursor;
    await db.kv.put(`${prefix}a`, "1");
    await db.kv.put(`${prefix}b`, "1");
    const changes = await db.kv.changes(prefix, {
      cursor: point,
      by: "default",
    });
    expect(changes.changes.map((change) => change.by)).toEqual([
      "default",
      "default",
    ]);
    const planned = await db.kv.undo(
      { cursors: [point], prefix, by: "default" },
      { dryRun: true },
    );
    expect(planned).toMatchObject({ dryRun: true, outcome: "undone" });
    const undone = await db.kv.undo({ cursors: [point], prefix });
    expect(undone).toMatchObject({ dryRun: false, outcome: "undone" });
    expect(undone.keys.map((key) => key.action)).toEqual([
      "restored",
      "deleted",
    ]);
    expect((await db.kv.get(`${prefix}a`))?.value).toBe("0");
    expect(await db.kv.get(`${prefix}b`)).toBeNull();

    const many = `{${unique("cmany")}}:`;
    const from = (await db.kv.changes(many)).cursor;
    for (let batch = 0; batch < 2; batch++) {
      await db.transactions.commit({
        writes: Array.from({ length: 9 }, (_, index) => ({
          key: `${many}${batch}-${index}`,
          value: "v",
        })),
      });
    }
    const refused = asStrataError(
      await db.kv.undo({ cursors: [from], prefix: many }).then(
        () => null,
        (error: unknown) => error,
      ),
    );
    expect(refused.code).toBe("invalid_request");
    expect(refused.details["changedKeys"]).toHaveLength(18);
  });
});

describe("client: sagas", () => {
  it("starts, follows, lists and cancels sagas", async () => {
    const db = client();
    const tag = unique("csaga");
    const [a, b] = [`{${tag}}:a`, `{${tag}}x:b`];
    const plan = [
      { kv: { writes: [{ key: a, value: "1" }] } },
      {
        kv: {
          writes: [{ key: b, value: "2" }],
          reads: [{ key: a, version: { step: 0 } }],
        },
      },
    ] as const;
    const rehearsed = await db.sagas.start(plan, { dryRun: true });
    expect(rehearsed).toMatchObject({ dryRun: true, outcome: "would_run" });
    expect(await db.kv.get(a)).toBeNull();

    const saga = await db.sagas.start(plan, { idempotencyKey: `${tag}-k` });
    expect(saga).toMatchObject({ status: "completed", replayed: false });
    expect((await db.kv.get(b))?.value).toBe("2");
    const again = await db.sagas.start(plan, { idempotencyKey: `${tag}-k` });
    expect(again).toMatchObject({ id: saga.id, replayed: true });
    expect(await db.sagas.status(saga.id)).toMatchObject({
      id: saga.id,
      status: "completed",
    });
    expect(await db.sagas.status(`sg_0_${"0".repeat(24)}`)).toBeNull();
    const listed = await db.sagas.list({ status: "completed" });
    expect(listed.map((one) => one.id)).toContain(saga.id);
    expect(await db.sagas.cancel(saga.id)).toMatchObject({
      cancelled: false,
      status: "completed",
    });
  });
});

describe("client: retries", () => {
  it("retries a 503 with the same idempotency key", async () => {
    const seen: (string | null)[] = [];
    let failures = 1;
    const db = client({
      fetch: async (request) => {
        seen.push(request.headers.get("idempotency-key"));
        if (failures > 0) {
          failures -= 1;
          // The write goes through, but the answer is lost.
          await worker(request.clone()).then((r) => r.body?.cancel());
          return Response.json(
            { error: "unavailable", reason: "try again", requestId: "r" },
            { status: 503, headers: { "retry-after": "0" } },
          );
        }
        return worker(request);
      },
    });
    const key = unique("client-retry");
    const result = await db.kv.put(key, "once");
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
    expect(result.replayed).toBe(true);
  });

  it("retries network errors, then gives up with the last error", async () => {
    let calls = 0;
    const db = client({
      retries: 2,
      fetch: () => {
        calls += 1;
        return Promise.reject(new TypeError("network down"));
      },
    });
    await expect(db.kv.get("anything")).rejects.toThrow(
      "the request failed (TypeError)",
    );
    expect(calls).toBe(3);
  });

  it("gives up a stalled attempt and sends it again", async () => {
    let calls = 0;
    const db = client({
      timeoutMs: 50,
      fetch: (request) => {
        calls += 1;
        if (calls === 1) {
          // Never answers: only the attempt's time limit ends it.
          return new Promise((_, reject) =>
            request.signal.addEventListener("abort", () =>
              reject(request.signal.reason),
            ),
          );
        }
        return worker(request);
      },
    });
    const key = unique("client-stall");
    // The Worker and the key's shard run first: a cold start takes longer
    // than an attempt has here, and would be a second stalled one.
    await client().kv.get(key);
    const put = await db.kv.put(key, "v");
    // The stalled attempt and the one that answered. Not exactly two: on
    // a busy machine a real attempt can outlast the limit too, and is
    // sent again under the same idempotency key, which writes once.
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(await client().kv.get(key)).toMatchObject({
      value: "v",
      version: put.version,
    });
  });

  it("does not wait out a long Retry-After, or retry a spent Worker", async () => {
    let calls = 0;
    const busy = client({
      fetch: () => {
        calls += 1;
        return Promise.resolve(
          Response.json(
            { error: "unavailable", reason: "read-only", requestId: "r" },
            { status: 503, headers: { "retry-after": "120" } },
          ),
        );
      },
    });
    const error = await busy.kv.get("k").catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 503, retryAfter: 120 });
    expect(calls).toBe(1);

    calls = 0;
    const spent = client({
      fetch: () => {
        calls += 1;
        return Promise.reject(new Error("Too many subrequests."));
      },
    });
    await expect(spent.kv.get("k")).rejects.toThrow("too many subrequests");
    expect(calls).toBe(1);
  });

  it("does not retry a definite error, and reports it typed", async () => {
    let calls = 0;
    const db = client({
      token: "wrong",
      fetch: (request) => {
        calls += 1;
        return worker(request);
      },
    });
    const error = await db.kv.get("k").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StrataError);
    expect(error).toMatchObject({ status: 401, code: "unauthorized" });
    expect(asStrataError(error).requestId).toBeTruthy();
    expect(calls).toBe(1);
  });

  it("reports a body that breaks off as a StrataError, and retries it under the same key", async () => {
    // Before, a body that broke off after the status reached the caller as
    // a raw TypeError: no outcomeUnknown to test, and a caller retrying a
    // transfer without its own id would have moved money twice (found in
    // review).
    const broken = (status: number) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"key":'));
            controller.error(new TypeError("connection reset"));
          },
        }),
        { status, headers: { "content-type": "application/json" } },
      );
    for (const status of [201, 503, 404]) {
      const db = client({
        retries: 0,
        fetch: () => Promise.resolve(broken(status)),
      });
      for (const call of [
        () => db.kv.put("k", "v"),
        () => db.kv.get("k"),
        () => db.kv.getBytes("k"),
        () => db.ledger.transfer({ from: "a", to: "b", amount: 1 }),
      ]) {
        const error = await call().catch((e: unknown) => e);
        expect(error, String(status)).toBeInstanceOf(StrataError);
        expect(error).toMatchObject({ status, code: "network" });
        expect(asStrataError(error).outcomeUnknown).toBe(true);
      }
    }

    const ids: (string | null)[] = [];
    let breakNext = false;
    const db = client({
      fetch: async (request) => {
        ids.push(request.headers.get("idempotency-key"));
        const answer = await worker(request);
        if (breakNext) {
          breakNext = false;
          await answer.body?.cancel();
          return broken(answer.status);
        }
        return answer;
      },
    });
    const from = unique("client-body:a");
    const to = unique("client-body:b");
    await db.ledger.openAccount(from, "system");
    await db.ledger.openAccount(to);
    ids.length = 0;
    breakNext = true;
    const moved = await db.ledger.transfer({ from, to, amount: 5 });
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(moved.replayed).toBe(true);
    expect((await db.ledger.account(to))?.balance).toBe(5);
  });

  it("gives up a body that stalls once the attempt's time is up", async () => {
    // The time limit stopped at the headers: a body that never ended hung
    // the call for good, and was never retried (found in review).
    const stalled = (status: number) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"err'));
          },
        }),
        { status, headers: { "content-type": "application/json" } },
      );
    for (const status of [503, 200]) {
      let calls = 0;
      const db = client({
        timeoutMs: 30,
        retries: 1,
        fetch: () => {
          calls += 1;
          return Promise.resolve(stalled(status));
        },
      });
      for (const call of [() => db.kv.put("k", "v"), () => db.kv.get("k")]) {
        calls = 0;
        const error = await call().catch((e: unknown) => e);
        expect(error, String(status)).toBeInstanceOf(StrataError);
        expect(error).toMatchObject({ status, code: "timeout" });
        expect(asStrataError(error).outcomeUnknown).toBe(true);
        expect(calls).toBe(2);
      }
    }
  });

  it("refuses a key, prefix or value with a lone surrogate before sending anything", async () => {
    let calls = 0;
    const db = client({
      fetch: (request) => {
        calls += 1;
        return worker(request);
      },
    });
    for (const call of [
      () => db.kv.get("a\ud800"),
      () => db.kv.put("\udc00", "v"),
      () => db.kv.delete("a\ud800b"),
      () => db.kv.getMany(["ok", "a\ud800"]),
      () => db.ledger.account("a\ud800"),
      () => db.kv.put("k", "x\ud800y"),
      () => db.kv.list("{t}:\ud800"),
      () => db.kv.list("{t}:", { after: "{t}:\udc00" }),
      () => db.transactions.read(["{t}:\ud800"]),
      () =>
        db.transactions.commit({ writes: [{ key: "{t}:\ud800", value: "v" }] }),
      () =>
        db.transactions.commit({
          writes: [{ key: "{t}:a", value: "x\ud800" }],
        }),
      () =>
        db.transactions.commit({
          reads: [{ key: "{t}:\ud800", version: null }],
          writes: [{ key: "{t}:a", delete: true }],
        }),
    ]) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StrataError);
      expect(error).toMatchObject({ status: 0, code: "invalid_request" });
      expect(asStrataError(error).outcomeUnknown).toBe(false);
    }
    expect(calls).toBe(0);
    // A whole pair is fine.
    const key = unique("client-pair:\ud83d\ude00");
    await db.kv.put(key, "v");
    expect((await db.kv.get(key))?.value).toBe("v");
  });

  it("refuses a key no batch request could carry, instead of sending an empty one", async () => {
    let calls = 0;
    const db = client({
      fetch: (request) => {
        calls += 1;
        return worker(request);
      },
    });
    const huge = "k".repeat(LIMITS.batchBodyBytes);
    const error = await db.kv.getMany(["a", huge]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StrataError);
    expect(error).toMatchObject({ status: 0, code: "invalid_request" });
    expect(calls).toBe(0);
  });

  it("checks health and sends the caller name", async () => {
    const callers: (string | null)[] = [];
    const authorized: boolean[] = [];
    const db = client({
      caller: "client-test",
      fetch: (request) => {
        authorized.push(request.headers.has("authorization"));
        callers.push(request.headers.get("x-stratadb-caller"));
        return worker(request);
      },
    });
    expect(await db.health()).toBe(true);
    await db.kv.get(unique("k"));
    expect(callers).toEqual(["client-test", "client-test"]);
    // /health needs no token, so it is not given one.
    expect(authorized).toEqual([false, true]);
    expect(() => new Strata({ token: "t" })).toThrow(TypeError);
  });
});

describe("client: trace context", () => {
  const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
  const SPAN_ID = "00f067aa0ba902b7";
  const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;

  /** A client whose requests' correlation headers are recorded. */
  function recording(
    traceContext: () => unknown,
    send: (request: Request) => Promise<Response> = worker,
  ): { db: Strata; seen: [string | null, string | null][] } {
    const seen: [string | null, string | null][] = [];
    const db = client({
      traceContext: traceContext as () => undefined,
      fetch: (request) => {
        seen.push([
          request.headers.get("traceparent"),
          request.headers.get("x-request-id"),
        ]);
        return send(request);
      },
    });
    return { db, seen };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends the hook's traceparent and request id, read per call, and stratadb logs the trace id", async () => {
    let step = 0;
    const { db, seen } = recording(() => {
      step += 1;
      return { traceparent: TRACEPARENT, requestId: `agent-step-${step}` };
    });
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await db.kv.put(unique("traced"), "v");
    await db.kv.get(unique("traced"));
    const lines = logged.mock.calls
      .map((args) => JSON.parse(String(args[0])) as Record<string, unknown>)
      .filter((line) => line["message"] === "request");
    logged.mockRestore();
    expect(seen).toEqual([
      [TRACEPARENT, "agent-step-1"],
      [TRACEPARENT, "agent-step-2"],
    ]);
    expect(lines.map((line) => line["traceId"])).toEqual([TRACE_ID, TRACE_ID]);
    expect(lines.map((line) => line["clientRequestId"])).toEqual([
      "agent-step-1",
      "agent-step-2",
    ]);
  });

  it("sends the same values on every retry of a call", async () => {
    let calls = 0;
    let attempts = 0;
    const { db, seen } = recording(
      () => {
        calls += 1;
        return { traceparent: TRACEPARENT };
      },
      (request) => {
        attempts += 1;
        return attempts === 1
          ? Promise.resolve(
              Response.json(
                { error: "overloaded", reason: "busy" },
                { status: 503, headers: { "retry-after": "0" } },
              ),
            )
          : worker(request);
      },
    );
    await db.kv.put(unique("traced"), "v");
    expect(calls).toBe(1);
    expect(seen).toEqual([
      [TRACEPARENT, null],
      [TRACEPARENT, null],
    ]);
  });

  it("drops a malformed value, and a hook that fails, without failing the call", async () => {
    const malformed: unknown[] = [
      { traceparent: TRACEPARENT.toUpperCase() },
      { traceparent: `00-${"0".repeat(32)}-${SPAN_ID}-01` },
      { traceparent: `00-${TRACE_ID}-${"0".repeat(16)}-01` },
      { traceparent: `01-${TRACE_ID}-${SPAN_ID}-01` },
      { traceparent: `${TRACEPARENT}\r\nx-evil: 1` },
      { traceparent: ` ${TRACEPARENT}` },
      { traceparent: 42, requestId: 7 },
      { requestId: "a b" },
      { requestId: "x".repeat(65) },
      { requestId: "" },
      "00-not-an-object",
      null,
      undefined,
    ];
    for (const value of malformed) {
      const { db, seen } = recording(() => value);
      expect(
        await db.kv.get(unique("traced")),
        JSON.stringify(value),
      ).toBeNull();
      expect(seen, JSON.stringify(value)).toEqual([[null, null]]);
    }
    const throwing = recording(() => {
      throw new Error(TRACEPARENT);
    });
    expect(await throwing.db.kv.get(unique("traced"))).toBeNull();
    expect(throwing.seen).toEqual([[null, null]]);
    // A valid one beside a malformed one: the valid one is sent.
    const half = recording(() => ({
      traceparent: TRACEPARENT,
      requestId: "a b",
    }));
    await half.db.kv.get(unique("traced"));
    expect(half.seen).toEqual([[TRACEPARENT, null]]);
  });

  it("refuses a traceContext that is not a function, without quoting it", () => {
    expect(
      () =>
        new Strata({
          url: "https://stratadb.test",
          token: "t",
          traceContext: TRACEPARENT as unknown as () => undefined,
        }),
    ).toThrow(/^stratadb: traceContext must be a function$/);
  });

  it("never puts the trace context in an error", async () => {
    for (const send of [
      // No answer: the fetch's own error quotes the header.
      (request: Request) =>
        Promise.reject(
          new TypeError(`failed: ${request.headers.get("traceparent")}`),
        ),
      // An answer that is an error.
      () =>
        Promise.resolve(
          Response.json(
            { error: "forbidden", reason: "no", retryable: false },
            { status: 403 },
          ),
        ),
    ]) {
      const { db } = recording(
        () => ({ traceparent: TRACEPARENT, requestId: "agent-step-9" }),
        send,
      );
      const error = await db.kv.put(unique("traced"), "v").then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(StrataError);
      const text = `${asError(error).message} ${JSON.stringify(error)} ${String(asError(error).stack)}`;
      expect(text).not.toContain(TRACE_ID);
      expect(text).not.toContain(SPAN_ID);
      expect(text).not.toContain("agent-step-9");
    }
  });
});

describe("client: what it refuses", () => {
  // Built at run time, so that no literal here looks like a credential.
  const secret = ["not", "a", "real", "secret", crypto.randomUUID()].join("-");

  function thrown(make: () => unknown): unknown {
    try {
      make();
    } catch (error) {
      return error;
    }
    return null;
  }

  it("names a bad token, caller or url without quoting it", () => {
    for (const options of [
      { url: "https://stratadb.test", token: `${secret}\n` },
      { url: "https://stratadb.test", token: `${secret} x` },
      { url: "https://stratadb.test", token: "t", caller: `${secret}\r\n` },
      { url: `https://user:${secret}@stratadb.test`, token: "t" },
      { url: `https://${secret}@stratadb.test`, token: "t" },
      { url: `not a url ${secret}`, token: "t" },
      { url: `ftp://stratadb.test/${secret}`, token: "t" },
    ]) {
      const error = thrown(() => new Strata(options));
      expect(error, JSON.stringify(options)).toBeInstanceOf(TypeError);
      expect(asError(error).message).not.toContain(secret);
    }
  });

  it("refuses plain http but to this machine", () => {
    const error = thrown(
      () => new Strata({ url: "http://stratadb.test", token: "t" }),
    );
    expect(error).toBeInstanceOf(TypeError);
    for (const url of [
      "http://localhost:8787",
      "http://127.0.0.1:8787/",
      "http://[::1]:8787",
      "https://stratadb.test",
    ]) {
      expect(() => new Strata({ url, token: "t" }), url).not.toThrow();
    }
    // Through a binding, the URL only fills in request URLs.
    expect(
      () =>
        new Strata({
          url: "http://stratadb",
          token: "t",
          binding: { fetch: worker },
        }),
    ).not.toThrow();
    // A fetch given as well sends the requests itself, binding or not.
    expect(
      thrown(
        () =>
          new Strata({
            url: "http://stratadb.test",
            token: "t",
            binding: { fetch: worker },
            fetch: worker,
          }),
      ),
    ).toBeInstanceOf(TypeError);
  });

  it("names a transport failure without quoting its message", async () => {
    for (const fetch of [
      () => Promise.reject(new TypeError(`cannot reach /kv/${secret}`)),
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              pull: (controller) =>
                controller.error(new TypeError(`broke off ${secret}`)),
            }),
          ),
        ),
    ]) {
      const db = client({ retries: 0, fetch });
      const error = await db.kv.get("k").catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "network" });
      expect(asError(error).message).toContain("TypeError");
      expect(asError(error).message).not.toContain(secret);
      expect(String(asError(error).stack)).not.toContain(secret);
    }
  });

  it("names a bad header value without quoting it", async () => {
    const db = client({ fetch: () => Promise.resolve(Response.json({})) });
    const error = await db.kv
      .put("k", "v", { idempotencyKey: `${secret}\n` })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 0, code: "invalid_request" });
    expect(asError(error).message).toContain("idempotency-key");
    expect(asError(error).message).not.toContain(secret);
  });

  it("follows no redirect and does not retry one", async () => {
    const modes: string[] = [];
    let calls = 0;
    const db = client({
      fetch: (request) => {
        calls += 1;
        modes.push(request.redirect);
        return Promise.resolve(
          new Response(null, {
            status: 307,
            headers: { location: "https://elsewhere.test/kv/k" },
          }),
        );
      },
    });
    const error = await db.kv.put("k", "v").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StrataError);
    expect(error).toMatchObject({ status: 307, code: "bad_response" });
    expect(asStrataError(error).outcomeUnknown).toBe(true);
    expect(calls).toBe(1);
    expect(modes).toEqual(["manual"]);
    // A 304 is no redirect.
    expect(
      await client({
        fetch: () => Promise.resolve(new Response(null, { status: 304 })),
      }).health(),
    ).toBe(false);
  });

  it("reads no answer larger than MAX_RESPONSE_BYTES", async () => {
    expect(MAX_RESPONSE_BYTES).toBeGreaterThan(LIMITS.valueBytes);
    const chunk = new Uint8Array(1024 * 1024);
    let calls = 0;
    const db = client({
      fetch: () => {
        calls += 1;
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            sent += chunk.byteLength;
            controller.enqueue(chunk);
            if (sent > MAX_RESPONSE_BYTES + chunk.byteLength) {
              controller.close();
            }
          },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      },
    });
    const error = await db.kv.getBytes("k").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StrataError);
    expect(error).toMatchObject({ status: 200, code: "bad_response" });
    expect(asError(error).message).toContain("larger than");
    expect(calls).toBe(1);
  });

  it("reads no answer that says it is larger", async () => {
    let pulled = 0;
    const db = client({
      fetch: () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            controller.enqueue(new Uint8Array(16));
            controller.close();
          },
        });
        return Promise.resolve(
          new Response(body, {
            headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) },
          }),
        );
      },
    });
    const error = await db.kv.getBytes("k").catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "bad_response" });
    expect(asError(error).message).toContain("larger than");
    expect(pulled).toBeLessThanOrEqual(1);
  });
});

describe("client: search", () => {
  it("finds keys by their words, and names an unindexed prefix's error", async () => {
    const db = client();
    const prefix = `${unique("clientsearch")}/`;
    const missing = await db
      .search("anything", { prefix })
      .catch((error: unknown) => error);
    expect(asStrataError(missing)).toMatchObject({
      status: 409,
      code: "search_unavailable",
      retryable: false,
    });
    const enabled = await callJson("PUT", `/admin/search/${prefix}`, {});
    expect(enabled.status).toBe(200);
    await enabled.body?.cancel();
    await db.kv.put(`${prefix}a`, "juniper berries");
    await db.kv.put(`${prefix}b`, "oak leaves");
    for (const name of allShardNames()) {
      await runInDurableObject(shardStub(name), (instance: Shard) =>
        instance["runFeeds"](),
      );
    }
    const answer = await db.search("juniper", { prefix, limit: 5 });
    expect(answer.mode).toBe("text");
    expect(answer.results.map((hit) => hit.key)).toEqual([`${prefix}a`]);
    expect(answer.results[0]?.snippet).toContain("**juniper**");
    expect(answer.index?.lagRecords).toBe(0);
  });
});

describe("client: branches", () => {
  it("writes a branch, reads through it, proposes it, and the approval lands", async () => {
    const db = client();
    const prefix = `{${unique("cbranch")}}:`;
    await db.kv.put(`${prefix}live`, "base");
    await db.kv.put(`${prefix}gone`, "base");
    const branch = await db.branches.create(prefix, { ttlSeconds: 600 });
    expect(branch).toMatchObject({ prefix, status: "open", keys: 0 });

    await db.kv.put(`${prefix}new`, "mine", { branch: branch.id });
    await db.kv.delete(`${prefix}gone`, { branch: branch.id });
    expect(
      await db.kv.get(`${prefix}new`, { branch: branch.id }),
    ).toMatchObject({ value: "mine", branched: true });
    expect(
      await db.kv.get(`${prefix}live`, { branch: branch.id }),
    ).toMatchObject({ value: "base", branched: false });
    expect(await db.kv.get(`${prefix}gone`, { branch: branch.id })).toBeNull();
    // The live keys are untouched.
    expect(await db.kv.get(`${prefix}new`)).toBeNull();
    expect((await db.kv.get(`${prefix}gone`))?.value).toBe("base");

    const listed = [];
    for await (const item of db.kv.listAll(prefix, {
      branch: branch.id,
      limit: 1,
    })) {
      listed.push(item.key);
    }
    expect(listed).toEqual([`${prefix}live`, `${prefix}new`]);
    const batch = await db.kv.getMany([`${prefix}new`, `${prefix}live`], {
      branch: branch.id,
    });
    expect(batch.items.map((item) => item.branched)).toEqual([true, undefined]);

    const seen = await db.branches.get(branch);
    expect(seen?.diff.map((entry) => [entry.key, entry.change])).toEqual([
      [`${prefix}gone`, "deleted"],
      [`${prefix}new`, "created"],
    ]);
    const proposed = await db.branches.propose(branch, {
      idempotencyKey: "cb-1",
    });
    expect(proposed).toMatchObject({
      status: "pending",
      replayed: false,
      branch: { status: "proposed", changeset: proposed.id },
    });
    expect(
      await db.branches.propose(branch, { idempotencyKey: "cb-1" }),
    ).toMatchObject({ id: proposed.id, replayed: true });
    const refused = asStrataError(
      await db.kv
        .put(`${prefix}new`, "again", { branch: branch.id })
        .catch((error: unknown) => error),
    );
    expect(refused.code).toBe("branch_closed");

    const approved = await callJson(
      "POST",
      `/admin/changesets/${proposed.id}/approve`,
      {},
    );
    expect(approved.status).toBe(200);
    expect((await db.kv.get(`${prefix}new`))?.value).toBe("mine");
    expect(await db.kv.get(`${prefix}gone`)).toBeNull();
    expect(await db.branches.discard(branch)).toBe(true);
    expect(await db.branches.get(branch)).toBeNull();
    expect(await db.branches.discard(branch)).toBe(false);
  });

  it("reads a gone branch, or a server without branches, as an error, never as absent", async () => {
    const db = client();
    const prefix = `{${unique("cgone")}}:`;
    await db.kv.put(`${prefix}k`, "base");
    const branch = await db.branches.create(prefix, { ttlSeconds: 600 });
    expect(await db.branches.discard(branch)).toBe(true);
    const gone = asStrataError(
      await db.kv
        .get(`${prefix}k`, { branch: branch.id })
        .catch((error: unknown) => error),
    );
    expect(gone.code).toBe("branch_not_found");
    // A server from before branches: its 404 is for the route.
    const old = client({
      fetch: async () =>
        new Response(
          JSON.stringify({ error: "not_found", reason: "no such route" }),
          { status: 404, headers: { "content-type": "application/json" } },
        ),
    });
    const unserved = asStrataError(
      await old.kv
        .get(`${prefix}k`, { branch: branch.id })
        .catch((error: unknown) => error),
    );
    expect(unserved.code).toBe("not_found");
    const noRoute = asStrataError(
      await old.branches.get(branch).catch((error: unknown) => error),
    );
    expect(noRoute.code).toBe("not_found");
    // The key's own absence is still null, on the base and a branch.
    const live = await db.branches.create(prefix, { ttlSeconds: 600 });
    expect(await db.kv.get(`${prefix}none`, { branch: live.id })).toBeNull();
    expect(await db.kv.get(`${prefix}none`)).toBeNull();
  });

  it("conditions a branch write on the branch's version, or rebases it on the live one", async () => {
    const db = client();
    const prefix = `{${unique("crebase")}}:`;
    const key = `${prefix}k`;
    await db.kv.put(key, "v1");
    const branch = await db.branches.create(prefix, { ttlSeconds: 600 });
    const mine = await db.kv.put(key, "mine", { branch: branch.id });
    const read = await db.kv.get(key, { branch: branch.id });
    expect(read).toMatchObject({ version: mine.version, branched: true });
    await db.kv.put(key, "mine2", {
      branch: branch.id,
      ifVersion: mine.version,
    });
    const theirs = await db.kv.put(key, "theirs");
    const conflict = asStrataError(
      await db.branches
        .propose(branch, { idempotencyKey: "rb-1" })
        .catch((error: unknown) => error),
    );
    expect(conflict.code).toBe("transaction_conflict");
    await db.kv.put(key, "rebased", {
      branch: branch.id,
      ifBaseVersion: theirs.version,
    });
    const proposed = await db.branches.propose(branch, {
      idempotencyKey: "rb-2",
    });
    expect(proposed.status).toBe("pending");
    await expect(db.kv.put(key, "x", { ifBaseVersion: 1 })).rejects.toThrow(
      TypeError,
    );
  });

  it("retries branches.create with one Idempotency-Key, answering the branch the lost attempt made", async () => {
    const prefix = `{${unique("bc-retry")}}:`;
    const keys: (string | null)[] = [];
    let attempts = 0;
    const db = client({
      fetch: async (request) => {
        if (new URL(request.url).pathname !== "/branches") {
          return worker(request);
        }
        attempts += 1;
        keys.push(request.headers.get("idempotency-key"));
        const answer = await worker(request);
        if (attempts === 1) {
          // The branch was made; its answer is lost.
          await answer.body?.cancel();
          throw new TypeError("connection reset");
        }
        return answer;
      },
    });
    const branch = await db.branches.create(prefix, { ttlSeconds: 600 });
    expect(attempts).toBe(2);
    expect(keys[0]).toEqual(expect.any(String));
    expect(keys[1]).toBe(keys[0]);
    // One branch: the first attempt's, answered again.
    const second = await db.branches.create(prefix, {
      ttlSeconds: 600,
      idempotencyKey: keys[0]!,
    });
    expect(second.id).toBe(branch.id);
  });

  it("never retries mintToken, whose answer only the first attempt holds", async () => {
    let attempts = 0;
    const db = client({
      fetch: (request) => {
        if (new URL(request.url).pathname === "/tokens") {
          attempts += 1;
          return Promise.reject(new TypeError("connection reset"));
        }
        return worker(request);
      },
    });
    const failure = asStrataError(
      await db.mintToken({ label: "x" }).catch((thrown: unknown) => thrown),
    );
    expect(failure.code).toBe("network");
    expect(failure.outcomeUnknown).toBe(true);
    expect(attempts).toBe(1);
  });

  it("refuses an id branches.create cannot have answered, sending nothing", async () => {
    const sent = vi.fn(worker);
    const db = client({ fetch: sent });
    await expect(db.kv.get("{k}:a", { branch: "br_x\r\nx" })).rejects.toThrow(
      TypeError,
    );
    await expect(
      db.branches.discard({ id: "../admin", prefix: "{k}:" }),
    ).rejects.toThrow(TypeError);
    expect(sent).not.toHaveBeenCalled();
  });
});
