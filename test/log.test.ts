import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/digest";
import { logRef, logRefs } from "../src/log";

describe("logRef", () => {
  it("is the first 16 hex digits of the SHA-256 of the id", async () => {
    const ids = [
      "",
      "a",
      "abc",
      "acct:42",
      "shop:order-1.0f8a2b4c-1d2e-4f3a-9b8c-7d6e5f4a3b2c",
      "x".repeat(55),
      "x".repeat(56),
      "x".repeat(64),
      "y".repeat(128),
      "z".repeat(1000),
      "€ and \u{1f600}",
    ];
    for (const id of ids) {
      expect(logRef(id), id).toBe((await sha256Hex(id)).slice(0, 16));
    }
    // FIPS 180-4's own example.
    expect(logRef("abc")).toBe("ba7816bf8f01cfea");
    expect(logRefs(["a", "abc"])).toEqual([logRef("a"), logRef("abc")]);
  });
});
