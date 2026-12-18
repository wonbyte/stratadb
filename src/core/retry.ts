/**
 * The one place that decides whether a failed Durable Object call is retried.
 *
 * A call to another object can succeed, fail, or end in an unknown state (the
 * request may or may not have been applied before the connection broke).
 * Retrying is only safe because every mutating operation in this system is
 * idempotent or carries an idempotency key. Callers must not route a
 * non-idempotent operation through this module.
 *
 * Platform contract (Durable Objects error handling docs):
 *  - an exception with `.retryable === true` is transient: retry with
 *    exponential backoff;
 *  - an exception with `.overloaded === true` must NOT be retried, because
 *    retrying makes the overload worse;
 *  - after any exception the stub may be broken, so each attempt must use a
 *    newly created stub.
 */

/** Tuning for {@link withRetry}. */
export interface RetryPolicy {
  /** Total number of attempts, including the first one. */
  readonly maxAttempts: number;
  /** Upper bound of the first backoff delay, in milliseconds. */
  readonly baseDelayMs: number;
  /** Cap for any single backoff delay, in milliseconds. */
  readonly maxDelayMs: number;
  /** Waits for the given time. Injectable so tests do not really sleep. */
  readonly sleep: (delayMs: number) => Promise<void>;
  /** Returns a number in [0, 1). Injectable so tests are deterministic. */
  readonly random: () => number;
}

/** Attempts made before giving up on a transient failure. */
const DEFAULT_MAX_ATTEMPTS = 4;
/** First backoff window, in milliseconds. */
const DEFAULT_BASE_DELAY_MS = 50;
/** Largest backoff window, in milliseconds. */
const DEFAULT_MAX_DELAY_MS = 1_000;

/** The policy used for Worker to Durable Object calls. */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
  baseDelayMs: DEFAULT_BASE_DELAY_MS,
  maxDelayMs: DEFAULT_MAX_DELAY_MS,
  sleep: (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
  // Looked up on each call, not captured: the cluster simulation
  // (test/sim/world.ts) replaces Math.random with its seed's stream.
  random: () => Math.random(),
};

/**
 * The target object reported that it is overloaded. Not retried; the Worker
 * answers 503 with a Retry-After header so that clients back off.
 */
export class OverloadedError extends Error {
  constructor(cause: unknown) {
    super("the target object is overloaded", { cause });
    this.name = "OverloadedError";
  }
}

/**
 * Every attempt failed with a transient error. The outcome of the operation
 * is unknown: it may have been applied. Clients retry with the same
 * idempotency key.
 */
export class RetriesExhaustedError extends Error {
  /** How many attempts were made. */
  readonly attempts: number;

  constructor(attempts: number, cause: unknown) {
    super(`gave up after ${attempts} attempts`, { cause });
    this.name = "RetriesExhaustedError";
    this.attempts = attempts;
  }
}

/** Reads a boolean flag the runtime attaches to Durable Object exceptions. */
function hasFlag(error: unknown, flag: "retryable" | "overloaded"): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Record<string, unknown>)[flag] === true
  );
}

/**
 * Computes the delay before the next attempt using "full jitter": a uniform
 * random time between zero and the exponential window. Jitter spreads out
 * clients that failed at the same moment so they do not retry in lockstep.
 *
 * @param failedAttempts how many attempts have failed so far (1 or more).
 */
export function backoffDelayMs(
  failedAttempts: number,
  policy: RetryPolicy,
): number {
  const window = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * 2 ** (failedAttempts - 1),
  );
  return Math.floor(policy.random() * window);
}

/**
 * When a coordinator's recovery of a record (a transfer, a multi-slot
 * commit, a change set's apply, a saga's step) runs next, after
 * `attempts` failed ones: `baseMs` from `now` at least, then full jitter
 * over the exponential window (`backoffDelayMs`, up to `maxMs`). The
 * floor keeps a draw of zero from retrying at once, in a loop with the
 * alarm. A duration, never an order (AGENTS.md: the clock orders
 * nothing).
 */
export function recoveryDueAt(
  now: number,
  attempts: number,
  baseMs: number,
  maxMs: number,
  random: () => number = DEFAULT_RETRY_POLICY.random,
): number {
  return (
    now +
    baseMs +
    backoffDelayMs(attempts, {
      ...DEFAULT_RETRY_POLICY,
      baseDelayMs: baseMs,
      maxDelayMs: maxMs,
      random,
    })
  );
}

/**
 * Runs an IDEMPOTENT operation, retrying transient failures.
 *
 * `operation` receives the 1-based attempt number and must build a fresh
 * stub on every call (see the module comment).
 *
 * @throws OverloadedError when the target is overloaded (never retried).
 * @throws RetriesExhaustedError when all attempts failed transiently.
 * @throws the original error when it is not marked retryable.
 */
export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      // Overload is checked first: an overloaded error can also be flagged
      // retryable, and the "do not retry" rule wins.
      if (hasFlag(error, "overloaded")) {
        throw new OverloadedError(error);
      }
      if (!hasFlag(error, "retryable")) {
        throw error;
      }
      if (attempt >= policy.maxAttempts) {
        throw new RetriesExhaustedError(attempt, error);
      }
      await policy.sleep(backoffDelayMs(attempt, policy));
    }
  }
}
