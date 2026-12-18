import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/core/digest";
import { DomainError } from "../../src/core/errors";
import { toErrorResponse } from "../../src/worker/http";
import {
  errorFields,
  errorNameFields,
  logRef,
  logRefs,
} from "../../src/core/log";
import { adminRouteNameOf } from "../../src/core/observability";
import { call, callJson, freshShard, unique } from "../support/helpers";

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

  it("matches crypto.subtle on random ids of every length up to 300", async () => {
    // A fixed seed, so a failure repeats.
    let seed = 0x2545f491;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    for (let length = 0; length <= 300; length++) {
      let id = "";
      for (let i = 0; i < length; i++) {
        // Mostly ASCII, some of two, three and four UTF-8 bytes.
        const pick = next() % 8;
        const point =
          pick < 5
            ? 0x20 + (next() % 0x5f)
            : pick === 5
              ? 0x80 + (next() % 0x700)
              : pick === 6
                ? 0x800 + (next() % 0xd000)
                : 0x10000 + (next() % 0xfffff);
        id += String.fromCodePoint(point);
      }
      expect(logRef(id), `length ${length}`).toBe(
        (await sha256Hex(id)).slice(0, 16),
      );
    }
  });
});

describe("errorNameFields", () => {
  it("keeps a platform error's name and nothing else", () => {
    const failure = new TypeError("cannot put https://cache.test/users/alice");
    expect(errorNameFields(failure)).toEqual({ errorName: "TypeError" });
    expect(errorNameFields("users/alice")).toEqual({ errorName: "string" });
  });
});

describe("errorFields", () => {
  it("logs a domain error by its code, never its client-facing message", () => {
    const key = "users/alice@example.com";
    const fields = errorFields(
      new DomainError("key_locked", `key ${key} is being written`),
    );
    expect(fields).toEqual({
      errorName: "DomainError",
      errorCode: "key_locked",
    });
    expect(JSON.stringify(fields)).not.toContain(key);
  });

  it("keeps the message and stack of any other error", () => {
    const fields = errorFields(new TypeError("boom"));
    expect(fields["errorName"]).toBe("TypeError");
    expect(fields["errorMessage"]).toBe("boom");
    expect(String(fields["errorStack"])).toContain("boom");
    expect(errorFields("plain")).toEqual({ errorMessage: "plain" });
  });

  it("logs a SyntaxError by its name alone: JSON.parse quotes its input", () => {
    const stored = '{"key":"users/alice@example.com",';
    let thrown: unknown;
    try {
      JSON.parse(stored);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SyntaxError);
    const fields = errorFields(thrown);
    expect(fields).toEqual({ errorName: "SyntaxError" });
    expect(JSON.stringify(fields)).not.toContain("alice");
  });
});

describe("toErrorResponse", () => {
  it("logs a 500 domain error without its reason", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const reason = "committed, but the leg on acct-secret-7 was lost";
      const response = toErrorResponse(
        new DomainError("transfer_not_prepared", reason),
        "req-1",
      );
      expect(response.status).toBe(500);
      const lines = spy.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes("transfer_not_prepared"))).toBe(
        true,
      );
      expect(lines.join("\n")).not.toContain("acct-secret-7");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("log lines of data operations", () => {
  function captured(run: () => Promise<void>): Promise<string> {
    const spy = vi.spyOn(console, "log");
    return run()
      .then(() => spy.mock.calls.map((call) => String(call[0])).join("\n"))
      .finally(() => spy.mockRestore());
  }

  it("names a key-value commit's idempotency key only by logRef", async () => {
    const shard = await freshShard();
    const idempotencyKey = unique("secret-txn");
    const text = await captured(async () => {
      const result = await shard.commitKeys(
        {
          reads: [],
          writes: [{ key: unique("k"), value: "v" }],
          idempotencyKey,
          fingerprint: "f",
        },
        "req-log",
      );
      expect(result.ok).toBe(true);
    });
    expect(text).toContain('"kv commit"');
    expect(text).toContain(logRef(idempotencyKey));
    expect(text).not.toContain(idempotencyKey);
  });

  it("logs a new client's scope without its prefixes", async () => {
    const prefix = unique("secret-prefix");
    const text = await captured(async () => {
      const response = await callJson("POST", "/admin/clients", {
        name: unique("logged"),
        scope: { keys: [`${prefix}/`], ledger: "none", accounts: null },
      });
      expect(response.status).toBe(201);
      await response.body?.cancel();
    });
    expect(text).toContain('"api client created"');
    expect(text).toContain('"keyPrefixes":1');
    expect(text).not.toContain(prefix);
  });

  it("logs an operator's action by its route, never a key prefix in its path", async () => {
    const prefix = `${unique("audit-secret")}:`;
    const text = await captured(async () => {
      const path = `/admin/schemas/${encodeURIComponent(prefix)}`;
      const stored = await callJson("PUT", path, { type: "object" });
      expect(stored.status, await stored.clone().text()).toBe(200);
      const deleted = await call(path, { method: "DELETE" });
      expect(deleted.status).toBeLessThan(300);
      await deleted.body?.cancel();
    });
    expect(text).toContain('"admin request"');
    expect(text).toContain('"route":"/admin/schemas/*"');
    expect(text).not.toContain("audit-secret");
  });
});

describe("adminRouteNameOf", () => {
  it("keeps the words the admin routes match, and stars every name, id and prefix", () => {
    expect(adminRouteNameOf("/admin/schemas/acct%3A")).toBe("/admin/schemas/*");
    expect(adminRouteNameOf("/admin/clients/shop/suspend")).toBe(
      "/admin/clients/*/suspend",
    );
    expect(adminRouteNameOf("/admin/shards/shard-3/promote")).toBe(
      "/admin/shards/*/promote",
    );
    expect(adminRouteNameOf("/admin/push/a/b")).toBe("/admin/push/*/*");
    expect(adminRouteNameOf("/admin/rebalance")).toBe("/admin/rebalance");
    expect(adminRouteNameOf("/admin/sagas/sg_0/retry")).toBe(
      "/admin/sagas/*/retry",
    );
  });
});
