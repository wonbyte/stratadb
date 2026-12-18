import { describe, expect, it } from "vitest";
import apiDoc from "../../docs/api.md?raw";
import {
  capture,
  DomainError,
  ERROR_CODES,
  unwrap,
} from "../../src/core/errors";
import {
  ERROR_GUIDANCE,
  errorResponse,
  STATUS_BY_CODE,
  toErrorResponse,
} from "../../src/worker/http";
import { RetriesExhaustedError } from "../../src/core/retry";
import { callAnonymous, type ErrorBody } from "../support/helpers";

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

describe("retryable and hint", () => {
  const errorsSection = apiDoc.slice(apiDoc.indexOf("\n## Errors"));

  /** The docs/api.md "Errors" row of a code, as its cells. */
  function docRow(code: string): string[] | undefined {
    const line = errorsSection
      .split("\n")
      .find((row) => row.startsWith(`| \`${code}\` `));
    return line
      ?.split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
  }

  it.each(ERROR_CODES)(
    "%s has a retryable and a hint, as documented",
    (code) => {
      const { retryable, hint } = ERROR_GUIDANCE[code];
      expect(typeof retryable).toBe("boolean");
      // One short sentence.
      expect(hint).toMatch(/^[A-Z].*\.$/);
      expect(hint.length).toBeLessThanOrEqual(140);
      const row = docRow(code);
      expect(row, code).toBeDefined();
      expect(row?.[1]).toBe(String(STATUS_BY_CODE[code]));
      expect(row?.[4]).toBe(`\`${retryable}\``);
      expect(row?.[5]).toBe(hint);
    },
  );

  it("is never retryable for a request that must change first", () => {
    for (const code of [
      "invalid_request",
      "unauthorized",
      "forbidden",
      "not_found",
      "account_not_found",
      "method_not_allowed",
      "payload_too_large",
      "idempotency_conflict",
      "precondition_failed",
      "transaction_conflict",
      "insufficient_funds",
      "keys_not_colocated",
      "snapshot_expired",
      "cursor_expired",
      "misconfigured",
    ] as const) {
      expect(ERROR_GUIDANCE[code].retryable, code).toBe(false);
    }
    for (const code of [
      "rate_limited",
      "unavailable",
      "overloaded",
      "read_only",
      "key_locked",
      "stale_map",
      "slot_migrating",
      "transfer_in_progress",
    ] as const) {
      expect(ERROR_GUIDANCE[code].retryable, code).toBe(true);
    }
    // Every 4xx but 429 needs a change; every retryable 4xx is a 429.
    for (const code of ERROR_CODES) {
      const status = STATUS_BY_CODE[code];
      if (status >= 400 && status < 500 && status !== 429) {
        // Waits for something else to change: another job, a lease's
        // expiry, workers acking a full queue.
        const later = [
          "rebalance_in_progress",
          "snapshot_in_progress",
          "lease_held",
          "queue_full",
        ];
        expect(ERROR_GUIDANCE[code].retryable, code).toBe(later.includes(code));
      }
    }
  });

  it("puts them in every error body, beside the fields that were there", async () => {
    const response = errorResponse("forbidden", "no", "req-1");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "forbidden",
      reason: "no",
      requestId: "req-1",
      retryable: false,
      hint: ERROR_GUIDANCE.forbidden.hint,
    });
    const exhausted = toErrorResponse(
      new RetriesExhaustedError(3, new Error("gone")),
      "req-2",
    );
    expect(await exhausted.json()).toMatchObject({
      error: "unavailable",
      retryable: true,
      hint: ERROR_GUIDANCE.unavailable.hint,
    });
    const bug = toErrorResponse(new TypeError("bug"), "req-3");
    expect(await bug.json()).toMatchObject({ error: "internal" });
  });

  it("answers them through the Worker", async () => {
    const response = await callAnonymous("/kv/some-key");
    expect(response.status).toBe(401);
    const body = await response.json<ErrorBody>();
    expect(body).toMatchObject({
      error: "unauthorized",
      retryable: false,
      hint: ERROR_GUIDANCE.unauthorized.hint,
    });
  });
});
