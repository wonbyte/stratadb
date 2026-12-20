/**
 * Sagas: a plan of key-value commits and ledger transfers an agent hands
 * over once (src/routes/sagas.ts), run here, step by step, to its end:
 * either every step is applied, or the steps that were applied are
 * compensated, newest first. Kept in the pooled Coordinator objects beside
 * transfers, multi-slot commits and change sets: every saga of a client
 * lives in the one pool object its name picks (`sagaPoolKey`), so
 * its open sagas are counted in one place, and a saga's id names it.
 *
 * Not atomic. A saga is a sequence of commits, each atomic on its own:
 * between two steps, other readers see the first applied and the second
 * not, and while it compensates they see the compensations land one by
 * one. What it promises is the end: `completed` (every step applied, once)
 * or `compensated` (every applied step undone, once, and none of the rest
 * applied), or, when it cannot get there by itself, `stuck`, where an
 * operator sees it (GET /admin/sagas?status=stuck), never a silent half.
 *
 *   running        the step at `position` runs; when it is applied, the
 *     |            next one; when every one is applied -> completed
 *     | a step refused for good, a cancel, the deadline, or the credential
 *     | revoked (once no step is in doubt) -> compensating
 *   compensating   the applied step at `position` is compensated, then
 *     |            the one before it; none left -> compensated
 *     | a step or a compensation failing MAX_SAGA_ATTEMPTS times -> stuck
 *   stuck          nothing more by itself; an operator retries (back to
 *                  where it stood, attempts reset) or abandons it
 *
 * The rules this follows
 *  - Persist before acting. A step's exact request (its idempotency key,
 *    its conditions, its values, and for a derived compensation the
 *    values it overwrites) is stored, the step marked `running`, before it
 *    is sent. A step `running` is in doubt until its answer is stored.
 *  - Resolve before deciding. A step in doubt (the answer lost, the object
 *    evicted mid-step) is resolved by sending the SAME request again: the
 *    shard's idempotency record of its key (a day) or the transfer id
 *    (forever, I10) answers it as applied, or it is evaluated afresh, and
 *    its exact-version conditions make a late first attempt impossible
 *    once a second was refused. Nothing is compensated, and no later step
 *    runs, while a step is in doubt: a cancel waits for the answer.
 *  - Steps are ordered by their index; the clock only expires sagas and
 *    spaces retries.
 *  - Every step and compensation writes as the client (`by`), through
 *    its gate (a ticket of its Budget object, an activity entry with the
 *    route `/sagas/step` or `/sagas/compensate`), so a suspended client's
 *    saga makes no progress either way: the gate refuses it, and every
 *    shard refuses its writes itself (`writeAs`, I63). It waits, and goes
 *    on once resumed.
 *  - A step starts only while the credential that submitted the saga
 *    stands (`credentialLapse`): a revoked minted token, an OAuth grant
 *    revoked, or the client deleted, cancels it. A compensation needs only
 *    the client to stand (it undoes what the credential did, within the
 *    keys and accounts it was given); a client deleted leaves it stuck.
 *
 * Derived compensation of a key-value step ("restore"): before the step
 * is sent its keys are read, their values kept with the step, and the
 * commit conditioned on every key still being at the version read (a
 * write in between is a conflict, and the step is planned again, at most
 * MAX_CONFLICT_RETRIES times). Its compensation writes those values back
 * (deleting the keys that were absent), conditioned on every key still
 * being at the version the step wrote: a later write by anyone makes it
 * fail, and the saga stuck, rather than undo that write. A key holding a
 * large value (R2) cannot be restored, so a step over one is refused.
 *
 * Bounded: MAX_SAGA_STEPS steps, each a commit's 16 writes of 64 KiB at
 * most, MAX_OPEN_SAGAS_PER_CLIENT sagas not yet ended per client (so per
 * pool object), and finished sagas deleted SAGA_RETENTION_MS after they
 * end. specs/saga.spock models it.
 */

import { MAX_SAGA_STEPS } from "../core/limits";
import { newPooledId, pooledIdPattern, validatePooledId } from "../core/ids";
import { loadConfig, storedConfig } from "../core/config";
import {
  DomainError,
  type ErrorCode,
  type Failure,
  type Result,
} from "../core/errors";
import {
  credentialLapse,
  type CredentialLapse,
  type RecordedCredential,
} from "../core/credentials";
import { sha256Hex } from "../core/digest";
import { errorFields, log, logRef } from "../core/log";
import { recoveryDueAt, withRetry } from "../core/retry";
import { isObject } from "../core/validation";
import { isContention } from "../kv/txn";
import {
  callEachSlotPart,
  callSharedOwner,
  NOT_COLOCATED,
} from "../cluster/router";
import { budgetStub } from "../cluster/residency";
import {
  ABSENT_HOLD_GRACE_MS,
  CLIENT_KEY_RETENTION_MS,
  keysOf,
  type KvItem,
  type KvRead,
  type KvWrite,
} from "../kv/kv";
import type { TransferOutcome, TransferRequest } from "../ledger/ledger";
import { admitAtGate, finishAtGate, type GateFacts } from "./gate";
import {
  commitAs,
  type CommittedAs,
  type KvTxnOutcome,
  type KvTxnRequest,
} from "./kv-commits";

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

/** The spacing of retries after a failure. */
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;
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
/** Most steps one run takes before it hands over to the alarm. */
const MAX_ROUNDS = 4 * MAX_SAGA_STEPS + 8;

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

/**
 * The sagas' tables, created by the first use of sagas in a pool object
 * (`SagaEngine.createTables`), not by a coordinator migration: a
 * coordinator that only runs transfers and commits, as most do, never
 * pays for them. New tables only: code from before ignores them, and a
 * saga recorded by this code waits, untouched, until it runs again
 * (expand-then-contract). `saga_steps` is created last, in the same
 * transaction, so its presence means all of them are there.
 */
const SAGAS_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS sagas (
     id TEXT PRIMARY KEY,
     seq INTEGER NOT NULL UNIQUE,
     client TEXT NOT NULL,
     idempotency_key TEXT NOT NULL,
     fingerprint TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('running', 'compensating',
       'completed', 'compensated', 'stuck', 'abandoned')),
     phase TEXT NOT NULL CHECK (phase IN ('forward', 'compensating')),
     position INTEGER NOT NULL,
     step_count INTEGER NOT NULL,
     credential TEXT NOT NULL,
     facts TEXT NOT NULL,
     reservations TEXT NOT NULL,
     released INTEGER NOT NULL DEFAULT 0,
     cancel TEXT,
     failure TEXT,
     waiting TEXT,
     attempts INTEGER NOT NULL DEFAULT 0,
     request_id TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     finished_at INTEGER,
     due_at INTEGER,
     note TEXT,
     stuck_reason TEXT CHECK (stuck_reason IN ('in_doubt', 'failing')),
     UNIQUE (client, idempotency_key)
   )`,
  `CREATE INDEX IF NOT EXISTS sagas_by_due ON sagas (due_at) WHERE due_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS sagas_by_client ON sagas (client, state, seq)`,
  `CREATE INDEX IF NOT EXISTS sagas_by_state ON sagas (state, seq)`,
  // One row per step. `sent` is the exact request of the step's current
  // attempt, stored before it is sent; `comp_sent` its compensation's.
  `CREATE TABLE IF NOT EXISTS saga_steps (
     saga_id TEXT NOT NULL,
     idx INTEGER NOT NULL,
     action TEXT NOT NULL,
     compensation TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'done',
       'failed', 'compensating', 'compensated', 'skipped')),
     attempt INTEGER NOT NULL DEFAULT 0,
     sent TEXT,
     result TEXT,
     error TEXT,
     comp_sent TEXT,
     comp_error TEXT,
     comp_attempt INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (saga_id, idx)
   ) WITHOUT ROWID`,
];

type SagaRow = {
  id: string;
  seq: number;
  client: string;
  idempotency_key: string;
  fingerprint: string;
  state: SagaState;
  phase: "forward" | "compensating";
  position: number;
  step_count: number;
  credential: string;
  facts: string;
  reservations: string;
  released: number;
  cancel: SagaCancel | null;
  failure: string | null;
  waiting: SagaWait | null;
  attempts: number;
  request_id: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
  finished_at: number | null;
  note: string | null;
  stuck_reason: SagaStuckReason | null;
};

type StepRow = {
  idx: number;
  action: string;
  compensation: string;
  state: SagaStepState;
  attempt: number;
  sent: string | null;
  result: string | null;
  error: string | null;
  comp_sent: string | null;
  comp_error: string | null;
  comp_attempt: number;
};

/** One step, parsed. */
interface Step {
  readonly idx: number;
  readonly action: SagaAction;
  readonly compensation: SagaCompensation;
  readonly state: SagaStepState;
  readonly attempt: number;
  readonly sent: Sent | null;
  readonly result: StepResult | null;
  readonly error: Failure | null;
  readonly compSent: Sent | null;
  readonly compError: Failure | null;
  readonly compAttempt: number;
}

/** A key's value before a step, kept to put it back. */
interface PriorValue {
  readonly key: string;
  readonly value: string | null;
  readonly expiresAt: number | null;
}

/** The exact request of a step or compensation, as sent. */
type Sent =
  | {
      readonly kind: "kv";
      readonly txnId: string;
      readonly fingerprint: string;
      readonly reads: readonly KvRead[];
      readonly writes: readonly KvWrite[];
      /** Whether conditions were added for the restore (a retry is safe). */
      readonly implicit: boolean;
      /** The values the step overwrites, for a derived compensation. */
      readonly prior: readonly PriorValue[] | null;
      /**
       * When it first left for a shard (SAGA_RESEND_LIMIT_MS): stored just
       * before the call, null until then. A request held before that (by
       * maintenance mode, or a suspended client at the gate) was never
       * sent: its first send is no resend, and its age counts from then.
       */
      readonly sentAt: number | null;
    }
  | {
      readonly kind: "transfer";
      readonly transfer: TransferRequest;
      readonly approvalTtlMs: number | null;
      /**
       * When it first left for the transfer engine: stored just before,
       * null until then (held at the gate or by maintenance mode, it was
       * never sent). Absent in a record of an earlier release, which is
       * taken as sent.
       */
      readonly leftAt?: number | null;
    };

/** What an applied step left. */
interface StepResult {
  readonly versions?: Readonly<Record<string, number | null>>;
  /**
   * For each key the step deleted: its slot's sequence at that commit. A
   * derived compensation puts the key back only if nothing wrote it
   * after (KvRead.since), not merely if it is absent again.
   */
  readonly deletedAt?: Readonly<Record<string, number>>;
  readonly transferId?: string;
}

/** What one try of a step or a compensation came to. */
type Outcome =
  | { readonly kind: "applied"; readonly result: StepResult }
  | { readonly kind: "failed"; readonly failure: Failure }
  | { readonly kind: "replan"; readonly failure: Failure }
  /** Refused for another transaction's lock: nothing applied, try later. */
  | { readonly kind: "contended"; readonly failure: Failure }
  | {
      readonly kind: "wait";
      readonly why: SagaWait;
    }
  | { readonly kind: "unknown"; readonly failure: Failure }
  | { readonly kind: "in_doubt"; readonly failure: Failure };

/**
 * Refusals after which a key-value commit certainly wrote nothing: those a
 * shard's commit or this object's kv-commits engine answers (the Worker's
 * own refusals, scope and schemas, are made before a saga is started).
 * Not `transaction_not_prepared`: kv-commits answers it for a transaction
 * it decided committed whose parts' records are gone, so the writes may
 * have landed (sendKv makes it in doubt).
 */
const KV_DEFINITE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "invalid_request",
  "idempotency_conflict",
  "keys_not_colocated",
  "payload_too_large",
  "lease_lost",
]);

/** Refusals after which a transfer certainly moved nothing. */
const TRANSFER_DEFINITE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "invalid_request",
  "account_not_found",
  "insufficient_funds",
  "balance_limit_exceeded",
  "idempotency_conflict",
  "approval_refused",
  "transfer_not_prepared",
]);

function isOpen(state: SagaState): boolean {
  return state === "running" || state === "compensating";
}

function isEnded(state: SagaState): boolean {
  return (
    state === "completed" || state === "compensated" || state === "abandoned"
  );
}

/** A step held back because its credential's records could not be read. */
/**
 * A saga started through an OAuth grant while OAuth is turned off: its
 * next step waits, as the grant's requests are refused, until OAuth is
 * on again (the grant still stands) or the saga's deadline compensates.
 */
const OAUTH_OFF: Failure = {
  code: "unavailable",
  reason:
    "the saga was started through an OAuth grant and OAuth is turned off; tried again later",
};

const CREDENTIAL_UNCHECKED: Failure = {
  code: "unavailable",
  reason:
    "the credential that started the saga could not be checked; tried again later",
};

function failureOf(error: unknown): Failure {
  if (error instanceof DomainError) {
    return { code: error.code, reason: error.message };
  }
  return {
    code: "unavailable",
    reason: "a shard or coordinator could not be reached; tried again later",
  };
}

/** The keys a key-value action touches, written first, each once. */
function actionKeys(action: KvAction): string[] {
  return [...new Set(keysOf(action))];
}

/**
 * The sagas of one coordinator object. Storage is synchronous; `drive`
 * calls the shards, other coordinators (transfers) and the client's
 * Budget object (its gate).
 */
export class SagaEngine {
  /**
   * True once this instance has seen the sagas' tables: only `submit`
   * creates them, so an object that never had a saga has none, and
   * nothing here reads or creates them. Never cached false: one statement
   * each time it is asked, which costs what the question costs anyway.
   */
  private present = false;

  /** The sagas a run of this instance drives now (an eviction ends them). */
  private readonly driving = new Set<string>();

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly env: Cloudflare.Env,
    private readonly poolIndex: () => number,
    private readonly runKv: (
      request: KvTxnRequest,
      requestId: string,
    ) => Promise<Result<KvTxnOutcome>>,
    private readonly transfers: SagaTransfers,
  ) {}

  private get sql(): SqlStorage {
    return this.storage.sql;
  }

  /**
   * Whether the sagas' tables exist: one statement, until they do (an
   * object with no saga looks each time it is asked, which only the alarm
   * and the operators' listings do).
   */
  private tables(): boolean {
    if (!this.present) {
      this.present =
        this.storage.sql
          .exec(
            `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'saga_steps'`,
          )
          .toArray().length > 0;
    }
    return this.present;
  }

  /**
   * Whether this instance has seen the tables; before, armAlarm looks, in
   * the statement it runs anyway, and says so with `learn`.
   */
  get known(): boolean {
    return this.present;
  }

  /** armAlarm found the tables in sqlite_master. */
  learn(): void {
    this.present = true;
  }

  /** Creates the tables: the first saga of this object. */
  private createTables(): void {
    if (this.tables()) {
      return;
    }
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      for (const statement of SAGAS_SCHEMA) {
        // semguard: -sql-text-from-constants -- each is one of SAGAS_SCHEMA's literal statements above
        sql.exec(statement);
      }
    });
    this.present = true;
  }

  /**
   * Records a saga, or answers the one its Idempotency-Key recorded
   * (`replayed`). Runs nothing: `drive` does.
   * @throws DomainError `idempotency_conflict` for a key that recorded
   *   another saga; `rate_limited` past MAX_OPEN_SAGAS_PER_CLIENT.
   */
  submit(
    submission: SagaSubmission,
    requestId: string,
  ): { readonly id: string; readonly replayed: boolean } {
    this.createTables();
    return this.storage.transactionSync(() => {
      const existing =
        this.sql
          .exec<{ id: string; fingerprint: string }>(
            `SELECT id, fingerprint FROM sagas
             WHERE client = ? AND idempotency_key = ?`,
            submission.client,
            submission.idempotencyKey,
          )
          .toArray()[0] ?? null;
      if (existing !== null) {
        if (existing.fingerprint !== submission.fingerprint) {
          throw new DomainError(
            "idempotency_conflict",
            "that Idempotency-Key started a different saga",
          );
        }
        return { id: existing.id, replayed: true };
      }
      const open = this.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM sagas WHERE client = ?
           AND state IN ('running', 'compensating', 'stuck')`,
          submission.client,
        )
        .one().count;
      if (open >= MAX_OPEN_SAGAS_PER_CLIENT) {
        throw new DomainError(
          "rate_limited",
          `this client has ${MAX_OPEN_SAGAS_PER_CLIENT} sagas not yet ended; start another once one has ended`,
        );
      }
      const id = this.newId();
      const now = Date.now();
      const seq = this.sql
        .exec<{ next: number }>(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM sagas",
        )
        .one().next;
      this.sql.exec(
        `INSERT INTO sagas (id, seq, client, idempotency_key, fingerprint,
           state, phase, position, step_count, credential, facts,
           reservations, request_id, created_at, updated_at, expires_at,
           due_at)
         VALUES (?, ?, ?, ?, ?, 'running', 'forward', 0, ?, ?, ?, ?, ?, ?, ?,
           ?, ?)`,
        id,
        seq,
        submission.client,
        submission.idempotencyKey,
        submission.fingerprint,
        submission.steps.length,
        JSON.stringify(submission.credential),
        JSON.stringify(submission.facts),
        JSON.stringify(submission.reservations),
        requestId,
        now,
        now,
        now + submission.ttlMs,
        // Due at once for the alarm: the run that follows may not finish.
        now + RETRY_BASE_MS,
      );
      submission.steps.forEach((step, index) => {
        this.sql.exec(
          `INSERT INTO saga_steps (saga_id, idx, action, compensation, state)
           VALUES (?, ?, ?, ?, 'pending')`,
          id,
          index,
          JSON.stringify(step.action),
          JSON.stringify(step.compensation),
        );
      });
      return { id, replayed: false };
    });
  }

  /** One saga; with `client`, only that client's (null otherwise). */
  view(id: string, client: string | null): SagaView | null {
    const row = this.row(id);
    if (row === null || (client !== null && row.client !== client)) {
      return null;
    }
    return this.viewOf(row);
  }

  /**
   * Sagas, newest first (by the order they were recorded), 100 at most:
   * one client's, or with `client` null every one here, the stuck ones
   * first; with `state`, only those.
   */
  list(client: string | null, state: SagaState | null): SagaView[] {
    if (!this.tables()) {
      return [];
    }
    return this.sql
      .exec<SagaRow>(
        `SELECT * FROM sagas
         WHERE (? IS NULL OR client = ?) AND (? IS NULL OR state = ?)
         ORDER BY CASE WHEN ? IS NULL AND state = 'stuck' THEN 0 ELSE 1 END,
           seq DESC
         LIMIT 100`,
        client,
        client,
        state,
        state,
        client,
      )
      .toArray()
      .map((row) => this.viewOf(row));
  }

  /**
   * Asks a running saga to stop and compensate what it applied: at once
   * unless a step is in doubt or waits for an approval, which is resolved
   * first. Changes nothing for a saga compensating, stuck or ended.
   * Repeating it answers the same. @returns whether this call asked it.
   */
  cancel(id: string, client: string | null, by: SagaCancel): boolean {
    return this.storage.transactionSync(() => {
      const row = this.row(id);
      if (row === null || (client !== null && row.client !== client)) {
        throw new DomainError("not_found", "no such saga");
      }
      if (row.state !== "running" || row.cancel !== null) {
        return false;
      }
      this.sql.exec(
        `UPDATE sagas SET cancel = ?, due_at = ?, updated_at = ?
         WHERE id = ? AND state = 'running' AND cancel IS NULL`,
        by,
        Date.now(),
        Date.now(),
        id,
      );
      return true;
    });
  }

  /**
   * An operator's way out of `stuck`: "retry" puts it back where it
   * stood, its attempts reset, due at once; "abandon" ends it as
   * `abandoned`, the operator taking over what is left (the view says
   * which steps are applied and which compensated). @returns whether
   * this call changed it.
   * @throws DomainError `not_found`.
   */
  resolve(
    id: string,
    action: "retry" | "abandon",
    note: string | null,
  ): boolean {
    return this.storage.transactionSync(() => {
      const row = this.row(id);
      if (row === null) {
        throw new DomainError("not_found", "no such saga");
      }
      if (row.state !== "stuck") {
        return false;
      }
      const now = Date.now();
      if (action === "retry") {
        if (row.stuck_reason === "in_doubt") {
          // The operator found the step (or compensation) not applied:
          // it is planned again, under a new idempotency key.
          if (row.phase === "forward") {
            this.sql.exec(
              `UPDATE saga_steps SET state = 'pending', sent = NULL
               WHERE saga_id = ? AND idx = ? AND state = 'running'`,
              id,
              row.position,
            );
          } else {
            this.sql.exec(
              `UPDATE saga_steps SET comp_sent = NULL
               WHERE saga_id = ? AND idx = ? AND state = 'compensating'`,
              id,
              row.position,
            );
          }
        }
        this.sql.exec(
          `UPDATE sagas SET state = CASE phase WHEN 'forward' THEN 'running'
             ELSE 'compensating' END, attempts = 0, waiting = NULL,
             stuck_reason = NULL, due_at = ?, updated_at = ?, note = ?
           WHERE id = ? AND state = 'stuck'`,
          now,
          now,
          note,
          id,
        );
        return true;
      }
      this.sql.exec(
        `UPDATE sagas SET state = 'abandoned', finished_at = ?, updated_at = ?,
           due_at = ?, waiting = NULL, note = ?
         WHERE id = ? AND state = 'stuck'`,
        now,
        now,
        now + SAGA_RETENTION_MS,
        note,
        id,
      );
      return true;
    });
  }

  /** The ids due for the alarm, at most `limit`. */
  due(now: number, limit: number): string[] {
    if (!this.tables()) {
      return [];
    }
    return this.sql
      .exec<{ id: string }>(
        `SELECT id FROM sagas WHERE due_at <= ? ORDER BY due_at LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map((row) => row.id);
  }

  /** When the alarm must next look at a saga; null for never. */
  nextDue(): number | null {
    if (!this.tables()) {
      return null;
    }
    return this.sql
      .exec<{ next: number | null }>("SELECT MIN(due_at) AS next FROM sagas")
      .one().next;
  }

  /**
   * The alarm's work on one due saga: drive an open one, give back the
   * unused budget of an ended one, delete one kept long enough. Never
   * throws.
   */
  async recover(id: string, now: number): Promise<void> {
    if (this.driving.has(id)) {
      // A request drives it now: look again once its lease has passed,
      // not at once (which would fire the alarm in a loop).
      this.lease(id, now);
      return;
    }
    const row = this.row(id);
    if (row === null) {
      return;
    }
    if (isEnded(row.state)) {
      if (row.released === 0) {
        await this.releaseUnused(row);
        return;
      }
      if (
        row.finished_at !== null &&
        row.finished_at + SAGA_RETENTION_MS <= now
      ) {
        this.storage.transactionSync(() => {
          this.sql.exec("DELETE FROM saga_steps WHERE saga_id = ?", id);
          this.sql.exec("DELETE FROM sagas WHERE id = ?", id);
        });
      }
      return;
    }
    await this.drive(id, "saga-recovery");
  }

  /**
   * Runs a saga as far as it goes now: until it ends, is stuck, or waits
   * (an answer not known yet, an approval, a suspended client), leaving it
   * due for the alarm. One run at a time per saga in this object. A
   * storage failure while it runs is logged and left to the alarm; one
   * after the run (reading the ended saga, marking its unused budget
   * released) is thrown to the caller, and the alarm does that release.
   */
  async drive(id: string, requestId: string): Promise<void> {
    if (this.driving.has(id)) {
      return;
    }
    this.driving.add(id);
    try {
      this.lease(id, Date.now());
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const row = this.row(id);
        if (row === null || !isOpen(row.state)) {
          return;
        }
        // semguard: -typescript/no-await-in-loop -- the steps run in order: each starts only once the one before it is applied
        const next = await this.advance(row, requestId);
        if (next === "wait") {
          return;
        }
      }
    } catch (error) {
      // A storage failure: the alarm, due already, carries on.
      log("warn", "saga left to the recovery alarm", {
        requestId,
        sagaRef: logRef(id),
        ...errorFields(error),
      });
    } finally {
      this.driving.delete(id);
    }
    const ended = this.row(id);
    if (ended !== null && isEnded(ended.state) && ended.released === 0) {
      await this.releaseUnused(ended);
    }
  }

  /**
   * An open saga due no sooner than SAGA_LEASE_MS from now: the alarm
   * leaves it to the run driving it, which sets its due time as it stops.
   */
  private lease(id: string, now: number): void {
    if (!this.tables()) {
      return;
    }
    this.sql.exec(
      `UPDATE sagas SET due_at = ?
       WHERE id = ? AND state IN ('running', 'compensating')
         AND due_at IS NOT NULL AND due_at < ?`,
      now + SAGA_LEASE_MS,
      id,
      now + SAGA_LEASE_MS,
    );
  }

  // One step forward.

  private async advance(
    row: SagaRow,
    requestId: string,
  ): Promise<"continue" | "wait"> {
    const steps = this.steps(row.id);
    const now = Date.now();
    if (row.phase === "compensating") {
      return this.compensateNext(row, steps, requestId);
    }
    const current = steps[row.position];
    if (current === undefined) {
      this.end(row.id, "running", "completed");
      log("info", "saga completed", { requestId, sagaRef: logRef(row.id) });
      return "continue";
    }
    const stopping = row.cancel !== null || row.expires_at <= now;
    // Stored and marked running, but held before it left (maintenance
    // mode, the client suspended at its gate): not started, so not in
    // doubt. A cancel, the deadline or a lapsed credential stops it here
    // rather than send it for the first time once the hold lifts.
    const held = current.state === "running" && neverLeft(current.sent);
    const unsent = held ? current.idx : null;
    if (stopping && (current.state !== "running" || held)) {
      this.beginCompensation(row, null, row.cancel ?? "expired", unsent);
      return "continue";
    }
    if (current.state === "pending" || held) {
      const lapse = await this.lapse(row, false);
      if (lapse === "unknown" || lapse === "oauth_off") {
        this.retryLater(
          row,
          current.idx,
          lapse === "unknown" ? CREDENTIAL_UNCHECKED : OAUTH_OFF,
          "error",
        );
        return "wait";
      }
      if (lapse !== null) {
        this.beginCompensation(
          row,
          {
            step: null,
            code: "forbidden",
            reason: `the credential that started the saga no longer stands (${lapse})`,
          },
          "credential",
          unsent,
        );
        return "continue";
      }
    }
    const outcome = await this.forward(row, current, steps, requestId);
    switch (outcome.kind) {
      case "applied":
        if (current.compensation.kind === "restore") {
          await this.holdDeleted(row, outcome.result);
        }
        this.storage.transactionSync(() => {
          this.sql.exec(
            `UPDATE saga_steps SET state = 'done', result = ?, error = NULL
             WHERE saga_id = ? AND idx = ? AND state = 'running'`,
            JSON.stringify(outcome.result),
            row.id,
            current.idx,
          );
          this.sql.exec(
            `UPDATE sagas SET position = position + 1, attempts = 0,
               waiting = NULL, updated_at = ?
             WHERE id = ? AND position = ? AND phase = 'forward'`,
            Date.now(),
            row.id,
            current.idx,
          );
        });
        return "continue";
      case "replan":
        if (current.attempt > MAX_CONFLICT_RETRIES) {
          this.failStep(row, current, outcome.failure);
        } else {
          this.sql.exec(
            `UPDATE saga_steps SET state = 'pending', sent = NULL, error = ?
             WHERE saga_id = ? AND idx = ? AND state = 'running'`,
            JSON.stringify(outcome.failure),
            row.id,
            current.idx,
          );
        }
        return "continue";
      case "failed":
        this.failStep(row, current, outcome.failure);
        return "continue";
      case "contended":
        // Nothing landed: planned again, later, on what is there then.
        this.sql.exec(
          `UPDATE saga_steps SET state = 'pending', sent = NULL
           WHERE saga_id = ? AND idx = ? AND state = 'running'`,
          row.id,
          current.idx,
        );
        this.retryLater(row, current.idx, outcome.failure, "error");
        return "wait";
      case "wait":
        this.waitFor(row.id, outcome.why);
        return "wait";
      case "unknown":
        this.retryLater(row, current.idx, outcome.failure, "error");
        return "wait";
      case "in_doubt":
        this.stick(row, current.idx, outcome.failure, "error", "in_doubt");
        return "wait";
    }
  }

  /** A step refused for good: the saga compensates what came before. */
  private failStep(row: SagaRow, step: Step, failure: Failure): void {
    this.storage.transactionSync(() => {
      this.sql.exec(
        `UPDATE saga_steps SET state = 'failed', sent = NULL, error = ?
         WHERE saga_id = ? AND idx = ? AND state IN ('running', 'pending')`,
        JSON.stringify(failure),
        row.id,
        step.idx,
      );
      this.toCompensating(
        row,
        { step: step.idx, code: failure.code, reason: failure.reason },
        row.cancel,
      );
    });
    const index: number = step.idx;
    log("info", "saga step failed", {
      sagaRef: logRef(row.id),
      step: index,
      failure: failure.code,
    });
  }

  /**
   * From forward to compensating, once no step is in doubt: the steps
   * not run are skipped, and the newest applied one is compensated next.
   * `unsent` is the step stored but never sent (advance), which is not
   * run either: back to pending first, its request dropped.
   */
  private beginCompensation(
    row: SagaRow,
    failure: SagaView["failure"],
    cancel: SagaCancel | null,
    unsent: number | null = null,
  ): void {
    this.storage.transactionSync(() => {
      if (unsent !== null) {
        this.sql.exec(
          `UPDATE saga_steps SET state = 'pending', sent = NULL
           WHERE saga_id = ? AND idx = ? AND state = 'running'`,
          row.id,
          unsent,
        );
      }
      this.toCompensating(row, failure, cancel);
    });
  }

  /** beginCompensation's writes, inside the caller's transaction. */
  private toCompensating(
    row: SagaRow,
    failure: SagaView["failure"],
    cancel: SagaCancel | null,
  ): void {
    this.sql.exec(
      `UPDATE saga_steps SET state = 'skipped'
       WHERE saga_id = ? AND state = 'pending'`,
      row.id,
    );
    const now = Date.now();
    this.sql.exec(
      `UPDATE sagas SET phase = 'compensating', state = 'compensating',
         position = ?, failure = COALESCE(?, failure), cancel = ?,
         attempts = 0, waiting = NULL, due_at = ?, updated_at = ?
       WHERE id = ? AND phase = 'forward' AND state = 'running'`,
      row.position - 1,
      failure === null ? null : JSON.stringify(failure),
      cancel,
      now + RETRY_BASE_MS,
      now,
      row.id,
    );
  }

  /**
   * One try of a step: planned and stored first when pending, then sent
   * (again, when in doubt).
   */
  private async forward(
    row: SagaRow,
    step: Step,
    steps: readonly Step[],
    requestId: string,
  ): Promise<Outcome> {
    let sent = step.sent;
    // Sent before, with no answer: what comes back now may be about an
    // earlier attempt that landed.
    const resend = step.state === "running" && wasSent(sent);
    if (resend && sent !== null && tooLateToResend(sent, Date.now())) {
      return { kind: "in_doubt", failure: TOO_LATE };
    }
    if (step.state === "pending" || sent === null) {
      const planned = await this.plan(row, step, steps);
      if (planned.kind === "failed") {
        return planned;
      }
      sent = planned;
      const { rowsWritten } = this.sql.exec(
        `UPDATE saga_steps SET state = 'running', attempt = attempt + 1,
           sent = ?
         WHERE saga_id = ? AND idx = ? AND state = 'pending'`,
        JSON.stringify(planned),
        row.id,
        step.idx,
      );
      if (rowsWritten === 0) {
        return { kind: "unknown", failure: failureOf(null) };
      }
    } else if (
      sent.kind === "transfer" &&
      sent.approvalTtlMs !== null &&
      row.waiting === "approval"
    ) {
      // Proposed already and waiting: read where it stands, which takes no
      // ticket and writes nothing, until an operator has decided.
      const waiting = await this.stillAwaiting(sent.transfer.transferId);
      if (waiting) {
        return { kind: "wait", why: "approval" };
      }
    }
    if (
      step.state === "running" &&
      sent.kind === "kv" &&
      sent.sentAt === null &&
      step.action.kind === "kv"
    ) {
      // Held since it was planned, and leaving only now: a value's time
      // to live counts from now, not from when the hold began.
      const now = Date.now();
      const ttls = step.action.writes.map((write) => write.ttlMs);
      sent = {
        ...sent,
        writes: sent.writes.map((write, index) => {
          const ttlMs = ttls[index] ?? null;
          return write.value === null || ttlMs === null
            ? write
            : { ...write, expiresAt: now + ttlMs };
        }),
      };
    }
    const outcome = await this.issue(
      row,
      sent,
      "/sagas/step",
      requestId,
      step.idx,
    );
    return resend ? doubtOnResend(sent, outcome) : outcome;
  }

  /**
   * Plans a pending step: for a key-value step, its conditions resolved
   * (read your step), its keys read (a condition that no longer holds
   * fails it), and for a derived compensation the values it overwrites
   * kept and every written key conditioned on the version read.
   */
  private async plan(
    row: SagaRow,
    step: Step,
    steps: readonly Step[],
  ): Promise<Sent | { readonly kind: "failed"; readonly failure: Failure }> {
    const action = step.action;
    if (action.kind === "transfer") {
      return {
        kind: "transfer",
        transfer: action.transfer,
        approvalTtlMs: action.approvalTtlMs,
        leftAt: null,
      };
    }
    let conditions: KvRead[];
    try {
      conditions = resolveReads(action.reads, steps, step.idx);
    } catch (error) {
      return { kind: "failed", failure: failureOf(error) };
    }
    const restore = step.compensation.kind === "restore";
    const items = await this.readItems(actionKeys(action));
    for (const read of conditions) {
      const now = items.get(read.key)?.version ?? null;
      if (now !== read.version) {
        return {
          kind: "failed",
          failure: {
            code: "transaction_conflict",
            reason:
              "a key the step is conditioned on is no longer at the version it names",
          },
        };
      }
    }
    if (
      restore &&
      action.writes.some(
        (write) => (items.get(write.key)?.blob ?? null) !== null,
      )
    ) {
      return {
        kind: "failed",
        failure: {
          code: "invalid_request",
          reason:
            "the step writes over a large value, which a saga cannot put back: give the step a compensation of its own",
        },
      };
    }
    const conditioned = new Set(conditions.map((read) => read.key));
    const implicit: KvRead[] = restore
      ? action.writes
          .filter((write) => !conditioned.has(write.key))
          .map((write) => ({
            key: write.key,
            version: items.get(write.key)?.version ?? null,
          }))
      : [];
    const now = Date.now();
    const writes: KvWrite[] = action.writes.map((write) =>
      write.value === null
        ? { key: write.key, value: null }
        : {
            key: write.key,
            value: write.value,
            expiresAt: write.ttlMs === null ? null : now + write.ttlMs,
          },
    );
    const reads = [...conditions, ...implicit];
    const planned: Sent = {
      kind: "kv",
      txnId: `@@saga:${row.id}:${step.idx}.${step.attempt + 1}`,
      fingerprint: await sha256Hex(JSON.stringify(["saga", reads, writes])),
      reads,
      writes,
      implicit: implicit.length > 0,
      sentAt: null,
      prior: restore
        ? action.writes.map((write) => {
            const item = items.get(write.key);
            return {
              key: write.key,
              value:
                item === undefined || item.version === null ? null : item.value,
              expiresAt: item?.expiresAt ?? null,
            };
          })
        : null,
    };
    // Kept in the step's row, and once more as its compensation's writes:
    // a row holds 2 MB at most, and a write past it would be retried
    // until the saga's deadline, neither failed nor stuck.
    if (
      restore &&
      new TextEncoder().encode(JSON.stringify(planned)).byteLength >
        MAX_STEP_RECORD_BYTES
    ) {
      return {
        kind: "failed",
        failure: {
          code: "payload_too_large",
          reason:
            "the values this step overwrites are too large to keep for putting them back: write fewer keys in the step, or give it a compensation of its own",
        },
      };
    }
    return planned;
  }

  // Compensation.

  private async compensateNext(
    row: SagaRow,
    steps: readonly Step[],
    requestId: string,
  ): Promise<"continue" | "wait"> {
    let position = row.position;
    while (position >= 0) {
      const state = steps[position]?.state;
      if (state === "done" || state === "compensating") {
        break;
      }
      position--;
    }
    if (position < 0) {
      this.end(row.id, "compensating", "compensated");
      log("info", "saga compensated", { requestId, sagaRef: logRef(row.id) });
      return "continue";
    }
    if (position !== row.position) {
      this.sql.exec(
        `UPDATE sagas SET position = ? WHERE id = ? AND phase = 'compensating'`,
        position,
        row.id,
      );
    }
    const step = steps[position];
    if (step === undefined) {
      return "wait";
    }
    if (step.compensation.kind === "none") {
      // Only a last step has none, and its being applied completes the
      // saga; kept for an operator should it ever happen.
      this.stick(
        row,
        position,
        { code: "internal", reason: "an applied step has no compensation" },
        "comp_error",
      );
      return "wait";
    }
    const lapse = await this.lapse(row, true);
    if (lapse === "unknown") {
      this.retryLater(row, position, CREDENTIAL_UNCHECKED, "comp_error");
      return "wait";
    }
    if (lapse !== null) {
      this.stick(
        row,
        position,
        {
          code: "forbidden",
          reason: `the client that started the saga no longer stands (${lapse}): nothing can be written as it`,
        },
        "comp_error",
      );
      return "wait";
    }
    let sent = step.compSent;
    const resend = wasSent(sent);
    if (sent !== null && tooLateToResend(sent, Date.now())) {
      this.stick(row, step.idx, TOO_LATE, "comp_error", "in_doubt");
      return "wait";
    }
    if (sent === null) {
      const built = await this.compensationOf(row, step, steps);
      if (!("kind" in built)) {
        this.stick(row, step.idx, built, "comp_error");
        return "wait";
      }
      sent = built;
      this.sql.exec(
        `UPDATE saga_steps SET state = 'compensating', comp_sent = ?,
           comp_attempt = comp_attempt + 1
         WHERE saga_id = ? AND idx = ? AND state IN ('done', 'compensating')`,
        JSON.stringify(sent),
        row.id,
        step.idx,
      );
    } else if (
      sent.kind === "transfer" &&
      sent.approvalTtlMs !== null &&
      row.waiting === "approval" &&
      (await this.stillAwaiting(sent.transfer.transferId))
    ) {
      return "wait";
    }
    const issued = await this.issue(
      row,
      sent,
      "/sagas/compensate",
      requestId,
      step.idx,
    );
    const outcome = resend ? doubtOnResend(sent, issued) : issued;
    switch (outcome.kind) {
      case "applied":
        this.storage.transactionSync(() => {
          this.sql.exec(
            `UPDATE saga_steps SET state = 'compensated', comp_error = NULL
             WHERE saga_id = ? AND idx = ?`,
            row.id,
            step.idx,
          );
          this.sql.exec(
            `UPDATE sagas SET position = ?, attempts = 0, waiting = NULL,
               updated_at = ?
             WHERE id = ? AND phase = 'compensating'`,
            step.idx - 1,
            Date.now(),
            row.id,
          );
        });
        return "continue";
      case "wait":
        this.waitFor(row.id, outcome.why);
        return "wait";
      case "in_doubt":
        this.stick(row, step.idx, outcome.failure, "comp_error", "in_doubt");
        return "wait";
      case "failed":
      case "replan":
      case "contended":
        // Refused for good: nothing landed, so it is planned again next
        // time, under a new key, and is not in doubt.
        this.sql.exec(
          `UPDATE saga_steps SET comp_sent = NULL
           WHERE saga_id = ? AND idx = ? AND state = 'compensating'`,
          row.id,
          step.idx,
        );
        // Tried again until MAX_SAGA_ATTEMPTS; then stuck. Never skipped.
        this.retryLater(row, step.idx, outcome.failure, "comp_error");
        return "wait";
      case "unknown":
        // Tried again (resent under the same key) until MAX_SAGA_ATTEMPTS;
        // then stuck. Never skipped.
        this.retryLater(row, step.idx, outcome.failure, "comp_error");
        return "wait";
    }
  }

  /** The request that compensates an applied step. */
  private async compensationOf(
    row: SagaRow,
    step: Step,
    steps: readonly Step[],
  ): Promise<Sent | Failure> {
    const compensation = step.compensation;
    if (compensation.kind === "transfer") {
      return {
        kind: "transfer",
        transfer: compensation.transfer,
        approvalTtlMs: compensation.approvalTtlMs,
        leftAt: null,
      };
    }
    const now = Date.now();
    let reads: KvRead[];
    let writes: KvWrite[];
    if (compensation.kind === "kv") {
      try {
        reads = resolveReads(compensation.reads, steps, step.idx + 1);
      } catch (error) {
        return failureOf(error);
      }
      writes = compensation.writes.map((write) =>
        write.value === null
          ? { key: write.key, value: null }
          : {
              key: write.key,
              value: write.value,
              expiresAt: write.ttlMs === null ? null : now + write.ttlMs,
            },
      );
    } else {
      // "restore": each key back as it was, if no one wrote it since.
      const prior = step.sent?.kind === "kv" ? (step.sent.prior ?? []) : [];
      const versions = step.result?.versions ?? {};
      const deletedAt = step.result?.deletedAt ?? {};
      reads = prior.map((one) => {
        const version = versions[one.key] ?? null;
        const since = deletedAt[one.key];
        // A key the step deleted: absent still, and never written since
        // (a write deleted again, or expired, is someone's write too).
        return version === null && since !== undefined
          ? { key: one.key, version, since }
          : { key: one.key, version };
      });
      writes = prior.map((one) =>
        one.value === null || (one.expiresAt !== null && one.expiresAt <= now)
          ? { key: one.key, value: null }
          : { key: one.key, value: one.value, expiresAt: one.expiresAt },
      );
    }
    return {
      kind: "kv",
      // A new key when an operator's retry plans it again (comp_attempt).
      txnId: `@@saga:${row.id}:${step.idx}:undo.${step.compAttempt + 1}`,
      fingerprint: await sha256Hex(
        JSON.stringify(["saga-compensation", reads, writes]),
      ),
      reads,
      writes,
      implicit: false,
      prior: null,
      sentAt: null,
    };
  }

  // Sending.

  /**
   * Sends one request through the client's gate: a ticket taken before,
   * given back with the outcome (an entry of its activity log). Never
   * throws: an unreachable gate or shard is an unknown outcome.
   */
  private async issue(
    row: SagaRow,
    sent: Sent,
    route: "/sagas/step" | "/sagas/compensate",
    requestId: string,
    index: number,
  ): Promise<Outcome> {
    let ticket: number | null = null;
    let outcome: Outcome = {
      kind: "unknown",
      failure: failureOf(null),
    };
    try {
      if ((await loadConfig(this.env)).readOnly) {
        outcome = { kind: "wait", why: "read_only" };
        return outcome;
      }
      const admitted = await admitAtGate(
        this.env,
        row.client,
        stepFacts(
          JSON.parse(row.facts) as GateFacts,
          route,
          requestId,
          sent.kind === "kv" ? sent.writes.length : null,
        ),
      );
      if (admitted === "suspended") {
        outcome = { kind: "wait", why: "client_suspended" };
        return outcome;
      }
      ticket = admitted;
      if (sent.kind === "kv") {
        // Leaves now: from here an answer lost (or a shard's own
        // `client_suspended`, which may come after a replay) leaves it in
        // doubt, and a later send is a resend.
        const leaving =
          sent.sentAt === null
            ? this.markSent(row, { ...sent, sentAt: Date.now() }, route, index)
            : sent;
        outcome = await this.sendKv(row, leaving, requestId);
      } else {
        if (sent.leftAt === null) {
          this.markSent(row, { ...sent, leftAt: Date.now() }, route, index);
        }
        outcome = await this.sendTransfer(row, sent, requestId);
      }
      return outcome;
    } catch (error) {
      outcome = { kind: "unknown", failure: failureOf(error) };
      log("warn", "saga step outcome unknown", {
        requestId,
        sagaRef: logRef(row.id),
        step: index,
        ...errorFields(error),
      });
      return outcome;
    } finally {
      if (ticket !== null) {
        await finishAtGate(this.env, row.client, ticket, statusOf(outcome));
      }
    }
  }

  /** Stores a request as leaving (when it first does), before it does. */
  private markSent<Leaving extends Sent>(
    row: SagaRow,
    leaving: Leaving,
    route: "/sagas/step" | "/sagas/compensate",
    index: number,
  ): Leaving {
    this.sql.exec(
      `UPDATE saga_steps SET ${route === "/sagas/step" ? "sent" : "comp_sent"} = ?
       WHERE saga_id = ? AND idx = ?`,
      JSON.stringify(leaving),
      row.id,
      index,
    );
    return leaving;
  }

  private async sendKv(
    row: SagaRow,
    sent: Extract<Sent, { kind: "kv" }>,
    requestId: string,
  ): Promise<Outcome> {
    try {
      const committed = await this.commit(row.client, sent, requestId);
      if (committed.incomplete !== undefined) {
        // Decided committed, but some parts' records were gone: whether
        // their writes landed is not known, as for transaction_not_prepared
        // below. In doubt, for an operator; never applied as if confirmed.
        return { kind: "in_doubt", failure: committed.incomplete };
      }
      return {
        kind: "applied",
        result: {
          versions: committed.versions,
          ...(Object.keys(committed.deletedAt).length === 0
            ? {}
            : { deletedAt: committed.deletedAt }),
        },
      };
    } catch (error) {
      if (!(error instanceof DomainError)) {
        throw error;
      }
      const failure = failureOf(error);
      if (error.code === "client_suspended") {
        return { kind: "wait", why: "client_suspended" };
      }
      if (isContention(failure)) {
        return { kind: "contended", failure };
      }
      if (
        error.code === "transaction_conflict" ||
        error.code === "precondition_failed"
      ) {
        return sent.implicit
          ? { kind: "replan", failure }
          : { kind: "failed", failure };
      }
      if (error.code === "transaction_not_prepared") {
        // Decided committed, with no record of its parts left: the writes
        // may have landed, and a resend can only answer the same. In
        // doubt, for an operator: never failed, which would skip
        // compensating it (review).
        return { kind: "in_doubt", failure };
      }
      if (KV_DEFINITE.has(error.code)) {
        return { kind: "failed", failure };
      }
      return { kind: "unknown", failure };
    }
  }

  /**
   * The commit, as the saga's client (commitAs): each written key's new
   * version, null for a delete, which a later step's `{ step }` condition
   * reads as absent; and `incomplete`, as commitAs answers it.
   */
  private async commit(
    client: string,
    sent: Extract<Sent, { kind: "kv" }>,
    requestId: string,
  ): Promise<CommittedAs & { deletedAt: Record<string, number> }> {
    const { txnId, fingerprint, reads, writes } = sent;
    const committed = await commitAs(
      this.env,
      this.runKv,
      { txnId, fingerprint, reads, writes, by: client },
      requestId,
    );
    const deletedAt: Record<string, number> = {};
    for (const write of writes) {
      if (write.value === null) {
        const sequence = committed.versions[write.key];
        if (typeof sequence === "number") {
          deletedAt[write.key] = sequence;
        }
        committed.versions[write.key] = null;
      }
    }
    return { ...committed, deletedAt };
  }

  /**
   * Holds the keys a restore step deleted (kv.ts holdAbsent) while the
   * saga may still compensate it, so that garbage collection keeps what
   * is written to them after and the compensation's "never written
   * since" can be answered. Best effort: with no hold the check refuses
   * once the slot's floor has passed the delete (kv.ts writtenSince),
   * and the saga is stuck rather than undo a write it cannot rule out.
   */
  private async holdDeleted(row: SagaRow, result: StepResult): Promise<void> {
    const keys = Object.keys(result.deletedAt ?? {});
    if (keys.length === 0) {
      return;
    }
    try {
      await callEachSlotPart(this.env, keys, (shard, group) =>
        shard.readKeysHeld(group, row.expires_at + ABSENT_HOLD_GRACE_MS),
      );
    } catch (error) {
      log("warn", "saga could not hold its deleted keys", {
        sagaRef: logRef(row.id),
        ...errorFields(error),
      });
    }
  }

  private async sendTransfer(
    row: SagaRow,
    sent: Extract<Sent, { kind: "transfer" }>,
    requestId: string,
  ): Promise<Outcome> {
    const transfer = sent.transfer;
    const done: Outcome = {
      kind: "applied",
      result: { transferId: transfer.transferId },
    };
    let result: Result<unknown>;
    if (sent.approvalTtlMs !== null) {
      const proposed = await this.transfers.propose(transfer, requestId, {
        client: row.client,
        ttlMs: sent.approvalTtlMs,
      });
      if (proposed.ok && proposed.value.status === "pending_approval") {
        return { kind: "wait", why: "approval" };
      }
      result = proposed;
    } else {
      const local = await this.transferOnOneShard(
        row.client,
        transfer,
        requestId,
      );
      result =
        local === null
          ? await this.transfers.run(transfer, requestId, row.client)
          : { ok: true, value: local };
    }
    if (result.ok) {
      return done;
    }
    return this.transferFailure(result.error, sent.approvalTtlMs !== null);
  }

  private transferFailure(failure: Failure, approval: boolean): Outcome {
    if (failure.code === "client_suspended") {
      return { kind: "wait", why: "client_suspended" };
    }
    if (failure.code === "transfer_in_progress" && approval) {
      // Approved and being committed, or another attempt waits.
      return { kind: "wait", why: "approval" };
    }
    if (TRANSFER_DEFINITE.has(failure.code)) {
      return { kind: "failed", failure };
    }
    return { kind: "unknown", failure };
  }

  /**
   * Both accounts on one shard: the transfer there, as the route runs it
   * (routes/ledger.ts). Null when it must go through its coordinator.
   */
  private async transferOnOneShard(
    client: string,
    transfer: TransferRequest,
    requestId: string,
  ): Promise<TransferOutcome | null> {
    try {
      const outcome = await callSharedOwner(
        this.env,
        [transfer.fromAccount, transfer.toAccount],
        (shard) => shard.transfer(transfer, requestId, client),
      );
      return outcome === NOT_COLOCATED ? null : outcome;
    } catch (error) {
      if (
        error instanceof DomainError &&
        error.code === "transfer_in_progress"
      ) {
        return null;
      }
      throw error;
    }
  }

  /** Whether a proposed transfer still waits for an operator's decision. */
  private async stillAwaiting(transferId: string): Promise<boolean> {
    try {
      const status = await this.transfers.status(transferId);
      return (
        status !== null &&
        (status.status === "pending_approval" ||
          status.status === "approved" ||
          status.status === "preparing" ||
          status.status === "committing")
      );
    } catch {
      // Not known: send the proposal again, which answers where it stands.
      return false;
    }
  }

  // Checks and bookkeeping.

  /**
   * Whether the saga's credential (or, for a compensation, its client)
   * still stands. "unknown" when its records cannot be read: the step is
   * not started on a credential that may have been revoked (I75), and is
   * tried again after a backoff, which reads them again.
   */
  private async lapse(
    row: SagaRow,
    clientOnly: boolean,
  ): Promise<CredentialLapse | "unknown" | "oauth_off"> {
    const credential = JSON.parse(row.credential) as RecordedCredential;
    try {
      // An OAuth grant's requests are refused while OAuth is off, so its
      // saga takes no step either. Read as stored, never the fallback a
      // KV outage gives, which would read as off.
      if (
        !clientOnly &&
        credential.grantId !== null &&
        !(await storedConfig(this.env)).oauthEnabled
      ) {
        return "oauth_off";
      }
      return await credentialLapse(
        this.env,
        row.client,
        credential,
        Date.now(),
        clientOnly,
        async () => {
          const grants = await withRetry(() =>
            budgetStub(this.env, row.client).oauthGrants(),
          );
          return grants.flatMap((grant) => {
            const parsed: unknown = JSON.parse(grant.record);
            return isObject(parsed) && typeof parsed["id"] === "string"
              ? [parsed["id"]]
              : [];
          });
        },
      );
    } catch (error) {
      log("warn", "saga credential not checked", {
        sagaRef: logRef(row.id),
        ...errorFields(error),
      });
      return "unknown";
    }
  }

  private waitFor(id: string, why: SagaWait): void {
    const now = Date.now();
    this.sql.exec(
      `UPDATE sagas SET waiting = ?, due_at = ?, updated_at = ?
       WHERE id = ? AND state IN ('running', 'compensating')`,
      why,
      now + SAGA_WAIT_MS,
      now,
      id,
    );
  }

  /**
   * A try that failed: counted; due again after a backoff, or, at
   * MAX_SAGA_ATTEMPTS, stuck.
   */
  private retryLater(
    row: SagaRow,
    index: number,
    failure: Failure,
    column: "error" | "comp_error",
  ): void {
    const attempts = row.attempts + 1;
    this.storage.transactionSync(() => {
      if (attempts >= MAX_SAGA_ATTEMPTS) {
        this.stick(row, index, failure, column);
        return;
      }
      this.sql.exec(
        `UPDATE saga_steps SET ${column === "error" ? "error" : "comp_error"} = ?
         WHERE saga_id = ? AND idx = ?`,
        JSON.stringify(failure),
        row.id,
        index,
      );
      const now = Date.now();
      this.sql.exec(
        `UPDATE sagas SET attempts = ?, waiting = NULL, due_at = ?,
           updated_at = ?
         WHERE id = ? AND state IN ('running', 'compensating')`,
        attempts,
        recoveryDueAt(now, attempts, RETRY_BASE_MS, RETRY_MAX_MS),
        now,
        row.id,
      );
    });
  }

  /** Stuck: nothing more by itself, until an operator retries or abandons. */
  private stick(
    row: SagaRow,
    index: number,
    failure: Failure,
    column: "error" | "comp_error",
    reason: SagaStuckReason = "failing",
  ): void {
    const now = Date.now();
    this.sql.exec(
      `UPDATE saga_steps SET ${column === "error" ? "error" : "comp_error"} = ?
       WHERE saga_id = ? AND idx = ?`,
      JSON.stringify(failure),
      row.id,
      index,
    );
    this.sql.exec(
      `UPDATE sagas SET state = 'stuck', attempts = ?, waiting = NULL,
         due_at = NULL, updated_at = ?, stuck_reason = ?
       WHERE id = ? AND state IN ('running', 'compensating')`,
      MAX_SAGA_ATTEMPTS,
      now,
      reason,
      row.id,
    );
    log("warn", "saga stuck", {
      sagaRef: logRef(row.id),
      step: index,
      failure: failure.code,
      inDoubt: reason === "in_doubt",
    });
  }

  private end(id: string, from: SagaState, to: SagaState): void {
    const now = Date.now();
    this.sql.exec(
      `UPDATE sagas SET state = ?, finished_at = ?, updated_at = ?,
         waiting = NULL, due_at = ?
       WHERE id = ? AND state = ?`,
      to,
      now,
      now,
      now,
      id,
      from,
    );
  }

  /**
   * Gives back, once, the budget reserved for what never ran: the action
   * of a step not applied, the compensation of a step whose compensation
   * was never sent. A step still `compensating` (an abandoned saga's) may
   * have had its compensation applied, its outcome unknown: its
   * reservation stays counted, as the budget must never under-count.
   * Best effort: a reservation not given back stays counted.
   */
  private async releaseUnused(row: SagaRow): Promise<void> {
    const now = Date.now();
    const { rowsWritten } = this.sql.exec(
      `UPDATE sagas SET released = 1, due_at = ?
       WHERE id = ? AND released = 0`,
      (row.finished_at ?? now) + SAGA_RETENTION_MS,
      row.id,
    );
    if (rowsWritten === 0) {
      return;
    }
    const steps = this.steps(row.id);
    const unused = (JSON.parse(row.reservations) as SagaReservation[]).filter(
      (reservation) => {
        const state = steps[reservation.step]?.state ?? "skipped";
        return reservation.part === "action"
          ? state === "pending" || state === "failed" || state === "skipped"
          : state !== "compensated" && state !== "compensating";
      },
    );
    await Promise.all(
      unused.map(async (reservation) => {
        const release = {
          kind: reservation.kind,
          windowStart: reservation.windowStart,
          amount: reservation.amount,
          ...(reservation.ref === undefined ? {} : { ref: reservation.ref }),
        };
        try {
          // Not retried: a release without a ref is not idempotent, and
          // one that fails leaves only the window's count high.
          await budgetStub(this.env, reservation.name).release(release);
        } catch (error) {
          log("warn", "saga budget not given back", {
            sagaRef: logRef(row.id),
            ...errorFields(error),
          });
        }
      }),
    );
  }

  /** The keys' items now, one read per slot (per part of one). */
  private async readItems(
    keys: readonly string[],
  ): Promise<Map<string, KvItem>> {
    const views = await callEachSlotPart(this.env, keys, (shard, group) =>
      shard.readKeys(group, null),
    );
    return new Map(
      views.flatMap(({ value }) => value.items.map((item) => [item.key, item])),
    );
  }

  private row(id: string): SagaRow | null {
    if (!this.tables()) {
      return null;
    }
    return (
      this.sql
        .exec<SagaRow>("SELECT * FROM sagas WHERE id = ?", id)
        .toArray()[0] ?? null
    );
  }

  private steps(id: string): Step[] {
    return this.sql
      .exec<StepRow>(
        `SELECT idx, action, compensation, state, attempt, sent, result,
                error, comp_sent, comp_error, comp_attempt
         FROM saga_steps WHERE saga_id = ? ORDER BY idx`,
        id,
      )
      .toArray()
      .map((row) => ({
        idx: row.idx,
        action: JSON.parse(row.action) as SagaAction,
        compensation: JSON.parse(row.compensation) as SagaCompensation,
        state: row.state,
        attempt: row.attempt,
        sent: row.sent === null ? null : (JSON.parse(row.sent) as Sent),
        result:
          row.result === null ? null : (JSON.parse(row.result) as StepResult),
        error: row.error === null ? null : (JSON.parse(row.error) as Failure),
        compSent:
          row.comp_sent === null ? null : (JSON.parse(row.comp_sent) as Sent),
        compError:
          row.comp_error === null
            ? null
            : (JSON.parse(row.comp_error) as Failure),
        compAttempt: row.comp_attempt,
      }));
  }

  private viewOf(row: SagaRow): SagaView {
    return {
      id: row.id,
      client: row.client,
      state: row.state,
      position: row.position,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
      finishedAt: row.finished_at,
      waiting: row.waiting,
      cancel: row.cancel,
      failure:
        row.failure === null
          ? null
          : (JSON.parse(row.failure) as SagaView["failure"]),
      attempts: row.attempts,
      stuckReason: row.state === "stuck" ? row.stuck_reason : null,
      steps: this.steps(row.id).map(stepView),
      note: row.note,
    };
  }

  /** A new id naming this pool object. */
  private newId(): string {
    return newPooledId("sg", this.poolIndex());
  }
}

/**
 * A step's conditions with `{ step }` replaced by the version that step
 * left (each was checked, when the saga was submitted, to name an earlier
 * key-value step that writes the key: `before` is the first step it may
 * not name).
 */
function resolveReads(
  reads: readonly SagaRead[],
  steps: readonly Step[],
  before: number,
): KvRead[] {
  return reads.map((read) => {
    const version = read.version;
    if (version === null || typeof version === "number") {
      return { key: read.key, version };
    }
    const named = version.step < before ? steps[version.step] : undefined;
    const versions = named?.result?.versions ?? {};
    const written = Object.hasOwn(versions, read.key)
      ? (versions[read.key] ?? null)
      : undefined;
    if (written === undefined) {
      throw new DomainError(
        "invalid_request",
        "a condition names a step that did not write the key",
      );
    }
    return { key: read.key, version: written };
  });
}

/** Why a request in doubt is not sent again (SAGA_RESEND_LIMIT_MS). */
const TOO_LATE: Failure = {
  code: "unavailable",
  reason:
    "the outcome of this request is not known, and its idempotency record may have expired: an operator decides (docs/runbook.md, Stuck sagas)",
};

/**
 * Whether a stored request has been sent before, so that what comes back
 * now may be about an earlier send. A key-value request: once it left
 * (`sentAt`); a transfer: once stored (its id makes any send safe).
 */
function wasSent(sent: Sent | null): boolean {
  return sent !== null && (sent.kind !== "kv" || sent.sentAt !== null);
}

/**
 * Whether a stored request never left this object: held by maintenance
 * mode or at the client's gate before its first send. Nothing of it can
 * have been applied.
 */
function neverLeft(sent: Sent | null): boolean {
  if (sent === null) {
    return false;
  }
  return sent.kind === "kv" ? sent.sentAt === null : sent.leftAt === null;
}

/** Whether a key-value request in doubt is past being sent again. */
function tooLateToResend(sent: Sent, now: number): boolean {
  return (
    sent.kind === "kv" &&
    sent.sentAt !== null &&
    now - sent.sentAt >= SAGA_RESEND_LIMIT_MS
  );
}

/**
 * A resend's answer: a refusal on a version (a conflict) may be about
 * what an earlier attempt of the same request wrote, so it settles
 * nothing: the saga is stuck, in doubt, for an operator. Never `failed`,
 * which would skip compensating it, nor `replan`.
 */
function doubtOnResend(sent: Sent, outcome: Outcome): Outcome {
  if (outcome.kind === "contended") {
    // This send wrote nothing, but it says nothing of an earlier one:
    // the same request again, later.
    return { kind: "unknown", failure: outcome.failure };
  }
  if (
    sent.kind === "kv" &&
    (outcome.kind === "failed" || outcome.kind === "replan") &&
    (outcome.failure.code === "transaction_conflict" ||
      outcome.failure.code === "precondition_failed")
  ) {
    return { kind: "in_doubt", failure: outcome.failure };
  }
  return outcome;
}

/** The activity facts of one step's send: the submission's, re-routed. */
function stepFacts(
  facts: GateFacts,
  route: string,
  requestId: string,
  keys: number | null,
): GateFacts {
  return {
    route,
    method: "POST",
    requestId,
    clientRequestId: facts.clientRequestId,
    idempotencyKeyRef: facts.idempotencyKeyRef,
    auth: facts.auth,
    tokenId: facts.tokenId,
    grantId: facts.grantId,
    keys,
  };
}

function statusOf(outcome: Outcome): {
  status: number;
  error: string | null;
} {
  switch (outcome.kind) {
    case "applied":
      return { status: 200, error: null };
    case "wait":
      return outcome.why === "approval"
        ? { status: 202, error: null }
        : { status: 403, error: "client_suspended" };
    case "unknown":
      return { status: 503, error: outcome.failure.code };
    default:
      return { status: 409, error: outcome.failure.code };
  }
}

function stepView(step: Step): SagaStepView {
  const action = step.action;
  const compensation = step.compensation;
  return {
    index: step.idx,
    kind: action.kind,
    state: step.state,
    ...(action.kind === "kv"
      ? { keys: actionKeys(action) }
      : { transfer: action.transfer }),
    ...(step.result?.versions === undefined
      ? {}
      : { versions: step.result.versions }),
    compensation: compensation.kind,
    ...(compensation.kind === "transfer"
      ? {
          compensationTransferId: compensation.transfer.transferId,
          compensationTransfer: compensation.transfer,
        }
      : {}),
    ...(compensation.kind === "kv"
      ? { compensationKeys: actionKeys(compensation) }
      : compensation.kind === "restore" && action.kind === "kv"
        ? { compensationKeys: action.writes.map((write) => write.key) }
        : {}),
    ...(step.error === null ? {} : { error: step.error }),
    ...(step.compError === null ? {} : { compensationError: step.compError }),
  };
}
