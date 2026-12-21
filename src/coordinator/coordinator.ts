/**
 * Coordinator: runs two-phase commit for cross-shard transfers over the two
 * accounts' shards, and is the single place where a transfer's outcome is
 * decided. Each transfer id belongs to exactly one coordinator object, one
 * of a fixed pool (see coordinatorName), which keeps one record per
 * transfer.
 *
 * Why a pool. Reaching a Durable Object that has never existed costs a
 * global lookup, about as long as the whole protocol. One object per
 * transfer paid that on every transfer; pool objects are long-lived, so it
 * is paid once per object. Objects of the earlier scheme (named by the
 * transfer id itself) still answer for the transfers they began.
 *
 * One RPC surface, split by area: `Coordinator` is the last of a chain of
 * classes, one file each, each extending the one before it and adding
 * one area's RPCs with the helpers only that area uses:
 *  - transfers.ts, CoordinatorTransfers: transfers' two-phase commit,
 *    the in-doubt answers to shards, recovery;
 *  - approvals.ts, CoordinatorApprovals: transfers waiting for an
 *    operator's approval, and the pool object's index;
 *  - here, Coordinator: the class the COORDINATOR binding serves, its
 *    schema, the alarm, and the engines it runs beside transfers:
 *    multi-slot key-value commits (kv-commits.ts), change sets
 *    (changesets.ts) and sagas (sagas.ts).
 * Workers RPC serves every public method of the prototype chain, so
 * callers see one class, as before the split. Members a later class
 * uses are protected; the rest stay private to their class.
 */

import type { ClientBinding } from "../core/client-id";
import { poolIndexOf } from "../core/ids";
import { capture, DomainError, type Result } from "../core/errors";
import type { TransferOutcome } from "../ledger/ledger";
import {
  KV_COMMITTED_MIGRATION,
  KV_COMMITTED_WITHOUT_ROWID_MIGRATION,
  KV_TXNS_MIGRATION,
  KvTxnEngine,
  type KvTxnOutcome,
  type KvTxnRequest,
} from "./kv-commits";
import type { KvPartRef } from "../kv/txn";
import { CLIENT_KEY_RETENTION_MS } from "../kv/kv";
import { runMigrations, type Migration } from "../core/migrations";
import {
  ChangesetEngine,
  CHANGESETS_MIGRATION,
  DISCARDS_MIGRATION,
  PROPOSED_FROM_MIGRATION,
  WRITE_SINCE_MIGRATION,
  CREDENTIAL_MIGRATION,
  CHANGESET_ID_PATTERN,
  type ChangesetProposal,
  type ChangesetReview,
  type ChangesetView,
} from "./changesets";
import type { GateFacts } from "./gate";
import {
  SagaEngine,
  SAGA_ID_PATTERN,
  sagaPoolKey,
  type SagaState,
  type SagaSubmission,
  type SagaTransfers,
  type SagaView,
} from "./sagas";
import { coordinatorStub, holdIfStranded } from "../cluster/residency";
import { withRetry } from "../core/retry";
import {
  COORDINATOR_POOL_SIZE,
  coordinatorName,
  MAX_PREPARE_RECOVERY_ATTEMPTS,
  MAX_RECOVERY_DELAY_MS,
  nextAttempt,
  RECOVERY_DELAY_MS,
  type Decision,
} from "./transfers";
import {
  APPROVAL_ID_PATTERN,
  CoordinatorApprovals,
  type ProposeOutcome,
  type TransferStatus,
} from "./approvals";

export {
  COORDINATOR_POOL_SIZE,
  coordinatorName,
  MAX_PREPARE_RECOVERY_ATTEMPTS,
  nextAttempt,
  RECOVERY_DELAY_MS,
  TXN_RETENTION_MS,
  type ApprovalRecord,
  type ApprovalRequest,
  type ApprovalState,
  type Decision,
  type TxnRecord,
  type TxnState,
} from "./transfers";
export {
  APPROVAL_ID_PATTERN,
  statusOf,
  validateApprovalId,
  type ProposeOutcome,
  type TransferStatus,
  type TransferStatusName,
} from "./approvals";

/**
 * The coordinator that keeps the change set `id`. The data route asks it
 * only for the caller's own change set (`changesetStatus` with the
 * client), the admin routes for any.
 * @throws DomainError `not_found` for an id that names no pool object.
 */
export function coordinatorOfChangeset(
  env: Cloudflare.Env,
  id: string,
): DurableObjectStub<Coordinator> {
  return pooledCoordinator(env, CHANGESET_ID_PATTERN, id, "change set");
}

/**
 * The coordinator that keeps `client`'s sagas: every one of a client's in
 * one pool object, which counts them (coordinator/sagas.ts).
 */
export function sagaCoordinatorFor(
  env: Cloudflare.Env,
  client: string,
): DurableObjectStub<Coordinator> {
  return coordinatorFor(env, sagaPoolKey(client));
}

/**
 * The coordinator that keeps the saga `id`. The data routes ask it only
 * about the caller's own saga (with its client), the admin routes about
 * any.
 * @throws DomainError `not_found` for an id that names no pool object.
 */
export function coordinatorOfSaga(
  env: Cloudflare.Env,
  id: string,
): DurableObjectStub<Coordinator> {
  return pooledCoordinator(env, SAGA_ID_PATTERN, id, "saga");
}

/**
 * The coordinator that keeps the approval `approvalId`, as for change
 * sets and sagas.
 * @throws DomainError `not_found` for an id that names no pool object.
 */
export function coordinatorOfApproval(
  env: Cloudflare.Env,
  approvalId: string,
): DurableObjectStub<Coordinator> {
  return pooledCoordinator(env, APPROVAL_ID_PATTERN, approvalId, "approval");
}

/**
 * The pool object a pooled record's id names (an approval's, a change
 * set's, a saga's: core/ids.ts).
 * @throws DomainError `not_found` ("no such <noun>") for an id that names
 *   none.
 */
function pooledCoordinator(
  env: Cloudflare.Env,
  pattern: RegExp,
  id: string,
  noun: string,
): DurableObjectStub<Coordinator> {
  const index = poolIndexOf(pattern, id, COORDINATOR_POOL_SIZE);
  if (index === null) {
    throw new DomainError("not_found", `no such ${noun}`);
  }
  return coordinatorStub(env, `pool#${index}`);
}

/**
 * How long a finished multi-slot key-value commit's record is kept: past
 * the shards' own records of its parts (CLIENT_KEY_RETENTION_MS, on their
 * clocks), by more than two clocks differ. A retry while any part's record
 * still stands is then answered from this record, never begun again with
 * some parts remembered and others forgotten.
 */
export const KV_TXN_RETENTION_MS = CLIENT_KEY_RETENTION_MS + 5 * 60 * 1_000;

/** Transactions one alarm run recovers or purges, at most. */
const ALARM_BATCH = 32;

/** The coordinator object that owns `transferId`. */
export function coordinatorFor(
  env: Cloudflare.Env,
  transferId: string,
): DurableObjectStub<Coordinator> {
  return coordinatorStub(env, coordinatorName(transferId));
}

const COORDINATOR_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "transaction record",
    statements: [
      // Exactly one row: this object coordinates exactly one transfer id.
      `CREATE TABLE txn (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         transfer_id TEXT NOT NULL,
         from_account TEXT NOT NULL,
         to_account TEXT NOT NULL,
         amount INTEGER NOT NULL,
         state TEXT NOT NULL CHECK (state IN
           ('preparing', 'committing', 'committed', 'aborting', 'aborted')),
         failure_code TEXT,
         failure_reason TEXT,
         replayed INTEGER NOT NULL DEFAULT 0,
         request_id TEXT NOT NULL,
         recovery_attempts INTEGER NOT NULL DEFAULT 0,
         purge_at INTEGER
       )`,
    ],
  },
  {
    version: 2,
    name: "attempt number",
    statements: [
      "ALTER TABLE txn ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1",
    ],
  },
  {
    version: 3,
    name: "many transactions per object",
    statements: [
      // One row per transfer id. `due_at` is when the alarm must next look
      // at the row: to recover it while it is unfinished, to purge it once
      // finished. The object's one alarm is set to the earliest.
      `CREATE TABLE txns (
         transfer_id TEXT PRIMARY KEY,
         from_account TEXT NOT NULL,
         to_account TEXT NOT NULL,
         amount INTEGER NOT NULL,
         state TEXT NOT NULL CHECK (state IN
           ('preparing', 'committing', 'committed', 'aborting', 'aborted')),
         failure_code TEXT,
         failure_reason TEXT,
         replayed INTEGER NOT NULL DEFAULT 0,
         request_id TEXT NOT NULL,
         recovery_attempts INTEGER NOT NULL DEFAULT 0,
         purge_at INTEGER,
         attempt INTEGER NOT NULL,
         due_at INTEGER
       )`,
      "CREATE INDEX txns_by_due ON txns (due_at) WHERE due_at IS NOT NULL",
      // An object of the earlier scheme keeps its one transaction, due at
      // once if unfinished, so its alarm picks it up as before.
      `INSERT INTO txns
         (transfer_id, from_account, to_account, amount, state, failure_code,
          failure_reason, replayed, request_id, recovery_attempts, purge_at,
          attempt, due_at)
       SELECT transfer_id, from_account, to_account, amount, state,
              failure_code, failure_reason, replayed, request_id,
              recovery_attempts, purge_at, attempt,
              CASE WHEN state IN ('committed', 'aborted')
                   THEN COALESCE(purge_at, 0) ELSE 0 END
       FROM txn`,
      "DROP TABLE txn",
    ],
  },
  {
    version: 4,
    name: "multi-slot key-value transactions",
    statements: KV_TXNS_MIGRATION,
  },
  {
    version: 5,
    name: "the first attempt a record knew, and the legs lost to a restore",
    statements: [
      // NULL for a record from before: it counts as knowing every attempt.
      "ALTER TABLE txns ADD COLUMN known_since INTEGER",
      // A JSON array of account ids; NULL for none.
      "ALTER TABLE txns ADD COLUMN lost_accounts TEXT",
    ],
  },
  {
    version: 6,
    name: "committed key-value transactions remembered after their purge",
    statements: KV_COMMITTED_MIGRATION,
  },
  {
    version: 7,
    name: "remembered key-value transactions without a rowid",
    statements: KV_COMMITTED_WITHOUT_ROWID_MIGRATION,
  },
  {
    version: 8,
    name: "the client that sent each transfer",
    // Attribution (THREAT-MODEL.md, I28): handed to both legs' prepares,
    // and so to the entries their commits make. NULL for a record from
    // before: its legs record no client.
    statements: ["ALTER TABLE txns ADD COLUMN written_by TEXT"],
  },
  {
    version: 9,
    name: "transfers waiting for an operator's approval",
    statements: [
      // All NULL for a transfer that needs no approval, and for every
      // record from before approvals.
      "ALTER TABLE txns ADD COLUMN approval_id TEXT",
      "ALTER TABLE txns ADD COLUMN approval_state TEXT",
      "ALTER TABLE txns ADD COLUMN approval_client TEXT",
      "ALTER TABLE txns ADD COLUMN approval_requested_at INTEGER",
      "ALTER TABLE txns ADD COLUMN approval_expires_at INTEGER",
      "ALTER TABLE txns ADD COLUMN approval_held INTEGER NOT NULL DEFAULT 0",
      `CREATE UNIQUE INDEX txns_by_approval ON txns (approval_id)
       WHERE approval_id IS NOT NULL`,
    ],
  },
  {
    version: 10,
    name: "change sets waiting for an operator's review",
    // New tables only (coordinator/changesets.ts): code from before
    // ignores them, so a rollback runs as before (expand-then-contract).
    statements: CHANGESETS_MIGRATION,
  },
  {
    version: 11,
    name: "discarded branch proposals' keys",
    // A new table only (coordinator/changesets.ts): code from before
    // ignores it, and stages as before (expand-then-contract).
    statements: DISCARDS_MIGRATION,
  },
  {
    version: 12,
    name: "where a change set was proposed from",
    // A nullable column only (coordinator/changesets.ts PROPOSED_FROM_MIGRATION):
    // code from before never names it, and a row it stages reads as of
    // unknown origin (expand-then-contract).
    statements: PROPOSED_FROM_MIGRATION,
  },
  {
    version: 13,
    name: "where a change set's absent keys were read",
    // A nullable column only (coordinator/changesets.ts WRITE_SINCE_MIGRATION):
    // code from before never names it, and commits on the versions alone,
    // as it did (expand-then-contract).
    statements: WRITE_SINCE_MIGRATION,
  },
  {
    version: 14,
    name: "the credential that proposed a change set",
    // A nullable column only (coordinator/changesets.ts CREDENTIAL_MIGRATION):
    // code from before never names it, and applies as it did, unchecked
    // (expand-then-contract).
    statements: CREDENTIAL_MIGRATION,
  },
];

/**
 * The coordinator: the last class of its chain (see the module comment),
 * the one the COORDINATOR binding serves.
 */
export class Coordinator extends CoordinatorApprovals {
  /**
   * When the alarm is set for, as far as this instance knows; null when
   * unknown. Only to save storage writes: losing it on eviction just means
   * the alarm is set again.
   */
  private alarmAt: number | null = null;

  /** Multi-slot key-value transactions (coordinator/kv-commits.ts). */
  private readonly kv: KvTxnEngine;

  /** Change sets waiting for review (coordinator/changesets.ts). */
  private readonly changesets: ChangesetEngine;

  /** Sagas (coordinator/sagas.ts). */
  private readonly sagas: SagaEngine;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // Synchronous, so the schema is current before the first request runs
    // (and brings an object of the earlier scheme up to date): once per
    // instance, not on every RPC.
    runMigrations(ctx.storage, COORDINATOR_MIGRATIONS);
    this.kv = new KvTxnEngine(
      ctx.storage,
      env,
      {
        recoveryDelayMs: RECOVERY_DELAY_MS,
        maxRecoveryDelayMs: MAX_RECOVERY_DELAY_MS,
        maxPrepareRecoveryAttempts: MAX_PREPARE_RECOVERY_ATTEMPTS,
        retentionMs: KV_TXN_RETENTION_MS,
        nextAttempt,
      },
      () => this.armAlarm(),
    );
    this.changesets = new ChangesetEngine(
      ctx.storage,
      env,
      () => this.poolIndex(),
      (request, requestId) => this.kv.run(request, requestId),
      (txnId, failure) => this.kv.settleUndecided(txnId, failure),
    );
    this.sagas = new SagaEngine(
      ctx.storage,
      env,
      () => this.poolIndex(),
      (request, requestId) => this.kv.run(request, requestId),
      this.sagaTransfers(),
    );
  }

  // Sagas (coordinator/sagas.ts)

  /**
   * Records a saga, or finds the one its Idempotency-Key recorded
   * (`replayed`), and runs it as far as it goes now; the alarm does the
   * rest. Answers where it stands.
   */
  async startSaga(
    submission: SagaSubmission,
    requestId: string,
  ): Promise<Result<{ saga: SagaView; replayed: boolean }>> {
    const recorded = capture(() => this.sagas.submit(submission, requestId));
    if (!recorded.ok) {
      return recorded;
    }
    await this.armAlarm();
    await this.sagas.drive(recorded.value.id, requestId);
    await this.armAlarm();
    const saga = this.sagas.view(recorded.value.id, null);
    if (saga === null) {
      return {
        ok: false,
        error: { code: "not_found", reason: "no such saga" },
      };
    }
    return { ok: true, value: { saga, replayed: recorded.value.replayed } };
  }

  /**
   * One saga of `client`'s; null for none (or another client's, or, with
   * `caller`, one an earlier client of the name started). An open
   * one has the alarm armed for it (a no-op when it is already), so that
   * a saga left with no alarm (an object evicted between recording it and
   * arming it) is woken by its agent's next look.
   */
  async sagaStatus(
    id: string,
    client: string,
    caller?: ClientBinding,
  ): Promise<SagaView | null> {
    const saga = this.sagas.view(id, client, caller);
    if (
      saga !== null &&
      (saga.state === "running" || saga.state === "compensating")
    ) {
      await this.armAlarm();
    }
    return saga;
  }

  /**
   * `client`'s sagas here (with `caller`, not those an earlier client of
   * the name started), newest first; with `state`, only those.
   */
  listSagas(
    client: string,
    state: SagaState | null,
    caller?: ClientBinding,
  ): SagaView[] {
    return this.sagas.list(client, state, caller);
  }

  /**
   * Asks `client`'s running saga to stop and compensate what it applied,
   * and runs it as far as it goes now. Idempotent: `cancelled` says
   * whether this call asked it.
   */
  async cancelSaga(
    id: string,
    client: string,
    requestId: string,
    caller?: ClientBinding,
  ): Promise<Result<{ cancelled: boolean; saga: SagaView }>> {
    return this.cancelAs(id, client, requestId, caller);
  }

  /**
   * Every saga here (operators), stuck ones first, then newest first;
   * with `state`, only those.
   */
  listAllSagas(state: SagaState | null): SagaView[] {
    return this.sagas.list(null, state);
  }

  /** Any saga (operators). */
  sagaForReview(id: string): SagaView | null {
    return this.sagas.view(id, null);
  }

  /** An operator's cancel of any running saga. */
  async cancelSagaAsOperator(
    id: string,
    requestId: string,
  ): Promise<Result<{ cancelled: boolean; saga: SagaView }>> {
    return this.cancelAs(id, null, requestId);
  }

  /**
   * An operator's way out of a stuck saga: retry it (and run it as far as
   * it goes now) or abandon it. Idempotent: `changed` says whether this
   * call changed it.
   */
  async resolveSaga(
    id: string,
    action: "retry" | "abandon",
    note: string | null,
    requestId: string,
  ): Promise<Result<{ changed: boolean; saga: SagaView }>> {
    const changed = capture(() => this.sagas.resolve(id, action, note));
    if (!changed.ok) {
      return changed;
    }
    await this.armAlarm();
    if (changed.value && action === "retry") {
      await this.sagas.drive(id, requestId);
      await this.armAlarm();
    }
    const saga = this.sagas.view(id, null);
    if (saga === null) {
      return {
        ok: false,
        error: { code: "not_found", reason: "no such saga" },
      };
    }
    return { ok: true, value: { changed: changed.value, saga } };
  }

  private async cancelAs(
    id: string,
    client: string | null,
    requestId: string,
    caller?: ClientBinding,
  ): Promise<Result<{ cancelled: boolean; saga: SagaView }>> {
    const cancelled = capture(() =>
      this.sagas.cancel(
        id,
        client,
        client === null ? "operator" : "agent",
        caller,
      ),
    );
    if (!cancelled.ok) {
      return cancelled;
    }
    await this.armAlarm();
    await this.sagas.drive(id, requestId);
    await this.armAlarm();
    const saga = this.sagas.view(id, client, caller);
    if (saga === null) {
      return {
        ok: false,
        error: { code: "not_found", reason: "no such saga" },
      };
    }
    return { ok: true, value: { cancelled: cancelled.value, saga } };
  }

  /**
   * How a saga's transfer reaches its coordinator: this object itself
   * when the transfer id names it (a call to its own stub could wait on
   * itself), another pool object's stub otherwise. Each call idempotent:
   * keyed by the transfer id.
   */
  private sagaTransfers(): SagaTransfers {
    const own = (transferId: string): boolean =>
      coordinatorName(transferId) === `pool#${this.poolIndex()}`;
    return {
      run: async (transfer, requestId, by) =>
        own(transfer.transferId)
          ? this.run(transfer, requestId, by)
          : await withRetry(
              async (): Promise<Result<TransferOutcome>> =>
                await coordinatorFor(this.env, transfer.transferId).run(
                  transfer,
                  requestId,
                  by,
                ),
            ),
      propose: async (transfer, requestId, approval) =>
        own(transfer.transferId)
          ? this.propose(transfer, requestId, approval)
          : await withRetry(
              async (): Promise<Result<ProposeOutcome>> =>
                await coordinatorFor(this.env, transfer.transferId).propose(
                  transfer,
                  requestId,
                  approval,
                ),
            ),
      status: async (transferId) =>
        own(transferId)
          ? this.transferStatus(transferId)
          : await withRetry(
              async (): Promise<TransferStatus | null> =>
                await coordinatorFor(this.env, transferId).transferStatus(
                  transferId,
                ),
            ),
    };
  }

  // Change sets (coordinator/changesets.ts)

  /**
   * Stages a change set, or answers the one its Idempotency-Key staged
   * (`replayed`). Nothing is written or locked.
   */
  async proposeChangeset(
    proposal: ChangesetProposal,
  ): Promise<Result<{ changeset: ChangesetView; replayed: boolean }>> {
    const result = this.changesets.propose(proposal);
    await this.armAlarm();
    return result;
  }

  /**
   * Holds `client`'s `idempotencyKey` (a stored key, as the Worker made
   * it) against staging, for the discard of a branch being proposed
   * under it: false when a change set of the client's is staged under it
   * (ChangesetEngine.reserveDiscard). Repeating it answers the same.
   */
  reserveBranchDiscard(
    idempotencyKey: string,
    client: string,
    branch?: string,
    caller?: ClientBinding,
  ): boolean {
    return this.changesets.reserveDiscard(
      idempotencyKey,
      client,
      Date.now(),
      branch,
      caller,
    );
  }

  /**
   * One change set of `client`'s; null for none (or another client's, or,
   * with `caller`, one an earlier client of the name staged).
   */
  changesetStatus(
    id: string,
    client: string,
    caller?: ClientBinding,
  ): ChangesetView | null {
    return this.changesets.view(id, client, caller);
  }

  /** One change set with its staged values, for an operator. Read-only. */
  changesetForReview(id: string): ChangesetReview | null {
    return this.changesets.review(id);
  }

  /** The change sets waiting here (pending or being applied). Read-only. */
  listChangesets(): ChangesetView[] {
    return this.changesets.list();
  }

  /**
   * An operator's decision on a change set (approve before it expires, or
   * reject): exactly one of approve, reject and expiry takes effect. An
   * approved change set's commit runs here before the answer, as far as
   * it can (the alarm finishes what it cannot). Idempotent: deciding one
   * already decided answers where it stands, `decided: false`. An approve
   * of one an OAuth grant proposed while OAuth is off is refused
   * (`forbidden`) and decides nothing.
   */
  async decideChangeset(
    id: string,
    decision: "approve" | "reject",
    requestId: string,
    note: string | null = null,
    facts: GateFacts | null = null,
  ): Promise<Result<{ decided: boolean; changeset: ChangesetView }>> {
    if (decision === "approve") {
      const refusal = await this.changesets.approvalRefusal(id);
      if (refusal !== null) {
        return { ok: false, error: refusal };
      }
    }
    const decided = capture(() => this.changesets.decide(id, decision, note));
    if (!decided.ok) {
      return decided;
    }
    await this.armAlarm();
    if (decided.value && decision === "approve") {
      await this.changesets.apply(id, requestId, facts);
      await this.armAlarm();
    }
    const changeset = this.changesets.view(id, null);
    if (changeset === null) {
      return {
        ok: false,
        error: { code: "not_found", reason: "no such change set" },
      };
    }
    return { ok: true, value: { decided: decided.value, changeset } };
  }

  /** Runs a multi-slot key-value transaction. See coordinator/kv-commits.ts. */
  async runKv(
    request: KvTxnRequest,
    requestId: string,
  ): Promise<Result<KvTxnOutcome>> {
    return this.kv.run(request, requestId);
  }

  /**
   * A committed key-value transaction's sequences and note, for a replay
   * that answers from them (routes/undo.ts); null when it cannot.
   * Read-only.
   */
  kvCommittedNote(
    txnId: string,
    fingerprint: string,
  ): {
    readonly sequences: Readonly<Record<number, number>>;
    readonly note: string | null;
  } | null {
    return this.kv.committedNote(txnId, fingerprint);
  }

  /** Answers a shard about a prepared transaction part. Read-only. */
  resolveKv(ref: KvPartRef): Decision | "unknown" {
    return this.kv.resolve(ref);
  }

  /** The stored state of a key-value transaction. For tests. */
  kvStatus(txnId: string): { state: string; attempt: number } | null {
    return this.kv.status(txnId);
  }

  /** One phase of a key-value transaction. For tests. */
  async advanceKv(txnId: string): Promise<string> {
    return this.kv.advance(txnId);
  }

  /** Records a key-value transaction without running it. For tests. */
  beginKv(request: KvTxnRequest, requestId: string): string {
    return this.ctx.storage.transactionSync(
      () => this.kv.begin(request, requestId).state,
    );
  }

  /**
   * Recovery and cleanup. Looks at every transaction that is due: one that
   * has not finished inline (the caller went away, this object was
   * evicted, a shard was unreachable) has its outstanding phase repeated;
   * a finished one is deleted once its retention time has passed.
   *
   * Never throws: failures are logged, the transaction is given a later
   * due time with exponential backoff, and the alarm is set again.
   */
  override async alarm(): Promise<void> {
    this.alarmAt = null;
    // An object of the deployment's earlier jurisdiction (residency.ts).
    const held = await holdIfStranded(this.ctx, this.env, this.env.COORDINATOR);
    if (held !== null) {
      this.alarmAt = held;
      return;
    }
    const now = Date.now();
    const due = this.sql
      .exec<{ transfer_id: string }>(
        `SELECT transfer_id FROM txns WHERE due_at <= ?
         ORDER BY due_at LIMIT ?`,
        now,
        ALARM_BATCH,
      )
      .toArray();
    this.kv.forgetCommitted(now);
    await Promise.all([
      ...due.map((row) => this.recover(row.transfer_id, now)),
      ...this.kv
        .due(now, ALARM_BATCH)
        .map((txnId) => this.kv.recover(txnId, now)),
      ...this.changesets
        .due(now, ALARM_BATCH)
        .map((id) => this.changesets.recover(id, now)),
      ...this.sagas
        .due(now, ALARM_BATCH)
        .map((id) => this.sagas.recover(id, now)),
    ]);
    await this.armAlarm();
  }

  /**
   * When the agents' work is next due: change sets, and sagas where their
   * tables exist (coordinator/saga-store.ts creates them with an object's
   * first saga). One statement each time, so a transfer re-arming the alarm at
   * each step pays nothing for sagas: until the tables are seen, the
   * change sets' due time and whether the tables exist, together (and
   * where they do, a second statement once, the sagas' due time: an
   * instance fresh after an eviction or a deploy still wakes the sagas
   * it holds); then both due times together.
   */
  private agentsDue(): number | null {
    if (this.sagas.known) {
      return this.sql
        .exec<{ next: number | null }>(
          `SELECT MIN(next) AS next FROM (
             SELECT MIN(due_at) AS next FROM changesets
             UNION ALL SELECT MIN(due_at) AS next FROM sagas
           )`,
        )
        .one().next;
    }
    const found = this.sql
      .exec<{ next: number | null; sagas: number }>(
        `SELECT (SELECT MIN(due_at) FROM changesets) AS next,
           EXISTS (SELECT 1 FROM sqlite_master
             WHERE type = 'table' AND name = 'saga_steps') AS sagas`,
      )
      .one();
    if (found.sagas === 1) {
      this.sagas.learn();
    }
    const sagas = found.sagas === 1 ? this.sagas.nextDue() : null;
    return found.next === null
      ? sagas
      : sagas === null
        ? found.next
        : Math.min(found.next, sagas);
  }

  /**
   * Points the alarm at the earliest due transaction, unless it is known
   * to be set no later than that already. A storage operation, committed
   * with the writes before it.
   */
  protected override async armAlarm(): Promise<void> {
    const transfers = this.sql
      .exec<{ next: number | null }>("SELECT MIN(due_at) AS next FROM txns")
      .one().next;
    const agents = this.agentsDue();
    // Tombstones of committed key-value transactions are forgotten by the
    // alarm too, also once no transaction is left to wake it.
    const due = [
      transfers,
      this.kv.nextDue(),
      this.kv.nextForget(),
      agents,
    ].filter((at): at is number => at !== null);
    const next = due.length === 0 ? null : Math.min(...due);
    const now = Date.now();
    // A fresh instance learns the alarm an earlier one set (a saga's,
    // say), so that it never replaces it with a later one.
    if (this.alarmAt === null && next !== null) {
      this.alarmAt = await this.ctx.storage.getAlarm();
    }
    if (
      next === null ||
      // semguard: -keys-compared-in-sqlite-order -- alarmAt, now, and next are epoch ms, not keys
      (this.alarmAt !== null && this.alarmAt > now && this.alarmAt <= next)
    ) {
      return;
    }
    await this.ctx.storage.setAlarm(next);
    this.alarmAt = next;
  }
}
