/**
 * The sagas' storage (sagas.ts): their tables, created by a pool object's
 * first saga; the rows and the shapes stored in them (a step's exact
 * request as sent, its result); reading a saga and its steps and showing
 * them; and the bookkeeping writes every part of the engine makes (wait,
 * retry later, stuck, ended). The first class of the saga engine's chain:
 * SagaStore, then SagaSends (saga-sends.ts), then SagaEngine (sagas.ts).
 */

import type { ClientBinding } from "../core/client-id";
import { startedBy } from "../core/credentials";
import { newPooledId } from "../core/ids";
import { DomainError, type Failure, type Result } from "../core/errors";
import { log, logRef } from "../core/log";
import { recoveryDueAt } from "../core/retry";
import { keysOf, type KvRead, type KvWrite } from "../kv/kv";
import type { TransferRequest } from "../ledger/ledger";
import type { KvTxnOutcome, KvTxnRequest } from "./kv-commits";
import {
  MAX_SAGA_ATTEMPTS,
  SAGA_WAIT_MS,
  SAGA_LEASE_MS,
  type KvAction,
  type SagaAction,
  type SagaCompensation,
  type SagaState,
  type SagaStepState,
  type SagaStuckReason,
  type SagaCancel,
  type SagaWait,
  type SagaStepView,
  type SagaView,
  type SagaTransfers,
} from "./saga-types";

/** The most sagas one listing answers. */
const SAGA_LIST_LIMIT = 100;

/** The spacing of retries after a failure. */
export const RETRY_BASE_MS = 2_000;
export const RETRY_MAX_MS = 5 * 60_000;

/**
 * The sagas' tables, created by the first use of sagas in a pool object
 * (`SagaStore.createTables`), not by a coordinator migration: a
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

export type SagaRow = {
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

export type StepRow = {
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
export interface Step {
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
export interface PriorValue {
  readonly key: string;
  readonly value: string | null;
  readonly expiresAt: number | null;
}

/** The exact request of a step or compensation, as sent. */
export type Sent =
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
export interface StepResult {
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
export type Outcome =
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

export function isOpen(state: SagaState): boolean {
  return state === "running" || state === "compensating";
}

export function isEnded(state: SagaState): boolean {
  return (
    state === "completed" || state === "compensated" || state === "abandoned"
  );
}

export function failureOf(error: unknown): Failure {
  if (error instanceof DomainError) {
    return { code: error.code, reason: error.message };
  }
  return {
    code: "unavailable",
    reason: "a shard or coordinator could not be reached; tried again later",
  };
}

/** The keys a key-value action touches, written first, each once. */
export function actionKeys(action: KvAction): string[] {
  return [...new Set(keysOf(action))];
}

/**
 * The sagas of one coordinator object, as stored: the first class of the
 * saga engine's chain (see sagas.ts); abstract, like all but the last.
 */
export abstract class SagaStore {
  /**
   * True once this instance has seen the sagas' tables: only `submit`
   * creates them, so an object that never had a saga has none, and
   * nothing here reads or creates them. Never cached false: one statement
   * each time it is asked, which costs what the question costs anyway.
   */
  private present = false;

  constructor(
    protected readonly storage: DurableObjectStorage,
    protected readonly env: Cloudflare.Env,
    private readonly poolIndex: () => number,
    protected readonly runKv: (
      request: KvTxnRequest,
      requestId: string,
    ) => Promise<Result<KvTxnOutcome>>,
    protected readonly transfers: SagaTransfers,
  ) {}

  protected get sql(): SqlStorage {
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
  protected createTables(): void {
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
   * One saga; with `client`, only that client's (null otherwise), and
   * with `caller`, not one an earlier client of its name started.
   */
  view(
    id: string,
    client: string | null,
    caller?: ClientBinding,
  ): SagaView | null {
    const row = this.row(id);
    if (
      row === null ||
      (client !== null && row.client !== client) ||
      !startedBy(row.credential, caller)
    ) {
      return null;
    }
    return this.viewOf(row);
  }

  /**
   * Sagas, newest first (by the order they were recorded), 100 at most:
   * one client's (with `caller`, not those an earlier client of its name
   * started), or with `client` null every one here, the stuck ones
   * first; with `state`, only those.
   */
  list(
    client: string | null,
    state: SagaState | null,
    caller?: ClientBinding,
  ): SagaView[] {
    if (!this.tables()) {
      return [];
    }
    const listed: SagaView[] = [];
    // Read one by one: the limit counts the caller's own.
    for (const row of this.sql.exec<SagaRow>(
      `SELECT * FROM sagas
         WHERE (? IS NULL OR client = ?) AND (? IS NULL OR state = ?)
         ORDER BY CASE WHEN ? IS NULL AND state = 'stuck' THEN 0 ELSE 1 END,
           seq DESC`,
      client,
      client,
      state,
      state,
      client,
    )) {
      if (startedBy(row.credential, caller)) {
        listed.push(this.viewOf(row));
        if (listed.length === SAGA_LIST_LIMIT) {
          break;
        }
      }
    }
    return listed;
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
   * An open saga due no sooner than SAGA_LEASE_MS from now: the alarm
   * leaves it to the run driving it, which sets its due time as it stops.
   */
  protected lease(id: string, now: number): void {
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

  protected waitFor(id: string, why: SagaWait): void {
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
  protected retryLater(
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
  protected stick(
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

  protected end(id: string, from: SagaState, to: SagaState): void {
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

  protected row(id: string): SagaRow | null {
    if (!this.tables()) {
      return null;
    }
    return (
      this.sql
        .exec<SagaRow>("SELECT * FROM sagas WHERE id = ?", id)
        .toArray()[0] ?? null
    );
  }

  protected steps(id: string): Step[] {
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
  protected newId(): string {
    return newPooledId("sg", this.poolIndex());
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
