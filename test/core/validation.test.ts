import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/core/errors";
import { isUtf8, readBodyBytes } from "../../src/worker/http";
import {
  MAX_ID_BYTES,
  MAX_KEY_BYTES,
  MAX_TRANSFER_MINOR,
  MAX_VALUE_BYTES,
  utf8ByteLength,
  validateAmount,
  validateId,
  validateKey,
  validatePrefix,
  validateValue,
} from "../../src/core/validation";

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

  it("rejects a prefix with a lone surrogate, and accepts a whole pair", () => {
    for (const prefix of ["a\ud800", "\udc00"]) {
      expect(codeOf(() => validatePrefix(prefix))).toBe("invalid_request");
    }
    expect(codeOf(() => validatePrefix("a\ud83d\ude00"))).toBe("no error");
    expect(codeOf(() => validatePrefix(""))).toBe("no error");
  });

  it("rejects a key with a lone surrogate, and accepts a whole pair", () => {
    for (const key of ["a\ud800", "\udc00b", "x\udc00\ud800y"]) {
      expect(codeOf(() => validateKey(key))).toBe("invalid_request");
    }
    expect(codeOf(() => validateKey("a\ud83d\ude00"))).toBe("no error");
  });
});

describe("validateValue", () => {
  it("rejects a value with a lone surrogate, and accepts a whole pair", () => {
    for (const value of ["x\ud800y", "\udc00", "a\udc00\ud800"]) {
      expect(codeOf(() => validateValue(value))).toBe("invalid_request");
    }
    expect(codeOf(() => validateValue("a\ud83d\ude00"))).toBe("no error");
  });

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

describe("reading a request body", () => {
  function streamed(
    chunks: readonly Uint8Array[],
    headers: Record<string, string> = {},
  ): Request {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    return new Request("https://stratadb.test/", {
      method: "PUT",
      body,
      headers,
      duplex: "half",
    } as RequestInit);
  }
  const bytes = (...values: number[]) => new Uint8Array(values);

  it("joins chunks of a body of unknown length", async () => {
    const read = await readBodyBytes(
      streamed([bytes(1, 2), bytes(3), bytes(4, 5)]),
      10,
    );
    expect([...read]).toEqual([1, 2, 3, 4, 5]);
  });

  it("returns a single chunk as it is", async () => {
    const only = bytes(7, 8, 9);
    expect([...(await readBodyBytes(streamed([only]), 10))]).toEqual([7, 8, 9]);
  });

  it("refuses a body over the limit while reading it", async () => {
    await expect(
      readBodyBytes(streamed([bytes(1, 2, 3), bytes(4, 5, 6)]), 4),
    ).rejects.toMatchObject({ code: "payload_too_large" });
  });

  it("writes a body of known length into one buffer", async () => {
    const read = await readBodyBytes(
      streamed([bytes(1, 2), bytes(3, 4)], { "content-length": "4" }),
      10,
    );
    expect([...read]).toEqual([1, 2, 3, 4]);
  });

  it("copes with a body that differs from its Content-Length", async () => {
    const shorter = await readBodyBytes(
      streamed([bytes(1, 2, 3)], { "content-length": "5" }),
      10,
    );
    expect([...shorter]).toEqual([1, 2, 3]);
    const longer = await readBodyBytes(
      streamed([bytes(1, 2), bytes(3, 4)], { "content-length": "3" }),
      10,
    );
    expect([...longer]).toEqual([1, 2, 3, 4]);
  });

  it("reserves memory for what arrives, not for what Content-Length claims", async () => {
    // A client declaring 25 MiB and sending two bytes costs two bytes, not
    // a 25 MiB buffer held for the whole request.
    const read = await readBodyBytes(
      streamed([bytes(1, 2)], { "content-length": String(25 * 1024 * 1024) }),
      25 * 1024 * 1024,
    );
    expect([...read]).toEqual([1, 2]);
    expect(read.buffer.byteLength).toBe(2);
  });

  it("grows a buffer for an honest large body and ends with one exact copy", async () => {
    const mib = 1024 * 1024;
    const chunks = Array.from({ length: 6 }, (_, index) =>
      new Uint8Array(mib).fill(index + 1),
    );
    const read = await readBodyBytes(
      streamed(chunks, { "content-length": String(6 * mib) }),
      25 * mib,
    );
    expect(read.byteLength).toBe(6 * mib);
    expect(read.buffer.byteLength).toBe(6 * mib);
    for (let index = 0; index < 6; index++) {
      expect(read[index * mib]).toBe(index + 1);
      expect(read[index * mib + mib - 1]).toBe(index + 1);
    }
  });
});

describe("checking UTF-8 without decoding to one string", () => {
  const encoder = new TextEncoder();

  it("accepts text, including characters split across slices", () => {
    // 64 KiB slices: put a four-byte character across the boundary.
    const text = `${"a".repeat(64 * 1024 - 2)}\u{1F600}${"b".repeat(10)}`;
    expect(isUtf8(encoder.encode(text))).toBe(true);
    expect(isUtf8(new Uint8Array(0))).toBe(true);
  });

  it("refuses invalid bytes and a sequence cut off at the end", () => {
    expect(isUtf8(new Uint8Array([0x61, 0xff, 0x62]))).toBe(false);
    const cut = encoder.encode("ok\u{1F600}").subarray(0, 4);
    expect(isUtf8(cut)).toBe(false);
  });
});
