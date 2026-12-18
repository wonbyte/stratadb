import { describe, expect, it } from "vitest";
import {
  recoveryDueAt,
  backoffDelayMs,
  OverloadedError,
  RetriesExhaustedError,
  withRetry,
  type RetryPolicy,
} from "../../src/core/retry";

/** A policy that records its sleeps instead of waiting. */
function recordingPolicy(random = 0.5): {
  policy: RetryPolicy;
  sleeps: number[];
} {
  const sleeps: number[] = [];
  const policy: RetryPolicy = {
    maxAttempts: 4,
    baseDelayMs: 100,
    maxDelayMs: 300,
    sleep: (delayMs) => {
      sleeps.push(delayMs);
      return Promise.resolve();
    },
    random: () => random,
  };
  return { policy, sleeps };
}

/** Builds an error flagged the way the Durable Object runtime flags them. */
function flagged(flags: { retryable?: boolean; overloaded?: boolean }): Error {
  return Object.assign(new Error("stub failure"), flags);
}

/** Awaits a promise that must reject and returns the rejection. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("withRetry", () => {
  it("returns the first success without sleeping", async () => {
    const { policy, sleeps } = recordingPolicy();
    expect(await withRetry(() => Promise.resolve("ok"), policy)).toBe("ok");
    expect(sleeps).toEqual([]);
  });

  it("retries retryable errors and passes the attempt number", async () => {
    const { policy, sleeps } = recordingPolicy();
    const attempts: number[] = [];
    const result = await withRetry((attempt) => {
      attempts.push(attempt);
      return attempt < 3
        ? Promise.reject(flagged({ retryable: true }))
        : Promise.resolve("done");
    }, policy);
    expect(result).toBe("done");
    expect(attempts).toEqual([1, 2, 3]);
    // random() = 0.5 of the windows 100 and 200.
    expect(sleeps).toEqual([50, 100]);
  });

  it("gives up after maxAttempts with the last error as cause", async () => {
    const { policy, sleeps } = recordingPolicy();
    const last = flagged({ retryable: true });
    let calls = 0;
    const error = await rejection(
      withRetry(() => {
        calls += 1;
        return Promise.reject(last);
      }, policy),
    );
    expect(error).toBeInstanceOf(RetriesExhaustedError);
    expect((error as RetriesExhaustedError).attempts).toBe(4);
    expect((error as RetriesExhaustedError).cause).toBe(last);
    expect(calls).toBe(4);
    expect(sleeps).toHaveLength(3);
  });

  it("never retries an overloaded error, even if also retryable", async () => {
    const { policy, sleeps } = recordingPolicy();
    let calls = 0;
    const error = await rejection(
      withRetry(() => {
        calls += 1;
        return Promise.reject(flagged({ retryable: true, overloaded: true }));
      }, policy),
    );
    expect(error).toBeInstanceOf(OverloadedError);
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("rethrows an unflagged error unchanged, without retrying", async () => {
    const { policy } = recordingPolicy();
    const bug = new TypeError("bug");
    let calls = 0;
    const error = await rejection(
      withRetry(() => {
        calls += 1;
        return Promise.reject(bug);
      }, policy),
    );
    expect(error).toBe(bug);
    expect(calls).toBe(1);
  });

  it("does not treat non-object rejections as retryable", async () => {
    const { policy } = recordingPolicy();
    expect(
      await rejection(withRetry(() => Promise.reject("text"), policy)),
    ).toBe("text");
  });
});

describe("backoffDelayMs", () => {
  it("doubles the window per failure and caps it", () => {
    const { policy } = recordingPolicy(0.999);
    expect(backoffDelayMs(1, policy)).toBe(99);
    expect(backoffDelayMs(2, policy)).toBe(199);
    expect(backoffDelayMs(3, policy)).toBe(299);
    expect(backoffDelayMs(10, policy)).toBe(299);
  });

  it("can be zero (full jitter)", () => {
    const { policy } = recordingPolicy(0);
    expect(backoffDelayMs(3, policy)).toBe(0);
  });
});

describe("recoveryDueAt", () => {
  it("waits the base at least, even when the jitter draws zero", () => {
    expect(recoveryDueAt(1_000, 1, 5_000, 60_000, () => 0)).toBe(6_000);
    expect(recoveryDueAt(1_000, 9, 5_000, 60_000, () => 0)).toBe(6_000);
  });

  it("adds full jitter over the exponential window, up to its cap", () => {
    const top = () => 0.999_999;
    expect(recoveryDueAt(0, 1, 5_000, 60_000, top)).toBe(5_000 + 4_999);
    expect(recoveryDueAt(0, 3, 5_000, 60_000, top)).toBe(5_000 + 19_999);
    expect(recoveryDueAt(0, 20, 5_000, 60_000, top)).toBe(5_000 + 59_999);
  });
});
