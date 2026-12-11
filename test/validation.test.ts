import { describe, expect, it } from "vitest";
import { DomainError } from "../src/errors";
import {
  MAX_ID_BYTES,
  MAX_KEY_BYTES,
  MAX_TRANSFER_MINOR,
  MAX_VALUE_BYTES,
  utf8ByteLength,
  validateAmount,
  validateId,
  validateKey,
  validateValue,
} from "../src/validation";

/** Runs `action` and returns the code of the DomainError it throws. */
function codeOf(action: () => void): string {
  try {
    action();
  } catch (error) {
    if (error instanceof DomainError) {
      return error.code;
    }
    throw error;
  }
  return "no error";
}

describe("utf8ByteLength", () => {
  it("counts bytes, not UTF-16 code units", () => {
    expect(utf8ByteLength("abc")).toBe(3);
    expect(utf8ByteLength("é")).toBe(2);
    expect(utf8ByteLength("€")).toBe(3);
    expect(utf8ByteLength("\u{1f600}")).toBe(4);
  });
});

describe("validateKey", () => {
  it("accepts a key of exactly the maximum size", () => {
    expect(codeOf(() => validateKey("k".repeat(MAX_KEY_BYTES)))).toBe(
      "no error",
    );
  });

  it("rejects an empty key", () => {
    expect(codeOf(() => validateKey(""))).toBe("invalid_request");
  });

  it("rejects a key one byte over the maximum", () => {
    expect(codeOf(() => validateKey("k".repeat(MAX_KEY_BYTES + 1)))).toBe(
      "invalid_request",
    );
  });

  it("measures multi-byte keys in bytes", () => {
    // 3 bytes per character: fits by string length, not by byte length.
    const key = "€".repeat(MAX_KEY_BYTES / 2);
    expect(key.length).toBeLessThan(MAX_KEY_BYTES);
    expect(codeOf(() => validateKey(key))).toBe("invalid_request");
  });
});

describe("validateValue", () => {
  it("accepts an empty value and a value of the maximum size", () => {
    expect(codeOf(() => validateValue(""))).toBe("no error");
    expect(codeOf(() => validateValue("v".repeat(MAX_VALUE_BYTES)))).toBe(
      "no error",
    );
  });

  it("rejects a value one byte over the maximum", () => {
    expect(codeOf(() => validateValue("v".repeat(MAX_VALUE_BYTES + 1)))).toBe(
      "payload_too_large",
    );
  });
});

describe("validateId", () => {
  it("accepts the allowed alphabet", () => {
    expect(codeOf(() => validateId("Acct_1.sub:x@y-z", "id"))).toBe("no error");
    expect(codeOf(() => validateId("a".repeat(MAX_ID_BYTES), "id"))).toBe(
      "no error",
    );
  });

  it.each([
    ["empty", ""],
    ["too long", "a".repeat(MAX_ID_BYTES + 1)],
    ["space", "a b"],
    ["slash", "a/b"],
    ["a dot segment", "."],
    ["a dot-dot segment", ".."],
    ["non-ASCII", "café"],
    ["not a string", 42],
    ["undefined", undefined],
  ])("rejects %s", (_label, id) => {
    expect(codeOf(() => validateId(id, "id"))).toBe("invalid_request");
  });
});

describe("validateAmount", () => {
  it("accepts 1 and the maximum", () => {
    expect(codeOf(() => validateAmount(1))).toBe("no error");
    expect(codeOf(() => validateAmount(MAX_TRANSFER_MINOR))).toBe("no error");
  });

  it.each([
    ["zero", 0],
    ["negative", -5],
    ["fraction", 1.5],
    ["over the maximum", MAX_TRANSFER_MINOR + 1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["numeric string", "100"],
    ["null", null],
  ])("rejects %s", (_label, amount) => {
    expect(codeOf(() => validateAmount(amount))).toBe("invalid_request");
  });
});
