import { describe, expect, it } from "vitest";
import { isLinearizable, type Operation } from "./linearizability";

function write(
  value: string | null,
  invokedAt: number,
  returnedAt: number | null,
): Operation {
  return { kind: "write", value, invokedAt, returnedAt };
}

function read(
  value: string | null,
  invokedAt: number,
  returnedAt: number,
): Operation {
  return { kind: "read", value, invokedAt, returnedAt };
}

describe("isLinearizable", () => {
  it("accepts an empty history and a read of the initial absence", () => {
    expect(isLinearizable([])).toBe(true);
    expect(isLinearizable([read(null, 1, 2)])).toBe(true);
  });

  it("accepts a sequential history", () => {
    expect(
      isLinearizable([
        write("a", 1, 2),
        read("a", 3, 4),
        write("b", 5, 6),
        read("b", 7, 8),
        write(null, 9, 10),
        read(null, 11, 12),
      ]),
    ).toBe(true);
  });

  it("accepts either order for operations that overlap", () => {
    // Two writes overlap; a later read may see either one.
    for (const seen of ["a", "b"]) {
      expect(
        isLinearizable([write("a", 1, 4), write("b", 2, 3), read(seen, 5, 6)]),
      ).toBe(true);
    }
    // A read overlapping a write may see the old or the new value.
    for (const seen of [null, "a"]) {
      expect(isLinearizable([write("a", 1, 4), read(seen, 2, 3)])).toBe(true);
    }
  });

  it("rejects a stale read", () => {
    // The write of "b" completed before the read began.
    expect(
      isLinearizable([write("a", 1, 2), write("b", 3, 4), read("a", 5, 6)]),
    ).toBe(false);
  });

  it("rejects a lost write", () => {
    expect(isLinearizable([write("a", 1, 2), read(null, 3, 4)])).toBe(false);
  });

  it("rejects a value that was never written", () => {
    expect(isLinearizable([write("a", 1, 2), read("z", 3, 4)])).toBe(false);
  });

  it("rejects reads that go back in time", () => {
    // Both reads follow both writes; they cannot disagree in this order.
    expect(
      isLinearizable([
        write("a", 1, 2),
        write("b", 3, 4),
        read("b", 5, 6),
        read("a", 7, 8),
      ]),
    ).toBe(false);
  });

  it("lets a write with an unknown outcome have happened, or not", () => {
    const open = write("maybe", 1, null);
    expect(isLinearizable([open, read("maybe", 2, 3)])).toBe(true);
    expect(isLinearizable([open, read(null, 2, 3)])).toBe(true);
    // It may also take effect late, between two reads.
    expect(isLinearizable([open, read(null, 2, 3), read("maybe", 4, 5)])).toBe(
      true,
    );
    // But it cannot take effect before it was invoked.
    expect(isLinearizable([read("maybe", 1, 2), write("maybe", 3, null)])).toBe(
      false,
    );
  });

  it("rejects a history where an open write would have to apply twice", () => {
    expect(
      isLinearizable([
        write("x", 1, null),
        read("x", 2, 3),
        write("y", 4, 5),
        read("x", 6, 7),
      ]),
    ).toBe(false);
  });

  it("handles a few dozen operations", () => {
    const history: Operation[] = [];
    let time = 0;
    for (let index = 0; index < 30; index++) {
      history.push(write(`v${index}`, ++time, ++time));
      history.push(read(`v${index}`, ++time, ++time));
    }
    expect(isLinearizable(history)).toBe(true);
    history.push(read("v0", ++time, ++time));
    expect(isLinearizable(history)).toBe(false);
  });
});
