/**
 * What a minted token may be given (src/worker/delegation.ts): never more
 * than the token minting it. The routes are in
 * test/routes/guard-rails.test.ts.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { budgetFor, budgetName } from "../../src/budget/budget";
import { DomainError } from "../../src/core/errors";
import { clientByName, type ClientScope } from "../../src/worker/clients";
import {
  budgetWithin,
  childrenOfRecord,
  listChildren,
  MAX_CHILDREN,
  mintChild,
  narrowScope,
  scopeWithin,
  validateChildId,
} from "../../src/worker/delegation";
import { runtimeNow } from "../support/clock";
import {
  callAnonymous,
  callJson,
  envWith,
  present,
  unique,
} from "../support/helpers";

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

describe("minting under a long scope", () => {
  /** 20 prefixes: more than KV metadata holds. */
  const LONG: ClientScope = {
    keys: Array.from({ length: 20 }, (_, i) => `{t-${i}}:${"p".repeat(50)}:`),
    ledger: "none",
    accounts: null,
    readOnly: false,
  };

  async function minter(): Promise<{ name: string; token: string }> {
    const name = unique("mint").toLowerCase();
    const made = await callJson("POST", "/admin/clients", {
      name,
      scope: { keys: LONG.keys },
      policy: { delegation: true },
    });
    expect(made.status, await made.clone().text()).toBe(201);
    return { name, token: (await made.json<{ token: string }>()).token };
  }

  const as = (token: string, method: string, path: string, body?: unknown) =>
    callAnonymous(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("mints, lists with the whole scope, and revokes", async () => {
    const { name, token } = await minter();
    const minted = await as(token, "POST", "/tokens", { label: "long" });
    expect(minted.status, await minted.clone().text()).toBe(201);
    const child = await minted.json<{ id: string; token: string }>();
    const narrow = await as(token, "POST", "/tokens", {
      label: "narrow",
      scope: { keys: [LONG.keys?.[0]] },
    });
    expect(narrow.status).toBe(201);
    await narrow.body?.cancel();

    const listed = await as(token, "GET", "/tokens");
    const { tokens } = await listed.json<{
      tokens: { label: string; scope: ClientScope }[];
    }>();
    expect(tokens.map(({ label, scope }) => [label, scope.keys])).toEqual([
      ["long", LONG.keys],
      ["narrow", [LONG.keys?.[0]]],
    ]);
    const record = present(await clientByName(env, name), "the client");
    expect(
      (await childrenOfRecord(env, name, record)).map(({ scope }) => scope),
    ).toEqual([LONG, { ...LONG, keys: [LONG.keys?.[0]] }]);

    const key = `${LONG.keys?.[0]}k`;
    const read = await as(child.token, "GET", `/kv/${encodeURIComponent(key)}`);
    expect(read.status).toBe(404);
    await read.body?.cancel();
    const revoked = await as(token, "DELETE", `/tokens/${child.id}`);
    expect(revoked.status).toBeLessThan(300);
    await revoked.body?.cancel();
    expect(await listChildren(env, name)).toHaveLength(1);
  });

  /** Mints with a CONFIG whose put fails as `message`; the places left. */
  async function placesAfter(message: string): Promise<number> {
    const { name } = await minter();
    const record = present(await clientByName(env, name), "the client");
    const CONFIG = new Proxy(env.CONFIG, {
      get(target, property) {
        if (property === "put") {
          return () => Promise.reject(new Error(message));
        }
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(mintChild(envWith({ CONFIG }), record, {})).rejects.toThrow(
      message,
    );
    // Every other place is still free, and the failed mint's only if it
    // gave it back.
    const now = runtimeNow();
    let taken = 0;
    for (let i = 0; i < MAX_CHILDREN; i++) {
      const placed = await budgetFor(env, budgetName(name)).mintPlace({
        id: `place-${i}`,
        expiresAt: now + 60_000,
        max: MAX_CHILDREN,
        now,
      });
      taken += placed ? 1 : 0;
    }
    return taken;
  }

  it("gives the place back when KV refused the record, not when it may be stored", async () => {
    expect(await placesAfter("KV PUT failed: 413 too long")).toBe(MAX_CHILDREN);
    for (const unknown of [
      "KV PUT failed: 500 Internal Server Error",
      "Network connection lost.",
    ]) {
      expect(await placesAfter(unknown), unknown).toBe(MAX_CHILDREN - 1);
    }
  });
});
