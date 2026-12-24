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
 *
 * The engine is one class chain, one file each: saga-store.ts
 * (SagaStore: the tables, rows and bookkeeping writes), saga-sends.ts
 * (SagaSends: sending a step or a compensation through the client's
 * gate), and here SagaEngine: recording, driving, compensating,
 * cancelling and resolving sagas. What a saga is (its plan, states,
 * views and limits) is in saga-types.ts.
 */

import { MAX_SAGA_STEPS } from "../core/limits";
import { DomainError, type Failure } from "../core/errors";
import { bindingOf, type ClientBinding } from "../core/client-id";
import { startedBy } from "../core/credentials";
import { sha256Hex } from "../core/digest";
import { errorFields, log, logRef } from "../core/log";
import { budgetStub } from "../cluster/residency";
import type { KvItem, KvRead, KvWrite } from "../kv/kv";
import { credentialStanding, type CredentialStanding } from "./gate";
import {
  MAX_OPEN_SAGAS_PER_CLIENT,
  SAGA_RETENTION_MS,
  MAX_CONFLICT_RETRIES,
  MAX_STEP_RECORD_BYTES,
  SAGA_RESEND_LIMIT_MS,
  type SagaRead,
  type SagaReservation,
  type SagaSubmission,
  type SagaCancel,
  type SagaView,
} from "./saga-types";
import {
  RETRY_BASE_MS,
  type SagaRow,
  type Step,
  type Sent,
  type Outcome,
  isOpen,
  isEnded,
  failureOf,
  actionKeys,
} from "./saga-store";
import { SagaSends, unplanned, type Unplanned } from "./saga-sends";

export {
  DEFAULT_SAGA_TTL_SECONDS,
  MAX_CONFLICT_RETRIES,
  MAX_OPEN_SAGAS_PER_CLIENT,
  MAX_SAGA_ATTEMPTS,
  MAX_SAGA_STEPS,
  MAX_SAGA_TTL_SECONDS,
  MAX_STEP_RECORD_BYTES,
  MIN_SAGA_TTL_SECONDS,
  SAGA_ID_PATTERN,
  SAGA_LEASE_MS,
  SAGA_RESEND_LIMIT_MS,
  SAGA_RETENTION_MS,
  SAGA_STATE_PATTERN,
  SAGA_STATES,
  SAGA_WAIT_MS,
  sagaPoolKey,
  sagaStateOf,
  validateSagaId,
  type KvAction,
  type SagaAction,
  type SagaCancel,
  type SagaCompensation,
  type SagaRead,
  type SagaReservation,
  type SagaState,
  type SagaStepPlan,
  type SagaStepState,
  type SagaStepView,
  type SagaStuckReason,
  type SagaSubmission,
  type SagaTransfers,
  type SagaView,
  type SagaWait,
  type SagaWrite,
  type TransferAction,
  type VersionRef,
} from "./saga-types";

/** Most steps one run takes before it hands over to the alarm. */
const MAX_ROUNDS = 4 * MAX_SAGA_STEPS + 8;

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

/** A step held back because its credential's records could not be read. */
const CREDENTIAL_UNCHECKED: Failure = {
  code: "unavailable",
  reason:
    "the credential that started the saga could not be checked; tried again later",
};

/**
 * The sagas of one coordinator object. Storage is synchronous; `drive`
 * calls the shards, other coordinators (transfers) and the client's
 * Budget object (its gate).
 */
export class SagaEngine extends SagaSends {
  /** The sagas a run of this instance drives now (an eviction ends them). */
  private readonly driving = new Set<string>();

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
          .exec<{ id: string; fingerprint: string; credential: string }>(
            `SELECT id, fingerprint, credential FROM sagas
             WHERE client = ? AND idempotency_key = ?`,
            submission.client,
            submission.idempotencyKey,
          )
          .toArray()[0] ?? null;
      if (existing !== null) {
        const { clientId, clientCreatedAt } = submission.credential;
        if (
          existing.fingerprint !== submission.fingerprint ||
          // An earlier client of the name started it: not this one's.
          !startedBy(existing.credential, bindingOf(clientId, clientCreatedAt))
        ) {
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

  /**
   * Asks a running saga to stop and compensate what it applied: at once
   * unless a step is in doubt or waits for an approval, which is resolved
   * first. Changes nothing for a saga compensating, stuck or ended.
   * Repeating it answers the same. With `caller`, a saga an earlier client
   * of the name started is `not_found`, as another client's is.
   * @returns whether this call asked it.
   */
  cancel(
    id: string,
    client: string | null,
    by: SagaCancel,
    caller?: ClientBinding,
  ): boolean {
    return this.storage.transactionSync(() => {
      const row = this.row(id);
      if (
        row === null ||
        (client !== null && row.client !== client) ||
        !startedBy(row.credential, caller)
      ) {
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
        // Due now, as any ended saga (`end`): the alarm gives back the
        // budget its steps did not use, then keeps it for the retention.
        // (Review: due a day later, the budget stayed counted till then.)
        now,
        note,
        id,
      );
      return true;
    });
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
      // A storage failure: the alarm, due already, carries on (and counts
      // no attempt for it).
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
      case "unread":
        // Nothing sent, so nothing in doubt: no attempt is counted, which
        // could end in stuck. The lease has the alarm read again, until
        // the deadline, which compensates.
        this.sql.exec(
          `UPDATE saga_steps SET error = ?
           WHERE saga_id = ? AND idx = ? AND state = 'pending'`,
          JSON.stringify(outcome.failure),
          row.id,
          current.idx,
        );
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
         position = ?, failure = COALESCE(?, failure), cancel = COALESCE(?, cancel),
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
  ): Promise<Outcome | Unplanned> {
    let sent = step.sent;
    // Sent before, with no answer: what comes back now may be about an
    // earlier attempt that landed.
    const resend = step.state === "running" && wasSent(sent);
    if (resend && sent !== null && tooLateToResend(sent, Date.now())) {
      return { kind: "in_doubt", failure: TOO_LATE };
    }
    if (step.state === "pending" || sent === null) {
      const planned = await this.plan(row, step, steps);
      if ("failure" in planned) {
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
   * kept and every written key conditioned on the version read. Keys
   * that cannot be read leave the step pending, or fail it when the
   * refusal is final (`unplanned`).
   */
  private async plan(
    row: SagaRow,
    step: Step,
    steps: readonly Step[],
  ): Promise<Sent | Unplanned> {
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
    let items: Map<string, KvItem>;
    try {
      items = await this.readItems(actionKeys(action));
    } catch (error) {
      const index: number = step.idx;
      log("warn", "saga step could not read its keys", {
        sagaRef: logRef(row.id),
        step: index,
        ...errorFields(error),
      });
      return unplanned(error);
    }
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

  // Checks and bookkeeping.

  /**
   * Whether the saga's credential (or, for a compensation, its client)
   * still stands. "unknown" when its records cannot be read: the step is
   * not started on a credential that may have been revoked (I75), and is
   * tried again after a backoff, which reads them again.
   */
  private lapse(
    row: SagaRow,
    clientOnly: boolean,
  ): Promise<CredentialStanding> {
    return credentialStanding(
      this.env,
      row.client,
      row.credential,
      clientOnly,
      { kind: "saga", id: row.id },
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
