import { describe, expect, it } from "vitest";
import apiDoc from "../../docs/api.md?raw";
import {
  capture,
  DomainError,
  ERROR_CODES,
  unwrap,
} from "../../src/core/errors";
import { STATUS_BY_CODE } from "../../src/worker/http";

describe("capture", () => {
  it("wraps a returned value", () => {
    expect(capture(() => 7)).toEqual({ ok: true, value: 7 });
  });

  it("turns a DomainError into plain, cloneable data", () => {
    const result = capture(() => {
      throw new DomainError("insufficient_funds", "not enough");
    });
    expect(result).toEqual({
      ok: false,
      error: { code: "insufficient_funds", reason: "not enough" },
    });
    expect(structuredClone(result)).toEqual(result);
  });

  it("rethrows anything that is not a DomainError", () => {
    const bug = new TypeError("bug");
    expect(() =>
      capture(() => {
        throw bug;
      }),
    ).toThrow(bug);
  });
});

describe("unwrap", () => {
  it("returns the value of a success", () => {
    expect(unwrap({ ok: true, value: "x" })).toBe("x");
  });

  it("rethrows a failure as a DomainError with the same code", () => {
    try {
      unwrap({ ok: false, error: { code: "not_found", reason: "gone" } });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe("not_found");
      expect((error as DomainError).message).toBe("gone");
    }
  });
});

describe("every error code", () => {
  // The "Errors" section of the API reference: its table, and the
  // sentence naming the internal codes.
  const errorsSection = apiDoc.slice(apiDoc.indexOf("\n## Errors"));

  it.each(ERROR_CODES)(
    "%s has an HTTP status and a place in docs/api.md",
    (code) => {
      expect(STATUS_BY_CODE[code]).toEqual(expect.any(Number));
      expect(errorsSection).toContain(`\`${code}\``);
    },
  );

  it("maps no code that does not exist", () => {
    expect(new Set(Object.keys(STATUS_BY_CODE))).toEqual(new Set(ERROR_CODES));
  });
});
