/**
 * What a minted token may be given (src/worker/delegation.ts): never more
 * than the token minting it. The routes are in
 * test/routes/guard-rails.test.ts.
 */
import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/core/errors";
import type { ClientScope } from "../../src/worker/clients";
import {
  budgetWithin,
  narrowScope,
  scopeWithin,
  validateChildId,
} from "../../src/worker/delegation";

const PARENT: ClientScope = {
  keys: ["team/", "shared/"],
  ledger: "write",
  accounts: ["acct:"],
  readOnly: false,
};

const EVERYTHING: ClientScope = {
  keys: null,
  ledger: "system",
  accounts: null,
  readOnly: false,
};

function codeOf(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof DomainError ? error.code : "thrown";
  }
}

describe("scopeWithin", () => {
  it("accepts the same scope and anything narrower", () => {
    expect(scopeWithin(PARENT, PARENT)).toBeNull();
    expect(
      scopeWithin(
        {
          keys: ["team/a/"],
          ledger: "read",
          accounts: ["acct:x:"],
          readOnly: true,
        },
        PARENT,
      ),
    ).toBeNull();
    expect(scopeWithin(PARENT, EVERYTHING)).toBeNull();
    expect(
      scopeWithin({ ...PARENT, keys: [], accounts: [] }, PARENT),
    ).toBeNull();
  });

  it("refuses anything wider", () => {
    for (const child of [
      { ...PARENT, keys: null },
      { ...PARENT, keys: ["other/"] },
      { ...PARENT, keys: ["tea"] },
      { ...PARENT, accounts: null },
      { ...PARENT, accounts: ["ac"] },
      { ...PARENT, ledger: "system" as const },
    ]) {
      expect(scopeWithin(child, PARENT), JSON.stringify(child)).not.toBeNull();
    }
    expect(scopeWithin(PARENT, { ...PARENT, readOnly: true })).not.toBeNull();
  });
});

describe("narrowScope", () => {
  it("inherits each field left out", () => {
    expect(narrowScope(undefined, PARENT)).toEqual(PARENT);
    expect(narrowScope({ ledger: "read" }, PARENT)).toEqual({
      ...PARENT,
      ledger: "read",
    });
  });

  it("refuses a malformed scope as invalid and a wider one as forbidden", () => {
    expect(codeOf(() => narrowScope("all", PARENT))).toBe("invalid_request");
    expect(codeOf(() => narrowScope({ ledger: "owner" }, PARENT))).toBe(
      "invalid_request",
    );
    expect(codeOf(() => narrowScope({ keys: ["elsewhere/"] }, PARENT))).toBe(
      "forbidden",
    );
  });
});

describe("budgetWithin", () => {
  const BUDGET = { transferMinorPerDay: 100, writesPerHour: null };
  it("allows a budget left out, or at most the parent's figures", () => {
    expect(budgetWithin(null, BUDGET)).toBeNull();
    expect(budgetWithin(null, null)).toBeNull();
    expect(
      budgetWithin({ transferMinorPerDay: 100, writesPerHour: 5 }, BUDGET),
    ).toBeNull();
    expect(
      budgetWithin({ transferMinorPerDay: null, writesPerHour: 5 }, BUDGET),
    ).toBeNull();
  });

  it("refuses a figure over the parent's", () => {
    expect(
      budgetWithin({ transferMinorPerDay: 101, writesPerHour: null }, BUDGET),
    ).toContain("transferMinorPerDay");
  });
});

describe("validateChildId", () => {
  it("takes 16 lowercase hex digits only", () => {
    expect(validateChildId("0123456789abcdef")).toBe("0123456789abcdef");
    for (const id of ["0123456789ABCDEF", "abc", "../tokens", ""]) {
      expect(codeOf(() => validateChildId(id))).toBe("invalid_request");
    }
  });
});
