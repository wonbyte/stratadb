import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { coordinatorFor } from "../../src/coordinator/coordinator";
import type { KvSnapshot } from "../../src/kv/kv";
import { routingKey, slotOf } from "../../src/slots/partition";
import { MAX_COMMIT_BODY_BYTES } from "../../src/routes/transactions";
import { MAX_VALUE_BYTES } from "../../src/core/validation";
import { call, callJson, unique, type ErrorBody } from "../support/helpers";

function kvPath(key: string): string {
  return `/kv/${encodeURIComponent(key)}`;
}

/** Returns a fresh hash tag, so each test works in its own slot's keys. */
function tag(): string {
  return `{${unique("tag")}}`;
}

async function errorCode(response: Response): Promise<string> {
  return (await response.json<ErrorBody>()).error;
}

function versionOf(response: Response): number {
  return Number(response.headers.get("etag")?.replaceAll('"', ""));
}

async function putKey(
  key: string,
  value: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  const response = await call(kvPath(key), {
    method: "PUT",
    body: value,
    headers,
  });
  if (response.status >= 400) {
    return response;
  }
  await response.body?.cancel();
  return response;
}

function commit(
  body: unknown,
  idempotencyKey: string | null = unique("txn"),
): Promise<Response> {
  return callJson(
    "POST",
    "/transactions/commit",
    body,
    idempotencyKey === null ? {} : { "idempotency-key": idempotencyKey },
  );
}

async function readKeys(
  keys: readonly string[],
  snapshot?: number,
): Promise<KvSnapshot> {
  const response = await callJson("POST", "/transactions/read", {
    keys,
    ...(snapshot === undefined ? {} : { snapshot }),
  });
  expect(response.status).toBe(200);
  return response.json<KvSnapshot>();
}

describe("hash tags", () => {
  it("routes by the tag, so tagged keys always share a slot", () => {
    expect(routingKey("{order:42}:header")).toBe("order:42");
    expect(slotOf("{order:42}:header")).toBe(slotOf("{order:42}:lines"));
    expect(slotOf("{order:42}:header")).toBe(slotOf("order:42"));
    // Only the first tag counts.
    expect(routingKey("{a}{b}")).toBe("a");
    expect(routingKey("prefix{t}suffix")).toBe("t");
  });

  it("hashes the whole key when there is no usable tag", () => {
    for (const key of ["plain", "{}", "{}x", "no-close{tag", "}{"]) {
      expect(routingKey(key)).toBe(key);
    }
  });
});

describe("ETags and conditional requests", () => {
  it("returns the version as an ETag on GET and PUT", async () => {
    const key = unique("k");
    const created = await putKey(key, "one");
    const read = await call(kvPath(key));
    await read.body?.cancel();
    expect(read.headers.get("etag")).toBe(created.headers.get("etag"));
    expect(versionOf(read)).toBeGreaterThan(0);
  });

  it("If-Match lets exactly one of two writers win", async () => {
    const key = unique("k");
    const etag = (await putKey(key, "0")).headers.get("etag") as string;

    const first = await putKey(key, "from-first", { "if-match": etag });
    expect(first.status).toBe(200);
    const second = await putKey(key, "from-second", { "if-match": etag });
    expect(second.status).toBe(412);
    expect(await errorCode(second)).toBe("precondition_failed");

    expect(await (await call(kvPath(key))).text()).toBe("from-first");
  });

  it("accepts an If-Match version with or without quotes", async () => {
    const key = unique("k");
    const version = versionOf(await putKey(key, "0"));
    const bare = await putKey(key, "1", { "if-match": String(version) });
    expect(bare.status).toBe(200);
  });

  it("If-None-Match: * creates but never overwrites", async () => {
    const key = unique("k");
    const created = await putKey(key, "one", { "if-none-match": "*" });
    expect(created.status).toBe(201);
    const again = await putKey(key, "two", { "if-none-match": "*" });
    expect(again.status).toBe(412);
    await again.body?.cancel();
    expect(await (await call(kvPath(key))).text()).toBe("one");
  });

  it("DELETE honours If-Match", async () => {
    const key = unique("k");
    const stale = (await putKey(key, "one")).headers.get("etag") as string;
    const current = (await putKey(key, "two")).headers.get("etag") as string;

    const refused = await call(kvPath(key), {
      method: "DELETE",
      headers: { "if-match": stale },
    });
    expect(refused.status).toBe(412);
    await refused.body?.cancel();

    const deleted = await call(kvPath(key), {
      method: "DELETE",
      headers: { "if-match": current },
    });
    expect(deleted.status).toBe(204);
  });

  it.each([
    ["a non-numeric If-Match", { "if-match": '"abc"' }],
    ["If-Match: *", { "if-match": "*" }],
    ["an If-None-Match other than *", { "if-none-match": '"3"' }],
    ["both headers", { "if-match": '"1"', "if-none-match": "*" }],
  ])("answers 400 for %s", async (_label, headers) => {
    const response = await putKey(unique("k"), "v", headers);
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_request");
  });

  it("prevents lost updates between concurrent clients that retry", async () => {
    const key = unique("counter");
    await putKey(key, "0");

    async function increment(): Promise<void> {
      for (;;) {
        const read = await call(kvPath(key));
        const etag = read.headers.get("etag") as string;
        const next = String(Number(await read.text()) + 1);
        const write = await putKey(key, next, { "if-match": etag });
        if (write.status === 200) {
          return;
        }
        expect(write.status).toBe(412);
        await write.body?.cancel();
      }
    }

    const CLIENTS = 8;
    await Promise.all(Array.from({ length: CLIENTS }, increment));
    expect(await (await call(kvPath(key))).text()).toBe(String(CLIENTS));
  });
});

describe("GET ?snapshot", () => {
  it("reads an older version and reports its ETag", async () => {
    const key = unique("k");
    const first = versionOf(await putKey(key, "old"));
    await putKey(key, "new");

    const then = await call(`${kvPath(key)}?snapshot=${first}`);
    expect(then.status).toBe(200);
    expect(versionOf(then)).toBe(first);
    expect(await then.text()).toBe("old");
  });

  it("answers 404 for a snapshot taken before the key existed", async () => {
    const t = tag();
    const before = versionOf(await putKey(`${t}:other`, "x"));
    await putKey(`${t}:late`, "y");
    const response = await call(`${kvPath(`${t}:late`)}?snapshot=${before}`);
    expect(response.status).toBe(404);
    await response.body?.cancel();
  });

  it.each(["abc", "-1", "1.5"])("answers 400 for ?snapshot=%s", async (raw) => {
    const response = await call(`${kvPath(unique("k"))}?snapshot=${raw}`);
    expect(response.status).toBe(400);
    await response.body?.cancel();
  });

  it("answers 400 for a snapshot that does not exist yet", async () => {
    const key = unique("k");
    const version = versionOf(await putKey(key, "v"));
    const response = await call(`${kvPath(key)}?snapshot=${version + 5}`);
    expect(response.status).toBe(400);
    await response.body?.cancel();
  });
});

describe("POST /transactions/read and /transactions/commit", () => {
  it("refuses a key with a lone surrogate, which no /kv path could address", async () => {
    const t = tag();
    const lone = `${t}:\ud800`;
    for (const [path, body] of [
      [
        "/transactions/commit",
        { reads: [], writes: [{ key: lone, value: "A" }] },
      ],
      ["/transactions/read", { keys: [lone] }],
      ["/batch/get", { keys: [`${t}:ok`, lone] }],
    ] as const) {
      const response = await callJson("POST", path, body, {
        "idempotency-key": unique("ik"),
      });
      expect(response.status, path).toBe(400);
      expect((await response.json<ErrorBody>()).error).toBe("invalid_request");
    }
  });

  it("refuses a value with a lone surrogate, which would read back changed", async () => {
    const key = `${tag()}:v`;
    const response = await callJson(
      "POST",
      "/transactions/commit",
      { reads: [], writes: [{ key, value: "x\ud800y" }] },
      { "idempotency-key": unique("ik") },
    );
    expect(response.status).toBe(400);
    expect((await response.json<ErrorBody>()).error).toBe("invalid_request");
    const view = await readKeys([key]);
    expect(view.items[0]?.version).toBeNull();
  });

  it("commits several keys atomically and reads them back at one snapshot", async () => {
    const t = tag();
    const response = await commit({
      writes: [
        { key: `${t}:a`, value: "1" },
        { key: `${t}:b`, value: "2" },
      ],
    });
    expect(response.status).toBe(200);
    const { snapshot } = await response.json<{ snapshot: number }>();

    const view = await readKeys([`${t}:a`, `${t}:b`, `${t}:missing`]);
    expect(view).toEqual({
      snapshot,
      items: [
        { key: `${t}:a`, value: "1", version: snapshot },
        { key: `${t}:b`, value: "2", version: snapshot },
        { key: `${t}:missing`, value: null, version: null },
      ],
    });
  });

  it("answers 409 when something that was read has changed, and writes nothing", async () => {
    const t = tag();
    await (
      await commit({ writes: [{ key: `${t}:a`, value: "1" }] })
    ).body?.cancel();
    const view = await readKeys([`${t}:a`]);
    // Another client changes the key after the read.
    await putKey(`${t}:a`, "changed");

    const response = await commit({
      reads: view.items.map(({ key, version }) => ({ key, version })),
      writes: [{ key: `${t}:b`, value: "derived from the old a" }],
    });
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe("transaction_conflict");
    expect((await readKeys([`${t}:b`])).items[0]?.value).toBeNull();
  });

  it("prevents write skew across two keys", async () => {
    const t = tag();
    const alice = `${t}:alice`;
    const bob = `${t}:bob`;
    await (
      await commit({
        writes: [
          { key: alice, value: "on" },
          { key: bob, value: "on" },
        ],
      })
    ).body?.cancel();
    const view = await readKeys([alice, bob]);
    const reads = view.items.map(({ key, version }) => ({ key, version }));

    const responses = await Promise.all([
      commit({ reads, writes: [{ key: alice, value: "off" }] }),
      commit({ reads, writes: [{ key: bob, value: "off" }] }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    for (const response of responses) {
      await response.body?.cancel();
    }
    const after = await readKeys([alice, bob]);
    expect(after.items.filter((item) => item.value === "on")).toHaveLength(1);
  });

  it("replays a retried commit with the same idempotency key", async () => {
    const t = tag();
    const body = { writes: [{ key: `${t}:a`, value: "1" }] };
    const key = unique("txn");
    const first = await commit(body, key);
    const firstBody = await first.json();
    expect(first.headers.get("idempotent-replayed")).toBeNull();

    const retry = await commit(body, key);
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(await retry.json()).toEqual(firstBody);

    const reused = await commit(
      { writes: [{ key: `${t}:a`, value: "different" }] },
      key,
    );
    expect(reused.status).toBe(409);
    expect(await errorCode(reused)).toBe("idempotency_conflict");
  });

  it("deletes with { delete: true }", async () => {
    const t = tag();
    await putKey(`${t}:a`, "1");
    const response = await commit({
      writes: [{ key: `${t}:a`, delete: true }],
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    const read = await call(kvPath(`${t}:a`));
    expect(read.status).toBe(404);
    await read.body?.cancel();
  });

  it("reads a past snapshot", async () => {
    const t = tag();
    const first = await commit({ writes: [{ key: `${t}:a`, value: "old" }] });
    const { snapshot } = await first.json<{ snapshot: number }>();
    await putKey(`${t}:a`, "new");
    const then = await readKeys([`${t}:a`], snapshot);
    expect(then.items[0]?.value).toBe("old");
  });

  it("accepts a read of the maximum number of maximum-length keys", async () => {
    const t = tag();
    const keys = Array.from(
      { length: 64 },
      (_, index) => `${t}:${String(index).padStart(2, "0")}:${"k".repeat(480)}`,
    );
    expect(
      keys.every((key) => new TextEncoder().encode(key).length <= 512),
    ).toBe(true);
    const response = await callJson("POST", "/transactions/read", { keys });
    expect(response.status).toBe(200);
    expect((await response.json<KvSnapshot>()).items).toHaveLength(64);
  });

  it("commits across slots, but reads only within one", async () => {
    // Different tags: virtually certain to be different slots; checked.
    const a = "{skew-a}:k";
    const b = "{skew-b}:k";
    expect(slotOf(a)).not.toBe(slotOf(b));

    const write = await commit({
      writes: [
        { key: a, value: "1" },
        { key: b, value: "2" },
      ],
    });
    expect(write.status).toBe(200);
    await write.body?.cancel();

    const read = await callJson("POST", "/transactions/read", { keys: [a, b] });
    expect(read.status).toBe(422);
    await read.body?.cancel();
  });

  it("says so when a commit across slots was decided but a part's record is gone", async () => {
    const t = unique("gone");
    const [a, b] = [`{${t}-a}:k`, `{${t}-b}:k`];
    expect(slotOf(a)).not.toBe(slotOf(b));
    const body = {
      writes: [
        { key: a, value: "1" },
        { key: b, value: "2" },
      ],
    };
    const key = unique("txn");
    const first = await commit(body, key);
    expect(first.status).toBe(200);
    expect(await first.json()).not.toHaveProperty("failure");
    // As the coordinator records a commit whose part in a's slot had no
    // prepared row and no record left (kv-commits.ts finish): a restored
    // copy rolled back to before its prepare, or a record expired.
    await runInDurableObject(coordinatorFor(env, key), (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE kv_txns SET sequences = json_remove(sequences, '$."' || ? || '"'),
                            failure_code = 'transaction_not_prepared',
                            failure_reason = 'committed; a part had no record left'
         WHERE txn_id = ?`,
        String(slotOf(a)),
        key,
      );
    });
    const retry = await commit(body, key);
    expect(retry.status).toBe(200);
    // Review: the answer dropped it, a null version with nothing to say
    // that the write was not confirmed.
    const answer = await retry.json<{
      versions: Record<string, number | null>;
      failure?: { code: string };
    }>();
    expect(answer.versions[a]).toBeNull();
    expect(answer.versions[b]).toBeTypeOf("number");
    expect(answer.failure?.code).toBe("transaction_not_prepared");
  });

  it("requires the Idempotency-Key header on commit", async () => {
    const response = await commit(
      { writes: [{ key: "{x}:a", value: "1" }] },
      null,
    );
    expect(response.status).toBe(400);
    expect((await response.json<ErrorBody>()).reason).toContain(
      "Idempotency-Key",
    );
  });

  it.each([
    ["no writes", {}],
    ["writes that is not an array", { writes: "x" }],
    ["a write that is not an object", { writes: ["x"] }],
    ["a write without a key", { writes: [{ value: "1" }] }],
    ["a write without a value", { writes: [{ key: "{x}:a" }] }],
    ["a non-string value", { writes: [{ key: "{x}:a", value: 1 }] }],
    [
      "a read without a version",
      { reads: [{ key: "{x}:a" }], writes: [{ key: "{x}:a", value: "1" }] },
    ],
    [
      "a read with a string version",
      {
        reads: [{ key: "{x}:a", version: "1" }],
        writes: [{ key: "{x}:a", value: "1" }],
      },
    ],
  ])("answers 400 for a commit with %s", async (_label, body) => {
    const response = await commit(body);
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_request");
  });

  it.each([
    ["no keys", {}],
    ["an empty key list", { keys: [] }],
    ["a non-string key", { keys: [1] }],
    ["a string snapshot", { keys: ["{x}:a"], snapshot: "1" }],
  ])("answers 400 for a read with %s", async (_label, body) => {
    const response = await callJson("POST", "/transactions/read", body);
    expect(response.status).toBe(400);
    await response.body?.cancel();
  });

  it("answers 413 for an oversized value or body", async () => {
    const tooBigValue = await commit({
      writes: [{ key: "{x}:a", value: "v".repeat(MAX_VALUE_BYTES + 1) }],
    });
    expect(tooBigValue.status).toBe(413);
    await tooBigValue.body?.cancel();

    const tooBigBody = await commit({
      writes: [{ key: "{x}:a", value: "v" }],
      padding: "p".repeat(MAX_COMMIT_BODY_BYTES),
    });
    expect(tooBigBody.status).toBe(413);
    await tooBigBody.body?.cancel();
  });

  it("answers 405 and 404 like every other route", async () => {
    const wrongMethod = await call("/transactions/commit");
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
    await wrongMethod.body?.cancel();
    const unknown = await call("/transactions/nothing", { method: "POST" });
    expect(unknown.status).toBe(404);
    await unknown.body?.cancel();
  });
});
