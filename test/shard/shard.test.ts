import { evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_KEY_BYTES, MAX_VALUE_BYTES } from "../../src/core/validation";
import { del, freshShard, get, put } from "../support/helpers";

describe("Shard key-value RPC", () => {
  it("returns null for a key that was never written", async () => {
    const shard = await freshShard();
    expect(await get(shard, "missing")).toEqual({ ok: true, value: null });
  });

  it("reports created, then updated, and reads back the latest value", async () => {
    const shard = await freshShard();
    expect(await put(shard, "k", "one")).toEqual({
      ok: true,
      value: "created",
    });
    expect(await put(shard, "k", "two")).toEqual({
      ok: true,
      value: "updated",
    });
    expect(await get(shard, "k")).toEqual({ ok: true, value: "two" });
  });

  it("stores an empty string as a real value, distinct from missing", async () => {
    const shard = await freshShard();
    await put(shard, "empty", "");
    expect(await get(shard, "empty")).toEqual({ ok: true, value: "" });
  });

  it("round-trips multi-byte text exactly", async () => {
    const shard = await freshShard();
    const value = "café € \u{1f600} 中文";
    await put(shard, "unicode \u{1f511}", value);
    expect(await get(shard, "unicode \u{1f511}")).toEqual({
      ok: true,
      value,
    });
  });

  it("deletes a key and reports whether it existed", async () => {
    const shard = await freshShard();
    await put(shard, "k", "v");
    expect(await del(shard, "k")).toEqual({ ok: true, value: true });
    expect(await del(shard, "k")).toEqual({ ok: true, value: false });
    expect(await get(shard, "k")).toEqual({ ok: true, value: null });
  });

  it("keeps keys independent", async () => {
    const shard = await freshShard();
    await put(shard, "a", "1");
    await put(shard, "b", "2");
    await del(shard, "a");
    expect(await get(shard, "b")).toEqual({ ok: true, value: "2" });
  });

  it("isolates data between shards", async () => {
    const first = await freshShard();
    const second = await freshShard();
    await put(first, "k", "first");
    expect(await get(second, "k")).toEqual({ ok: true, value: null });
  });

  it("validates on its own, without trusting the caller", async () => {
    const shard = await freshShard();
    const longKey = "k".repeat(MAX_KEY_BYTES + 1);
    const bigValue = "v".repeat(MAX_VALUE_BYTES + 1);

    const emptyKey = await put(shard, "", "v");
    expect(emptyKey.ok === false && emptyKey.error.code).toBe(
      "invalid_request",
    );
    const tooLongKey = await get(shard, longKey);
    expect(tooLongKey.ok === false && tooLongKey.error.code).toBe(
      "invalid_request",
    );
    const tooBig = await put(shard, "k", bigValue);
    expect(tooBig.ok === false && tooBig.error.code).toBe("payload_too_large");
    // The rejected write stored nothing.
    expect(await get(shard, "k")).toEqual({ ok: true, value: null });
  });

  it("accepts a value of exactly the maximum size", async () => {
    const shard = await freshShard();
    const value = "v".repeat(MAX_VALUE_BYTES);
    expect((await put(shard, "max", value)).ok).toBe(true);
    expect(await get(shard, "max")).toEqual({ ok: true, value });
  });

  it("keeps data across an eviction", async () => {
    const shard = await freshShard();
    await put(shard, "durable", "yes");
    await evictDurableObject(shard);
    expect(await get(shard, "durable")).toEqual({ ok: true, value: "yes" });
  });

  it("resolves concurrent puts to one key to exactly one of the values", async () => {
    const shard = await freshShard();
    const values = Array.from({ length: 25 }, (_, index) => `value-${index}`);
    const outcomes = await Promise.all(
      values.map((value) => put(shard, "contended", value)),
    );
    const created = outcomes.filter(
      (outcome) => outcome.ok && outcome.value === "created",
    );
    // Exactly one writer saw the key as new; the rest saw an update.
    expect(created).toHaveLength(1);
    const final = await get(shard, "contended");
    expect(final.ok && values.includes(final.value ?? "")).toBe(true);
  });
});
