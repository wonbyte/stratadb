import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { coordinatorFor } from "../../src/coordinator/coordinator";
import type { KvTxnRequest } from "../../src/coordinator/kv-commits";
import {
  collectGarbage,
  commitKeys,
  nextExpirySweep,
  prefixUpperBound,
  readKeys,
  scanKeys,
  slotsWithExpiredKeys,
  VERSION_RETENTION_MS,
} from "../../src/kv/kv";
import { sha256Hex } from "../../src/core/digest";
import { MAX_LARGE_VALUE_BYTES } from "../../src/kv/large-values";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import { MAX_KEY_BYTES, MAX_VALUE_BYTES } from "../../src/core/validation";
import {
  directory,
  finishRebalance,
  planRebalance,
  resetCluster,
  shardStub,
} from "../support/cluster";
import {
  call,
  callJson,
  freshShard,
  initialOwner,
  present,
  unique,
  uniqueOnShard as uniqueOn,
  type ErrorBody,
} from "../support/helpers";

beforeEach(async () => {
  await resetCluster();
  await directory().getMap();
});

async function put(
  key: string,
  value: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  const response = await call(`/kv/${key}`, {
    method: "PUT",
    body: value,
    headers,
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return response;
}

async function read(key: string): Promise<Response> {
  return call(`/kv/${key}`);
}

/** Moves every current version of `key` into the past by `ms`. */
async function age(key: string, ms: number): Promise<void> {
  await runInDurableObject(
    shardStub(initialOwner(key)),
    (_instance: Shard, state) => {
      state.storage.sql.exec(
        `UPDATE kv_versions SET expires_at = expires_at - ?,
           written_at = written_at - ?,
           superseded_at = superseded_at - ?
         WHERE key = ?`,
        ms,
        ms,
        ms,
        key,
      );
    },
  );
}

/** Every object holding a large value. */
async function blobObjects(): Promise<string[]> {
  const listed = await env.BACKUPS.list({ prefix: "blobs/" });
  return listed.objects.map((object) => object.key);
}

describe("expiring keys", () => {
  it("reads a key until its time-to-live passes, then as absent", async () => {
    const key = unique("ttl");
    const before = Date.now();
    await put(key, "soon gone", { "x-stratadb-ttl": "60" });
    const live = await read(key);
    expect(live.status).toBe(200);
    const expiresAt = Number(live.headers.get("x-stratadb-expires-at"));
    expect(expiresAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(expiresAt).toBeLessThan(Date.now() + 61_000);
    expect(await live.text()).toBe("soon gone");

    await age(key, 61_000);
    const gone = await read(key);
    expect(gone.status).toBe(404);
    await gone.body?.cancel();

    // Expired counts as absent for a create-only write, too.
    const created = await call(`/kv/${key}`, {
      method: "PUT",
      body: "again",
      headers: { "if-none-match": "*" },
    });
    expect(created.status).toBe(201);
    await created.body?.cancel();
    const again = await read(key);
    expect(again.headers.get("x-stratadb-expires-at")).toBeNull();
    expect(await again.text()).toBe("again");
  });

  it("collects expired keys in the alarm when nothing writes to them", async () => {
    const key = unique("sweep");
    await put(key, "v", { "x-stratadb-ttl": "1" });
    await age(key, VERSION_RETENTION_MS + 10_000);
    const owner = shardStub(initialOwner(key));
    await runInDurableObject(owner, async (_instance: Shard, state) => {
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(owner);
    const rows = await runInDurableObject(
      owner,
      (_instance: Shard, state) =>
        state.storage.sql
          .exec("SELECT 1 FROM kv_versions WHERE key = ?", key)
          .toArray().length,
    );
    expect(rows).toBe(0);
  });

  it("refuses a malformed time-to-live", async () => {
    for (const ttl of ["0", "-1", "1.5", "soon", String(10 * 366 * 86_400)]) {
      const response = await call(`/kv/${unique("bad-ttl")}`, {
        method: "PUT",
        body: "v",
        headers: { "x-stratadb-ttl": ttl },
      });
      expect(response.status, ttl).toBe(400);
      await response.body?.cancel();
    }
  });

  it("takes a time-to-live per write in transactions, and replays them", async () => {
    const local = "{ttl-txn}:a";
    const [far] = [`{ttl-far-${unique("x")}}:b`];
    const id = unique("ttl-commit");
    const body = {
      writes: [
        { key: local, value: "a", ttl: 30 },
        { key: far, value: "b" },
      ],
    };
    const first = await callJson("POST", "/transactions/commit", body, {
      "idempotency-key": id,
    });
    expect(first.status, await first.clone().text()).toBe(200);
    await first.body?.cancel();
    expect((await read(local)).headers.get("x-stratadb-expires-at")).not.toBe(
      null,
    );
    const farRead = await read(far);
    expect(farRead.headers.get("x-stratadb-expires-at")).toBeNull();
    await farRead.body?.cancel();
    // A retry later computes a later expiry time, but is the same request.
    const retry = await callJson("POST", "/transactions/commit", body, {
      "idempotency-key": id,
    });
    expect(retry.status).toBe(200);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    await retry.body?.cancel();
  });
});

describe("large values", () => {
  const big = (fill: string) =>
    fill.repeat(Math.ceil((MAX_VALUE_BYTES * 3) / fill.length));

  it("stores and serves a value above the row limit, byte for byte", async () => {
    const key = unique("large");
    const value = `﻿${big("é€x")}`;
    const created = await put(key, value);
    expect(created.status).toBe(201);
    const version = created.headers.get("etag");
    await created.body?.cancel();
    expect(await blobObjects()).toHaveLength(1);

    const got = await read(key);
    expect(got.status).toBe(200);
    expect(got.headers.get("etag")).toBe(version);
    expect(got.headers.get("x-stratadb-cache")).toBe("miss");
    // text() would drop the byte-order mark; the stored bytes keep it.
    expect(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await got.arrayBuffer(),
      ),
    ).toBe(value);

    const notModified = await call(`/kv/${key}`, {
      headers: { "if-none-match": version ?? "" },
    });
    expect(notModified.status).toBe(304);
  });

  it("stores a value that is not text as bytes, whatever its size", async () => {
    const key = unique("binary");
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x80]);
    const created = await call(`/kv/${key}`, { method: "PUT", body: bytes });
    expect(created.status, await created.clone().text()).toBe(201);
    await created.body?.cancel();
    expect(await blobObjects()).toHaveLength(1);
    const got = await read(key);
    expect(got.headers.get("content-type")).toBe("application/octet-stream");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
    // A small text value still lives in its row.
    await (await put(unique("text"), "plain")).body?.cancel();
    expect(await blobObjects()).toHaveLength(1);
  });

  it("tells large text from large bytes by their content type", async () => {
    const text = unique("large-text");
    await (await put(text, big("é€x"))).body?.cancel();
    const textRead = await read(text);
    expect(textRead.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    await textRead.body?.cancel();

    const binary = unique("large-binary");
    const bytes = new TextEncoder().encode(big("abc"));
    // One invalid byte deep inside, past the first slice that is checked.
    bytes[MAX_VALUE_BYTES * 2] = 0xff;
    const created = await call(`/kv/${binary}`, { method: "PUT", body: bytes });
    expect(created.status).toBe(201);
    await created.body?.cancel();
    const got = await read(binary);
    expect(got.headers.get("content-type")).toBe("application/octet-stream");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
  });

  it("keeps one object per write: replays and failed conditions upload nothing lasting", async () => {
    const key = unique("large-once");
    const headers = { "idempotency-key": unique("idem") };
    await (await put(key, big("a"), headers)).body?.cancel();
    const replay = await put(key, big("a"), headers);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    await replay.body?.cancel();
    const refused = await call(`/kv/${key}`, {
      method: "PUT",
      body: big("b"),
      headers: { "if-match": '"999"' },
    });
    expect(refused.status).toBe(412);
    await refused.body?.cancel();
    // The discards run after the responses.
    for (
      let tries = 0;
      tries < 50 && (await blobObjects()).length > 1;
      tries++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await blobObjects()).toHaveLength(1);
    expect(await (await read(key)).text()).toBe(big("a"));
  });

  it("deletes an overwritten value's object only after the backups' reach", async () => {
    const key = unique("large-gc");
    await (await put(key, big("old"))).body?.cancel();
    await (await put(key, "small now")).body?.cancel();
    await age(key, VERSION_RETENTION_MS + 10_000);
    // The next write to the slot collects the old version.
    await (await put(key, "and again")).body?.cancel();
    const owner = shardStub(initialOwner(key));
    const trash = await runInDurableObject(owner, (_i: Shard, state) =>
      state.storage.sql
        .exec<{ delete_after: number }>("SELECT delete_after FROM blob_trash")
        .toArray(),
    );
    expect(trash).toHaveLength(1);
    expect(trash[0]?.delete_after).toBeGreaterThan(
      Date.now() + 30 * 86_400_000,
    );
    expect(await blobObjects()).toHaveLength(1);

    await runInDurableObject(owner, async (_i: Shard, state) => {
      state.storage.sql.exec("UPDATE blob_trash SET delete_after = 0");
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(owner);
    expect(await blobObjects()).toHaveLength(0);
    expect(await (await read(key)).text()).toBe("and again");
  });

  it("after a promotion, deletes only the objects the new shard does not use", async () => {
    const source = "shard-0";
    const kept = uniqueOn("large-kept", source);
    const gone = uniqueOn("large-gone", source);
    await (await put(kept, big("restored"))).body?.cancel();
    await shardStub(source).flushLog();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const time = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    // After the restore point: the old shard overwrites the value the
    // copy will still hold, and writes and drops one the copy never sees.
    await (await put(kept, "small")).body?.cancel();
    await (await put(gone, big("never restored"))).body?.cancel();
    await (await put(gone, "small")).body?.cancel();
    await age(kept, VERSION_RETENTION_MS + 10_000);
    await age(gone, VERSION_RETENTION_MS + 10_000);
    await (await put(kept, "collect")).body?.cancel();
    await (await put(gone, "collect")).body?.cancel();
    await shardStub(source).flushLog();
    expect(await blobObjects()).toHaveLength(2);

    const copy = `${source}-blobs`;
    const restored = await callJson("POST", `/admin/shards/${copy}/restore`, {
      from: source,
      time,
    });
    expect(restored.status, await restored.clone().text()).toBe(200);
    await restored.body?.cancel();
    const promoted = await call(`/admin/shards/${copy}/promote`, {
      method: "POST",
    });
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();

    const old = shardStub(source);
    await runInDurableObject(old, async (_i: Shard, state) => {
      expect(
        state.storage.sql.exec("SELECT blob FROM blob_trash").toArray(),
      ).toHaveLength(2);
      state.storage.sql.exec("UPDATE blob_trash SET delete_after = 0");
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(old);
    // The copy's value is intact; the one nobody holds is gone.
    expect(await blobObjects()).toHaveLength(1);
    expect(await (await read(kept)).text()).toBe(big("restored"));
    await runInDurableObject(old, (_i: Shard, state) => {
      expect(
        state.storage.sql.exec("SELECT blob FROM blob_trash").toArray(),
      ).toHaveLength(0);
    });
  });

  it("tells a replayed large write which object its stored version references", async () => {
    // A retry of the same call carries the same upload; a retry of an
    // earlier request carries a different one. Only the second may go.
    const key = unique("large-replay");
    const shard = shardStub(initialOwner(key));
    const idempotencyKey = unique("idem");
    const extras = (ref: string) => ({ blob: { ref, digest: "blob:d" } });
    const first = await shard.putValue(
      key,
      "",
      { kind: "any" },
      idempotencyKey,
      extras("10:first"),
    );
    expect(first.ok && first.value).toMatchObject({
      replayed: false,
      blob: "10:first",
    });
    const same = await shard.putValue(
      key,
      "",
      { kind: "any" },
      idempotencyKey,
      extras("10:first"),
    );
    expect(same.ok && same.value).toMatchObject({
      replayed: true,
      blob: "10:first",
    });
    const other = await shard.putValue(
      key,
      "",
      { kind: "any" },
      idempotencyKey,
      extras("10:second"),
    );
    expect(other.ok && other.value).toMatchObject({
      replayed: true,
      blob: "10:first",
    });
  });

  it("replays a large write recorded under the fingerprint of older code", async () => {
    const key = unique("large-legacy");
    const shard = shardStub(initialOwner(key));
    const idempotencyKey = unique("idem");
    const extras = { blob: { ref: "10:legacy", digest: "blob:d" } };
    const first = await shard.putValue(
      key,
      "",
      { kind: "any" },
      idempotencyKey,
      extras,
    );
    expect(first.ok).toBe(true);
    // Older code fingerprinted the digest as if it were the value.
    const legacy = await sha256Hex(
      JSON.stringify([key, "blob:d", { kind: "any" }]),
    );
    await runInDurableObject(shard, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE kv_commits SET fingerprint = ? WHERE slot = ? AND idempotency_key = ?",
        legacy,
        slotOf(key),
        idempotencyKey,
      );
    });
    const retry = await shard.putValue(
      key,
      "",
      { kind: "any" },
      idempotencyKey,
      extras,
    );
    expect(retry.ok && retry.value).toMatchObject({
      replayed: true,
      blob: "10:legacy",
    });
  });

  it("refuses a value above the large-value limit", async () => {
    const response = await call(`/kv/${unique("huge")}`, {
      method: "PUT",
      body: "x".repeat(MAX_LARGE_VALUE_BYTES + 1),
    });
    expect(response.status).toBe(413);
    await response.body?.cancel();
    expect(await blobObjects()).toHaveLength(0);
  });

  it("moves with its slot", async () => {
    const key = unique("large-move");
    const value = big("m");
    await (await put(key, value)).body?.cancel();
    await planRebalance(5);
    await finishRebalance();
    expect(await (await read(key)).text()).toBe(value);
  });
});

describe("prefix scans", () => {
  async function list(query: string): Promise<{
    snapshot: number;
    items: { key: string; value?: string; version: number; large?: true }[];
    next: string | null;
  }> {
    const response = await call(`/kv?${query}`);
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  }

  it("lists the live keys under a tag in order, page by page, at one snapshot", async () => {
    const tag = `{${unique("repo")}}`;
    const keys = Array.from(
      { length: 7 },
      (_, index) => `${tag}:collab:${String(index).padStart(2, "0")}`,
    );
    for (const key of keys) {
      await (await put(key, `v-${key}`)).body?.cancel();
    }
    await (await put(`${tag}:other`, "not listed")).body?.cancel();
    const deleted = await call(`/kv/${keys[3]}`, { method: "DELETE" });
    expect(deleted.status).toBe(204);
    const prefix = encodeURIComponent(`${tag}:collab:`);

    const first = await list(`prefix=${prefix}&limit=4`);
    expect(first.items.map((item) => item.key)).toEqual([
      keys[0],
      keys[1],
      keys[2],
      keys[4],
    ]);
    expect(first.items[0]?.value).toBe(`v-${keys[0]}`);
    expect(first.next).toBe(keys[4]);

    // A write after the first page is not seen by the rest of the scan.
    await (await put(`${tag}:collab:99`, "late")).body?.cancel();
    const second = await list(
      `prefix=${prefix}&limit=4&after=${encodeURIComponent(first.next ?? "")}&snapshot=${first.snapshot}`,
    );
    expect(second.items.map((item) => item.key)).toEqual([keys[5], keys[6]]);
    expect(second.next).toBeNull();

    const keysOnly = await list(`prefix=${prefix}&values=false`);
    expect(keysOnly.items).toHaveLength(7);
    expect(keysOnly.items[0]).not.toHaveProperty("value");
  });

  it("needs a whole hash tag in the prefix", async () => {
    for (const prefix of ["user:", "{user", "{}x", ""]) {
      const response = await call(`/kv?prefix=${encodeURIComponent(prefix)}`);
      expect(response.status, prefix).toBe(400);
      await response.body?.cancel();
    }
    const missing = await call("/kv");
    expect(missing.status).toBe(400);
    await missing.body?.cancel();
  });

  it("refuses a prefix or a cursor longer than a key", async () => {
    // Both went to the shard's SQL unchecked (found by a semguard rule).
    const tag = `{${unique("long")}}`;
    for (const query of [
      `prefix=${encodeURIComponent(tag + "p".repeat(600))}`,
      `prefix=${encodeURIComponent(tag)}&after=${encodeURIComponent(tag + "a".repeat(600))}`,
    ]) {
      const response = await call(`/kv?${query}`);
      expect(response.status, query.slice(0, 40)).toBe(400);
      await response.body?.cancel();
    }
  });

  it("computes the end of a prefix range for any text", () => {
    expect(prefixUpperBound("{a}:b")).toBe("{a}:c");
    expect(prefixUpperBound("a퟿")).toBe("a");
    expect(prefixUpperBound(`a${String.fromCodePoint(0x10ffff)}`)).toBe("b");
    expect(prefixUpperBound(String.fromCodePoint(0x10ffff))).toBeNull();
  });
});

describe("batch reads", () => {
  it("reads keys from every shard in one request, in request order", async () => {
    const keys = Array.from({ length: 30 }, (_, index) => `batch-${index}`);
    for (const key of keys.slice(0, 20)) {
      await (await put(key, `v-${key}`)).body?.cancel();
    }
    const large = unique("batch-large");
    await (await put(large, "L".repeat(MAX_VALUE_BYTES + 10))).body?.cancel();
    const asked = [...keys, large, keys[0] as string];
    expect(new Set(asked.map(initialOwner)).size).toBeGreaterThan(1);

    const response = await callJson("POST", "/batch/get", { keys: asked });
    expect(response.status).toBe(200);
    const body = await response.json<{
      items: { key: string; value: string | null; version: number | null }[];
      snapshots: Record<string, number>;
    }>();
    expect(body.items.map((item) => item.key)).toEqual(asked);
    expect(body.items[0]).toMatchObject({ value: "v-batch-0" });
    expect(body.items[25]).toEqual({
      key: "batch-25",
      value: null,
      version: null,
    });
    expect(body.items[30]).toMatchObject({
      large: true,
      size: MAX_VALUE_BYTES + 10,
    });
    expect(Object.keys(body.snapshots)).toContain(String(slotOf("batch-0")));
  });

  it("reads all 100 keys of one hash tag", async () => {
    const tag = `{${unique("batch-tag")}}`;
    const keys = Array.from({ length: 100 }, (_, index) => `${tag}:${index}`);
    await (await put(keys[99] as string, "last")).body?.cancel();
    const response = await callJson("POST", "/batch/get", { keys });
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json<{ items: { value: string | null }[] }>();
    expect(body.items).toHaveLength(100);
    expect(body.items[99]).toMatchObject({ value: "last" });
  });

  it("takes 100 keys of the longest length that JSON escapes", async () => {
    const tag = `{${unique("batch-esc")}}`;
    const keys = Array.from({ length: 100 }, (_, index) =>
      `${tag}:${index}:`.padEnd(MAX_KEY_BYTES, "\u0001"),
    );
    // Over the 128 KiB that the client still keeps to.
    expect(JSON.stringify({ keys }).length).toBeGreaterThan(256 * 1024);
    const response = await callJson("POST", "/batch/get", { keys });
    expect(response.status, await response.clone().text()).toBe(200);
    await response.body?.cancel();
  });

  it("reads 64 keys of the longest length that JSON escapes at one snapshot", async () => {
    const tag = `{${unique("read-esc")}}`;
    const keys = Array.from({ length: 64 }, (_, index) =>
      `${tag}:${index}:`.padEnd(MAX_KEY_BYTES, "\u0001"),
    );
    expect(JSON.stringify({ keys }).length).toBeGreaterThan(64 * 1024);
    await (
      await put(encodeURIComponent(present(keys[63], "the last key")), "last")
    ).body?.cancel();
    const response = await callJson("POST", "/transactions/read", {
      keys,
      snapshot: null,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json<{ items: { value: string | null }[] }>();
    expect(body.items).toHaveLength(64);
    expect(body.items[63]).toMatchObject({ value: "last" });
  });

  it("validates the request", async () => {
    for (const keys of [[], "x", [1], Array.from({ length: 101 }, String)]) {
      const response = await callJson("POST", "/batch/get", { keys });
      expect(response.status, JSON.stringify(keys)).toBe(400);
      await response.body?.cancel();
    }
  });
});

describe("reads during a multi-slot transaction", () => {
  it("wait for every part, so no reader sees one part without the others", async () => {
    const a = `{vis-a-${unique("x")}}:k`;
    let b = `{vis-b-${unique("y")}}:k`;
    for (let index = 0; initialOwner(b) === initialOwner(a); index++) {
      b = `{vis-b-${index}}:k`;
    }
    await (await put(a, "a0")).body?.cancel();
    await (await put(b, "b0")).body?.cancel();
    const txnId = unique("vis");
    const request: KvTxnRequest = {
      txnId,
      fingerprint: `fp-${txnId}`,
      parts: [a, b]
        .map((key) => ({
          slot: slotOf(key),
          reads: [],
          writes: [{ key, value: `${key}-new` }],
        }))
        .sort((x, y) => x.slot - y.slot),
    };
    const coordinator = coordinatorFor(env, txnId);
    await coordinator.beginKv(request, "r");
    expect(await coordinator.advanceKv(txnId)).toBe("committing");

    // Decided, not yet applied anywhere: both keys wait.
    for (const key of [a, b]) {
      const result = await shardStub(initialOwner(key)).getValue(key, null);
      expect(result.ok ? "ok" : result.error.code, key).toBe("key_locked");
    }
    // Applied on a's shard only: b still waits rather than show b0.
    const partA = request.parts.find((part) => part.slot === slotOf(a));
    const attempt = (await coordinator.kvStatus(txnId))?.attempt ?? 0;
    const applied = await shardStub(initialOwner(a)).commitKvPart(
      { txnId, attempt, slot: partA?.slot ?? -1 },
      "r",
    );
    expect(applied.ok).toBe(true);
    expect(await (await read(a)).text()).toBe(`${a}-new`);
    const waiting = await shardStub(initialOwner(b)).getValue(b, null);
    expect(waiting.ok ? "ok" : waiting.error.code).toBe("key_locked");
    const scan = await shardStub(initialOwner(b)).scanKeys({
      prefix: b.slice(0, b.indexOf("}") + 1),
      after: null,
      limit: 10,
      snapshot: null,
      withValues: true,
    });
    expect(scan.ok ? "ok" : scan.error.code).toBe("key_locked");

    expect(await coordinator.advanceKv(txnId)).toBe("committed");
    expect(await (await read(b)).text()).toBe(`${b}-new`);
    const error = await (
      await callJson("POST", "/batch/get", { keys: [a, b] })
    ).json<ErrorBody | { items: { value: string }[] }>();
    expect(
      "items" in error ? error.items.map((item) => item.value) : error,
    ).toEqual([`${a}-new`, `${b}-new`]);
  });
});

/**
 * A write's expiry is worked out when the request is parsed (the Worker
 * turns `ttl` into an absolute time), but the write can commit later: a
 * multi-slot transaction stores its writes at prepare and applies them at
 * commit, possibly much later. So a write can arrive already past its
 * expiry. Collecting its version must not let the value it replaced come
 * back.
 */
describe("a version written after its own expiry", () => {
  const t0 = 1_000_000_000_000;
  // The client asked for a 1 s time-to-live at parse time; the commit
  // landed 30 s later.
  const expiresAt = t0 + 2_000;
  const committedAt = t0 + 31_000;
  // Past the expiry plus retention, but not past the write plus retention.
  const gcAt = expiresAt + VERSION_RETENTION_MS + 10;
  const later = committedAt + VERSION_RETENTION_MS + 10;

  /**
   * Writes "old", then "new" with the early expiry. `legacy` stores the
   * expiry as given, as versions written before it was clamped were.
   */
  async function overwriteLate(legacy: boolean) {
    const shard = await freshShard();
    const key = unique("{ttl-gc}k");
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      const write = (value: string, at: number, ttl?: number) =>
        commitKeys(
          sql,
          {
            reads: [],
            writes: [
              ttl === undefined
                ? { key, value }
                : { key, value, expiresAt: ttl },
            ],
            idempotencyKey: unique("w"),
            fingerprint: value,
          },
          "transaction_conflict",
          at,
        );
      state.storage.transactionSync(() => {
        write("old", t0);
        write("new", committedAt, expiresAt);
        if (legacy) {
          sql.exec(
            "UPDATE kv_versions SET expires_at = ? WHERE key = ? AND seq = 2",
            expiresAt,
            key,
          );
        }
      });
    });
    return { shard, key };
  }

  for (const legacy of [false, true]) {
    const suffix = legacy ? " (stored before the clamp)" : "";

    it(`is not collected before the value it replaced${suffix}`, async () => {
      const { shard, key } = await overwriteLate(legacy);
      await runInDurableObject(shard, (_instance, state) => {
        const sql = state.storage.sql;
        const read = (now: number) =>
          readKeys(sql, [key], null, { now, waitForCommits: true }).items[0]
            ?.value;
        expect(read(gcAt)).toBeNull();
        state.storage.transactionSync(() =>
          collectGarbage(sql, slotOf(key), gcAt),
        );
        expect(read(gcAt)).toBeNull();
        // Once both are past retention both go, and the key stays absent.
        state.storage.transactionSync(() =>
          collectGarbage(sql, slotOf(key), later),
        );
        expect(read(later)).toBeNull();
        expect(
          sql.exec("SELECT 1 FROM kv_versions WHERE key = ?", key).toArray(),
        ).toHaveLength(0);
      });
    });

    it(`is swept no earlier than the write's own retention${suffix}`, async () => {
      const { shard, key } = await overwriteLate(legacy);
      await runInDurableObject(shard, (_instance, state) => {
        const sql = state.storage.sql;
        const slot = slotOf(key);
        expect(slotsWithExpiredKeys(sql, gcAt, 1000)).not.toContain(slot);
        expect(slotsWithExpiredKeys(sql, later, 1000)).toContain(slot);
        expect(nextExpirySweep(sql)).toBeGreaterThan(
          committedAt + VERSION_RETENTION_MS,
        );
      });
    });
  }

  it("schedules no sweep for expired keys in a slot it does not own", async () => {
    // A slot being moved keeps its rows here, but the sweep only touches
    // owned slots: counting the others would wake the alarm every second
    // for a sweep that does nothing.
    const { shard, key } = await overwriteLate(false);
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      const slot = slotOf(key);
      expect(nextExpirySweep(sql)).not.toBeNull();
      for (const moving of ["exporting", "importing", "released"]) {
        sql.exec("UPDATE slots SET state = ? WHERE slot = ?", moving, slot);
        expect(nextExpirySweep(sql)).toBeNull();
        expect(slotsWithExpiredKeys(sql, later, 1000)).not.toContain(slot);
      }
      sql.exec("UPDATE slots SET state = 'owned' WHERE slot = ?", slot);
      expect(nextExpirySweep(sql)).not.toBeNull();
      // The same for a row stored before expiries were clamped.
      sql.exec(
        "UPDATE kv_versions SET expires_at = ? WHERE key = ? AND seq = 2",
        expiresAt,
        key,
      );
      sql.exec("UPDATE slots SET state = 'exporting' WHERE slot = ?", slot);
      expect(nextExpirySweep(sql)).toBeNull();
      sql.exec("UPDATE slots SET state = 'owned' WHERE slot = ?", slot);
    });
  });

  it("keeps the expiry it was given when that is still ahead", async () => {
    const shard = await freshShard();
    const key = unique("{ttl-gc}k");
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      state.storage.transactionSync(() =>
        commitKeys(
          sql,
          {
            reads: [],
            writes: [{ key, value: "v", expiresAt: t0 + 60_000 }],
            idempotencyKey: unique("w"),
            fingerprint: "v",
          },
          "transaction_conflict",
          t0,
        ),
      );
      const item = readKeys(sql, [key], null, { now: t0, waitForCommits: true })
        .items[0];
      expect(item?.expiresAt).toBe(t0 + 60_000);
    });
  });
});

describe("prefix scans over deleted keys", () => {
  it("stop after so many keys looked at, and carry on from there", async () => {
    const shard = await freshShard();
    const tag = unique("{scan-cap}");
    const keys = Array.from({ length: 8 }, (_, index) => `${tag}:${index}`);
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      state.storage.transactionSync(() => {
        commitKeys(
          sql,
          {
            reads: [],
            writes: keys.map((key) => ({ key, value: "v" })),
            idempotencyKey: unique("w"),
            fingerprint: "put",
          },
          "transaction_conflict",
          Date.now(),
        );
        // All but the last two deleted.
        commitKeys(
          sql,
          {
            reads: [],
            writes: keys.slice(0, 6).map((key) => ({ key, value: null })),
            idempotencyKey: unique("d"),
            fingerprint: "delete",
          },
          "transaction_conflict",
          Date.now(),
        );
      });
    });
    const pages = await runInDurableObject(shard, (_instance, state) => {
      const found: { items: string[]; next: string | null }[] = [];
      let after: string | null = null;
      for (let page = 0; page < 10; page++) {
        const scanned = scanKeys(
          state.storage.sql,
          {
            prefix: `${tag}:`,
            after,
            limit: 100,
            snapshot: null,
            withValues: false,
          },
          { now: Date.now(), waitForCommits: false },
          4,
        );
        found.push({
          items: scanned.items.map((item) => item.key),
          next: scanned.next,
        });
        if (scanned.next === null) break;
        after = scanned.next;
      }
      return found;
    });
    expect(pages).toEqual([
      // Four deleted keys looked at: an empty page that goes on.
      { items: [], next: keys[3] },
      { items: [keys[6], keys[7]], next: null },
    ]);
  });
});
