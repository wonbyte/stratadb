import { evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_KEY_BYTES, MAX_VALUE_BYTES } from "../src/validation";
import { freshShard } from "./helpers";

describe("Shard key-value RPC", () => {
  it("returns null for a key that was never written", async () => {
    const shard = await freshShard();
    expect(await shard.getValue("missing")).toEqual({ ok: true, value: null });
  });

  it("reports created, then updated, and reads back the latest value", async () => {
    const shard = await freshShard();
    expect(await shard.putValue("k", "one")).toEqual({
      ok: true,
      value: "created",
    });
    expect(await shard.putValue("k", "two")).toEqual({
      ok: true,
      value: "updated",
    });
    expect(await shard.getValue("k")).toEqual({ ok: true, value: "two" });
  });

  it("stores an empty string as a real value, distinct from missing", async () => {
    const shard = await freshShard();
    await shard.putValue("empty", "");
    expect(await shard.getValue("empty")).toEqual({ ok: true, value: "" });
  });

  it("round-trips multi-byte text exactly", async () => {
    const shard = await freshShard();
    const value = "café € \u{1f600} 中文";
    await shard.putValue("unicode \u{1f511}", value);
    expect(await shard.getValue("unicode \u{1f511}")).toEqual({
      ok: true,
      value,
    });
  });

  it("deletes a key and reports whether it existed", async () => {
    const shard = await freshShard();
    await shard.putValue("k", "v");
    expect(await shard.deleteValue("k")).toEqual({ ok: true, value: true });
    expect(await shard.deleteValue("k")).toEqual({ ok: true, value: false });
    expect(await shard.getValue("k")).toEqual({ ok: true, value: null });
  });

  it("keeps keys independent", async () => {
    const shard = await freshShard();
    await shard.putValue("a", "1");
    await shard.putValue("b", "2");
    await shard.deleteValue("a");
    expect(await shard.getValue("b")).toEqual({ ok: true, value: "2" });
  });

  it("isolates data between shards", async () => {
    const first = await freshShard();
    const second = await freshShard();
    await first.putValue("k", "first");
    expect(await second.getValue("k")).toEqual({ ok: true, value: null });
  });

  it("validates on its own, without trusting the caller", async () => {
    const shard = await freshShard();
    const longKey = "k".repeat(MAX_KEY_BYTES + 1);
    const bigValue = "v".repeat(MAX_VALUE_BYTES + 1);

    const emptyKey = await shard.putValue("", "v");
    expect(emptyKey.ok === false && emptyKey.error.code).toBe(
      "invalid_request",
    );
    const tooLongKey = await shard.getValue(longKey);
    expect(tooLongKey.ok === false && tooLongKey.error.code).toBe(
      "invalid_request",
    );
    const tooBig = await shard.putValue("k", bigValue);
    expect(tooBig.ok === false && tooBig.error.code).toBe("payload_too_large");
    // The rejected write stored nothing.
    expect(await shard.getValue("k")).toEqual({ ok: true, value: null });
  });

  it("accepts a value of exactly the maximum size", async () => {
    const shard = await freshShard();
    const value = "v".repeat(MAX_VALUE_BYTES);
    expect((await shard.putValue("max", value)).ok).toBe(true);
    expect(await shard.getValue("max")).toEqual({ ok: true, value });
  });

  it("keeps data across an eviction", async () => {
    const shard = await freshShard();
    await shard.putValue("durable", "yes");
    await evictDurableObject(shard);
    expect(await shard.getValue("durable")).toEqual({ ok: true, value: "yes" });
  });

  it("resolves concurrent puts to one key to exactly one of the values", async () => {
    const shard = await freshShard();
    const values = Array.from({ length: 25 }, (_, index) => `value-${index}`);
    const outcomes = await Promise.all(
      values.map((value) => shard.putValue("contended", value)),
    );
    const created = outcomes.filter(
      (outcome) => outcome.ok && outcome.value === "created",
    );
    // Exactly one writer saw the key as new; the rest saw an update.
    expect(created).toHaveLength(1);
    const final = await shard.getValue("contended");
    expect(final.ok && values.includes(final.value ?? "")).toBe(true);
  });
});
