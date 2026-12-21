/**
 * What a saga is (sagas.ts runs them): the plan an agent hands over
 * (src/routes/sagas.ts parses and checks it), the submission a
 * coordinator records, the states a saga and its steps pass through, the
 * views the API shows, its limits, and the ids and pool key that name the
 * coordinator keeping it. Types and constants only, besides the id and
 * state helpers.
 */

import { pooledIdPattern, validatePooledId } from "../core/ids";
import type { Failure, Result } from "../core/errors";
import type { RecordedCredential } from "../core/credentials";
import { CLIENT_KEY_RETENTION_MS } from "../kv/kv";
import type { TransferOutcome, TransferRequest } from "../ledger/ledger";
import type { GateFacts } from "./gate";

/** Sagas of one client not yet ended (running, compensating, stuck). */
export const MAX_OPEN_SAGAS_PER_CLIENT = 16;

export {
  DEFAULT_SAGA_TTL_SECONDS,
  MAX_SAGA_STEPS,
  MAX_SAGA_TTL_SECONDS,
  MIN_SAGA_TTL_SECONDS,
} from "../core/limits";

/** How long an ended saga's record is kept. */
export const SAGA_RETENTION_MS = 24 * 60 * 60 * 1_000;

/**
 * Failures of one step (an unknown outcome) or of one compensation (any)
 * before the saga is stuck for an operator.
 */
export const MAX_SAGA_ATTEMPTS = 8;

/**
 * Times a key-value step is planned again after one of the keys it would
 * restore moved between its read and its commit, before it fails.
 */
export const MAX_CONFLICT_RETRIES = 3;

/**
 * The most a restore step's stored request may take (its writes and the
 * values it overwrites, as JSON): with the step's plan (the request body,
 * 256 KiB at most) and its compensation (the same values again) the row
 * stays under the 2 MB a SQLite row may hold.
 */
export const MAX_STEP_RECORD_BYTES = 640 * 1024;

/** How soon a saga waiting for a resume or an approval looks again. */
export const SAGA_WAIT_MS = 60_000;
/**
 * How long a run that drives a saga holds it: the alarm, due meanwhile,
 * finds it driven and looks again this much later, instead of firing
 * again at once.
 */
export const SAGA_LEASE_MS = 30_000;

/**
 * How long after a key-value request was first sent it may still be sent
 * again: an hour short of how long a shard keeps the record of its
 * idempotency key (CLIENT_KEY_RETENTION_MS, which multi-slot commits'
 * records outlast). A resend later than that could find the record gone
 * and apply the request a second time, so the saga is stuck instead
 * (`stuckReason: "in_doubt"`) and an operator decides. Based on the
 * retention itself, so code that purges at a day stays safe after a
 * rollback. Transfers have no such limit: a ledger keeps every transfer
 * id it applied.
 */
export const SAGA_RESEND_LIMIT_MS = CLIENT_KEY_RETENTION_MS - 60 * 60 * 1_000;

/** A saga id: the pool object's index, then 24 random hex digits. */
export const SAGA_ID_PATTERN = pooledIdPattern("sg");

/**
 * A version a condition names: a version number, null for "absent", or
 * `{ step }`: the version that earlier step left on the key (read your
 * step).
 */
export type VersionRef = number | null | { readonly step: number };

/** A condition of a key-value step: the key is at that version. */
export interface SagaRead {
  readonly key: string;
  readonly version: VersionRef;
}

/** A write of a key-value step; a null value deletes the key. */
export interface SagaWrite {
  readonly key: string;
  readonly value: string | null;
  /** Time-to-live from when the step is applied, in ms; null for none. */
  readonly ttlMs: number | null;
}

/** A key-value commit: writes applied together, on conditions. */
export interface KvAction {
  readonly kind: "kv";
  readonly reads: readonly SagaRead[];
  readonly writes: readonly SagaWrite[];
}

/** A ledger transfer; one the client's policy holds for approval waits. */
export interface TransferAction {
  readonly kind: "transfer";
  readonly transfer: TransferRequest;
  /** How long its approval may wait (ms); null when it needs none. */
  readonly approvalTtlMs: number | null;
}

export type SagaAction = KvAction | TransferAction;

/**
 * A step's compensation: an action of its own, "restore" (a key-value
 * step's keys put back as they were), or "none" (the last step only:
 * once it is applied, the saga is complete).
 */
export type SagaCompensation =
  SagaAction | { readonly kind: "restore" } | { readonly kind: "none" };

/** One step as submitted. */
export interface SagaStepPlan {
  readonly action: SagaAction;
  readonly compensation: SagaCompensation;
}

/** A budget reservation made at submission, to give back if unused. */
export interface SagaReservation {
  /** The Budget object's name (budget.ts `budgetName`). */
  readonly name: string;
  readonly kind: "write" | "transfer";
  readonly windowStart: number;
  readonly amount: number;
  readonly ref?: string;
  /** The step it was made for, and for which of its two parts. */
  readonly step: number;
  readonly part: "action" | "compensation";
}

/** What the Worker hands a coordinator to run. */
export interface SagaSubmission {
  readonly client: string;
  /** The client-scoped Idempotency-Key (scope.ts storedIdempotencyKey). */
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly ttlMs: number;
  readonly steps: readonly SagaStepPlan[];
  readonly credential: RecordedCredential;
  /** The submitting request's facts, for each step's activity entry. */
  readonly facts: GateFacts;
  readonly reservations: readonly SagaReservation[];
}

/** Every saga state, in the order a saga may pass through them. */
export const SAGA_STATES = [
  "running",
  "compensating",
  "completed",
  "compensated",
  "stuck",
  "abandoned",
] as const;

/** Where a saga stands. */
export type SagaState = (typeof SAGA_STATES)[number];

/** A `status` query parameter that names a saga state (from SAGA_STATES). */
export const SAGA_STATE_PATTERN = new RegExp(`^(${SAGA_STATES.join("|")})$`);

/** The state a checked `status` parameter names (null for none). */
export function sagaStateOf(raw: string | null): SagaState | null {
  return SAGA_STATES.find((one) => one === raw) ?? null;
}

/** Where one step stands. */
export type SagaStepState =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "compensating"
  | "compensated"
  | "skipped";

/**
 * Why a saga is stuck: `in_doubt`, a key-value step or compensation whose
 * outcome is not known and that may no longer be sent again (its
 * idempotency record may be gone, or a resend was refused on a version:
 * an earlier attempt may have landed); `failing`, a compensation (or a
 * step in doubt) that failed MAX_SAGA_ATTEMPTS times.
 */
export type SagaStuckReason = "in_doubt" | "failing";

/** Why a saga stopped going forward and compensates. */
export type SagaCancel = "agent" | "operator" | "expired" | "credential";

/**
 * What a saga waits for, polled every SAGA_WAIT_MS without counting an
 * attempt: an operator's approval, the client's resume, or the end of
 * the deployment's maintenance mode (runtime `readOnly`, which only the
 * Worker enforces on requests: the alarm checks it itself).
 */
export type SagaWait = "approval" | "client_suspended" | "read_only";

/** One step as the API shows it: keys and ids, never values. */
export interface SagaStepView {
  readonly index: number;
  readonly kind: "kv" | "transfer";
  readonly state: SagaStepState;
  /** A key-value step's keys, written and read. */
  readonly keys?: readonly string[];
  /** A transfer step's transfer. */
  readonly transfer?: TransferRequest;
  /**
   * Applied key-value step: each written key's new version. Null for a
   * delete, or for a value written across slots whose part's record was
   * gone (KvTxnOutcome.incomplete): decided, but not confirmed.
   */
  readonly versions?: Readonly<Record<string, number | null>>;
  readonly compensation: "restore" | "kv" | "transfer" | "none";
  /** A compensating transfer's id. */
  readonly compensationTransferId?: string;
  /**
   * A key-value compensation's keys (a restore's are the step's), or a
   * compensating transfer's.
   */
  readonly compensationKeys?: readonly string[];
  readonly compensationTransfer?: TransferRequest;
  /** Why the step failed, or failed the last time it was tried. */
  readonly error?: Failure;
  /** Why its compensation failed the last time it was tried. */
  readonly compensationError?: Failure;
}

/** A saga as the API shows it. */
export interface SagaView {
  readonly id: string;
  readonly client: string;
  readonly state: SagaState;
  /** Running: the step running; compensating: the step compensated. */
  readonly position: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** When it stops going forward and compensates. */
  readonly expiresAt: number;
  readonly finishedAt: number | null;
  /** What it waits for: an operator's approval, or the client's resume. */
  readonly waiting: SagaWait | null;
  readonly cancel: SagaCancel | null;
  /** Why it compensates: the step that failed (null for a cancel). */
  readonly failure: {
    readonly step: number | null;
    readonly code: string;
    readonly reason: string;
  } | null;
  /** Failures of the current step or compensation so far. */
  readonly attempts: number;
  /** Why it is stuck; null unless it is. */
  readonly stuckReason: SagaStuckReason | null;
  readonly steps: readonly SagaStepView[];
  /** An operator's note (an abandon's); null for none. */
  readonly note: string | null;
}

/** How a transfer step reaches its coordinator (this object, or another). */
export interface SagaTransfers {
  run(
    request: TransferRequest,
    requestId: string,
    by: string,
  ): Promise<Result<TransferOutcome>>;
  propose(
    request: TransferRequest,
    requestId: string,
    approval: { readonly client: string; readonly ttlMs: number },
  ): Promise<Result<{ readonly status: string }>>;
  status(transferId: string): Promise<{ readonly status: string } | null>;
}

/** The pool object a client's sagas live in, by name (coordinatorName). */
export function sagaPoolKey(client: string): string {
  return `@saga/${client}`;
}

/**
 * A saga id, as a path names it.
 * @throws DomainError `not_found` for one that cannot name a saga.
 */
export function validateSagaId(id: string): string {
  return validatePooledId(SAGA_ID_PATTERN, id, "saga");
}
