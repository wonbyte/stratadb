/**
 * The error model shared by the Worker and the Durable Objects.
 *
 * Why a result type instead of thrown exceptions across RPC: a remote call
 * has three outcomes -- success, a definite domain failure ("insufficient
 * funds"), and an infrastructure failure whose outcome is unknown (the
 * object was evicted, the network dropped). Exceptions that cross a Durable
 * Object RPC boundary lose their custom properties, so a thrown domain error
 * would be indistinguishable from an infrastructure error. Returning domain
 * failures as plain data keeps the two apart: anything that still throws out
 * of a stub call is infrastructure and goes through the retry policy.
 */

/** Every domain error code the system can report. Mapped to HTTP in http.ts. */
export const ERROR_CODES = [
  "invalid_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "method_not_allowed",
  "payload_too_large",
  "account_not_found",
  "account_conflict",
  "insufficient_funds",
  "balance_limit_exceeded",
  "idempotency_conflict",
  "precondition_failed",
  "transaction_conflict",
  "key_locked",
  "transaction_not_prepared",
  "keys_not_colocated",
  "snapshot_expired",
  "cursor_expired",
  "transfer_in_progress",
  "transfer_not_prepared",
  "rebalance_in_progress",
  "stale_map",
  "slot_migrating",
  "slot_state_conflict",
  "rate_limited",
  "read_only",
  "backup_incomplete",
  "snapshot_in_progress",
  "restore_target_not_empty",
  "client_exists",
  "promotion_refused",
  "lease_held",
  "lease_lost",
  "claim_lost",
  "queue_full",
  "budget_exceeded",
  "approval_refused",
  "client_suspended",
  "changeset_required",
  "schema_violation",
  "branch_not_found",
  "branch_closed",
  "branch_full",
  "search_unavailable",
  "overloaded",
  "unavailable",
  "misconfigured",
  "internal",
] as const;

/** A stable, machine-readable error identifier. */
export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * A domain failure as plain data. This is what travels over RPC, so it must
 * stay structured-cloneable: no class instances, no functions.
 */
export interface Failure {
  readonly code: ErrorCode;
  /** Human-readable explanation. Safe to show to API clients. */
  readonly reason: string;
}

/** The outcome of an operation that can fail for domain reasons. */
export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: Failure };

/**
 * A domain error raised inside one isolate. Thrown to unwind the call stack
 * (and to roll back a `transactionSync`), then converted to a {@link Failure}
 * at the RPC boundary by {@link capture}, or to an HTTP response by the
 * Worker.
 */
export class DomainError extends Error {
  /** The machine-readable code for this failure. */
  readonly code: ErrorCode;
  /**
   * Fields the error body carries besides the standard ones (an undo's
   * keys that changed, say), built by the Worker from what the request
   * named and the data it may read. Never sent over RPC, never logged.
   */
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: ErrorCode,
    reason: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(reason);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

/**
 * A domain error that knows when sending the request again can succeed
 * (a budget's window resets then): the response's Retry-After, in
 * seconds, instead of the default. Stays in this isolate: a Failure that
 * crosses RPC carries only its code and reason.
 */
export class RetryLaterError extends DomainError {
  readonly retryAfterSeconds: number;

  constructor(code: ErrorCode, reason: string, retryAfterSeconds: number) {
    super(code, reason);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Runs `operation` and converts a thrown {@link DomainError} into a failed
 * {@link Result}. Any other exception is a bug or an infrastructure fault and
 * is rethrown untouched so that it is never mistaken for a domain outcome.
 */
export function capture<T>(operation: () => T): Result<T> {
  try {
    return { ok: true, value: operation() };
  } catch (error) {
    if (error instanceof DomainError) {
      return { ok: false, error: { code: error.code, reason: error.message } };
    }
    throw error;
  }
}

/**
 * Returns the value of a successful {@link Result} or rethrows the failure as
 * a {@link DomainError} in the calling isolate.
 */
export function unwrap<T>(result: Result<T>): T {
  if (result.ok) {
    return result.value;
  }
  throw new DomainError(result.error.code, result.error.reason);
}

/**
 * Whether a Durable Object call failed because the object runs code that
 * lacks the method: an older version, during a rolling deploy.
 */
export function isMissingMethod(error: unknown): boolean {
  return (
    error instanceof Error &&
    /RPC receiver does not implement/.test(error.message)
  );
}
