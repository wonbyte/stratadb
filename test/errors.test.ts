import { describe, expect, it } from "vitest";
import { capture, DomainError, unwrap } from "../src/errors";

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
