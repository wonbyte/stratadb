/**
 * The Coordinator's transfers waiting for an operator's approval: one
 * class of the Coordinator's chain (see coordinator.ts), over the
 * two-phase commit of transfers.ts.
 *
 * A client whose policy asks for approval (clients.ts `needsApproval`)
 * proposes its transfer here (`propose`) instead of running it. The
 * record carries an approval: its id, `pending`, and when it expires.
 * The attempt prepares as any other, so both legs are held (holds.ts) and
 * the money cannot be spent twice; then, both shards having said yes, it
 * does not decide: it waits, still `preparing`, due at its expiry. Out of
 * `pending` there is exactly one way, each a compare-and-set on the
 * approval still `pending` and the attempt still `preparing`, in one
 * synchronous transaction:
 *
 *   approve  (`decideApproval`, before the expiry) -> approved; the next
 *            prepare round decides committing
 *   reject   (`decideApproval`)                    -> rejected + aborting
 *   expire   (the alarm, or a late approve)        -> expired  + aborting
 *
 * So an approval has one outcome, the money moves at most once (the
 * commit is the ordinary one, under the transfer id), and a rejected or
 * expired one releases its holds by the ordinary abort. Every prepare
 * round re-reads the approval after its votes: while it is `pending` no
 * round decides to commit, whoever runs it (a retry, another client
 * sending the same id through `run`, the alarm). A rejected or expired
 * record binds its id, as a committed one does, until it is purged.
 * specs/approval.spock models it.
 *
 * Why here. The coordinator of a transfer id already is the one place
 * that decides its outcome, durably, with a recovery alarm, and the
 * shards' in-doubt checks already ask it (a pending approval answers
 * them "pending", so their holds stay). The approval is one more
 * condition on the same decision, so it cannot race with it.
 */

import { PENDING_LIST_LIMIT } from "../core/limits";
import { newPooledId, pooledIdPattern, validatePooledId } from "../core/ids";
import {
  capture,
  DomainError,
  type Failure,
  type Result,
} from "../core/errors";
import type { TransferRequest } from "../ledger/ledger";
import { errorFields, log, logRef } from "../core/log";
import { isTerminal } from "./two-phase";
import { isCoordinatorNamed } from "../cluster/residency";
import {
  approvalRefused,
  awaitingApproval,
  awaitingFailure,
  COORDINATOR_POOL_SIZE,
  CoordinatorTransfers,
  legsOf,
  RECOVERY_DELAY_MS,
  refusedFailure,
  type ApprovalRequest,
  type TxnRecord,
} from "./transfers";

/** Where a coordinated transfer stands, as the API shows it. */
export type TransferStatusName =
  | "pending_approval"
  | "approved"
  | "preparing"
  | "committing"
  | "committed"
  | "aborting"
  | "aborted"
  | "rejected"
  | "expired";

/** A coordinated transfer, as its client and an operator see it. */
export interface TransferStatus {
  readonly transferId: string;
  readonly fromAccount: string;
  readonly toAccount: string;
  readonly amount: number;
  readonly status: TransferStatusName;
  readonly approvalId: string | null;
  /** The client that proposed it, when it waited for approval. */
  readonly client: string | null;
  readonly requestedAt: number | null;
  readonly expiresAt: number | null;
  /** Why it was aborted, rejected or expired. */
  readonly failure: Failure | null;
}

/** How a proposal ended for its caller. */
export type ProposeOutcome =
  | {
      readonly status: "pending_approval";
      readonly approvalId: string;
      readonly transferId: string;
      readonly expiresAt: number;
    }
  | {
      readonly status: "committed";
      readonly transfer: TransferRequest;
      readonly replayed: boolean;
    };

/** An approval id: the pool object's index, then 24 random hex digits. */
export const APPROVAL_ID_PATTERN = pooledIdPattern("apr");

/**
 * An approval id, as a path names it.
 * @throws DomainError `not_found` for one that cannot name an approval.
 */
export function validateApprovalId(approvalId: string): string {
  return validatePooledId(APPROVAL_ID_PATTERN, approvalId, "approval");
}

/** The record as the API shows it. */
export function statusOf(record: TxnRecord): TransferStatus {
  const approval = record.approval;
  let status: TransferStatusName = record.state;
  if (approval?.state === "rejected" || approval?.state === "expired") {
    status = approval.state;
  } else if (record.state === "preparing" && approval?.state === "pending") {
    status = "pending_approval";
  } else if (record.state === "preparing" && approval?.state === "approved") {
    status = "approved";
  }
  return {
    ...record.transfer,
    status,
    approvalId: approval?.id ?? null,
    client: approval?.client ?? null,
    requestedAt: approval?.requestedAt ?? null,
    expiresAt: approval?.expiresAt ?? null,
    failure: record.failure,
  };
}

/**
 * Transfers that wait for an operator's approval, and the pool object's
 * index, which names the approvals, change sets and sagas it keeps. One
 * class of the Coordinator's chain (see coordinator.ts); abstract, like
 * all but the last.
 */
export abstract class CoordinatorApprovals extends CoordinatorTransfers {
  /**
   * Proposes a transfer that waits for an operator's approval: records it
   * with a pending approval, prepares both legs (holds), and answers
   * `pending_approval` once they are held. Idempotent: the same request
   * again answers the same approval, or its outcome once decided (the
   * transfer, a refusal). A refusal from a shard (insufficient funds...)
   * aborts it as any transfer. An id already committed, by any path,
   * answers as a replay.
   */
  async propose(
    request: TransferRequest,
    requestId: string,
    approval: ApprovalRequest,
  ): Promise<Result<ProposeOutcome>> {
    const begun = capture(() =>
      this.ctx.storage.transactionSync(() =>
        this.begin(request, requestId, approval.client, approval),
      ),
    );
    if (!begun.ok) {
      return begun;
    }
    await this.armAlarm();
    let final: TxnRecord;
    try {
      final =
        isTerminal(begun.value.state) || awaitingApproval(begun.value)
          ? begun.value
          : await this.drive(request.transferId, begun.value.attempt);
    } catch (error) {
      log("warn", "proposed transfer left to the recovery alarm", {
        requestId,
        transferRef: logRef(request.transferId),
        ...errorFields(error),
      });
      return {
        ok: false,
        error: {
          code: "unavailable",
          reason:
            "the transfer is still being prepared and its outcome is unknown; retry with the same idempotency key",
        },
      };
    }
    if (final.attempt !== begun.value.attempt) {
      return { ok: false, error: awaitingFailure() };
    }
    return this.proposalOutcome(final, request);
  }

  private proposalOutcome(
    record: TxnRecord,
    request: TransferRequest,
  ): Result<ProposeOutcome> {
    if (record.approval !== null && awaitingApproval(record)) {
      return {
        ok: true,
        value: {
          status: "pending_approval",
          approvalId: record.approval.id,
          transferId: record.transfer.transferId,
          expiresAt: record.approval.expiresAt,
        },
      };
    }
    if (approvalRefused(record)) {
      return { ok: false, error: refusedFailure(record) };
    }
    if (record.state === "committed") {
      if (record.lostAccounts.length === legsOf(record).length) {
        return {
          ok: false,
          error: record.failure ?? {
            code: "transfer_not_prepared",
            reason:
              "all legs of the transfer were lost to a restore and not applied",
          },
        };
      }
      // Approved, or committed before it was ever proposed: either way
      // the caller's request is done.
      return {
        ok: true,
        value: {
          status: "committed",
          transfer: request,
          replayed:
            record.replayed ||
            record.approval === null ||
            record.approval.state === "approved",
        },
      };
    }
    if (record.state === "aborted" || record.state === "aborting") {
      return {
        ok: false,
        error: record.failure ?? {
          code: "internal",
          reason: "the transfer was aborted without a recorded reason",
        },
      };
    }
    // Approved and still being committed (the operator's call runs it).
    return { ok: false, error: awaitingFailure() };
  }

  /**
   * An operator's decision on an approval: approve (before it expires) or
   * reject. Each is a compare-and-set on the approval still pending and
   * its attempt still preparing, so of approve, reject and expiry exactly
   * one takes effect; an approve that comes too late expires it instead.
   * Then drives the transfer to its outcome, as far as it can now (the
   * alarm finishes what it cannot). Idempotent: deciding an approval
   * already decided changes nothing and answers where it stands, with
   * `decided: false`.
   * @returns `not_found` for an approval this object does not know.
   */
  async decideApproval(
    approvalId: string,
    decision: "approve" | "reject",
    requestId: string,
  ): Promise<Result<{ decided: boolean; transfer: TransferStatus }>> {
    const found = this.findApproval(approvalId);
    if (found === null) {
      return {
        ok: false,
        error: { code: "not_found", reason: "no such approval" },
      };
    }
    const decided = this.ctx.storage.transactionSync(() => {
      const record = this.require(found);
      if (
        record.state !== "preparing" ||
        record.approval?.state !== "pending"
      ) {
        return false;
      }
      if (record.approval.expiresAt <= Date.now()) {
        this.refuseApproval(record, "expired");
        return false;
      }
      if (decision === "reject") {
        return this.refuseApproval(record, "rejected");
      }
      const { rowsWritten } = this.sql.exec(
        `UPDATE txns SET approval_state = 'approved', due_at = ?
         WHERE transfer_id = ? AND attempt = ? AND state = 'preparing'
           AND approval_state = 'pending' AND approval_expires_at > ?`,
        Date.now() + RECOVERY_DELAY_MS,
        found,
        record.attempt,
        Date.now(),
      );
      return rowsWritten > 0;
    });
    if (decided) {
      log("info", "transfer approval decided", {
        transferRef: logRef(found),
        requestId,
        decision,
      });
    }
    await this.armAlarm();
    const record = this.require(found);
    if (!isTerminal(record.state)) {
      try {
        await this.drive(found, record.attempt);
      } catch (error) {
        // The alarm carries on from where this stopped.
        log("warn", "approved transfer left to the recovery alarm", {
          requestId,
          transferRef: logRef(found),
          ...errorFields(error),
        });
      }
    }
    return {
      ok: true,
      value: { decided, transfer: statusOf(this.require(found)) },
    };
  }

  /** The approvals waiting here, oldest first, 100 at most. Read-only. */
  listApprovals(): TransferStatus[] {
    return this.sql
      .exec<{ transfer_id: string }>(
        `SELECT transfer_id FROM txns
         WHERE approval_state = 'pending' AND state = 'preparing'
         ORDER BY approval_requested_at LIMIT ?`,
        PENDING_LIST_LIMIT,
      )
      .toArray()
      .map((row) => statusOf(this.require(row.transfer_id)));
  }

  /** Where one transfer stands, as the API shows it; null if unknown. */
  transferStatus(transferId: string): TransferStatus | null {
    const record = this.read(transferId);
    return record === null ? null : statusOf(record);
  }

  /**
   * Rejects or expires a pending approval: in one step, the approval out
   * of `pending` and the attempt decided aborting, so its holds are
   * released by the ordinary abort. Both compare-and-set; returns whether
   * this call made the change.
   */
  protected override refuseApproval(
    record: TxnRecord,
    outcome: "rejected" | "expired",
  ): boolean {
    const { rowsWritten } = this.sql.exec(
      `UPDATE txns SET approval_state = ?
       WHERE transfer_id = ? AND attempt = ? AND state = 'preparing'
         AND approval_state = 'pending'`,
      outcome,
      record.transfer.transferId,
      record.attempt,
    );
    if (rowsWritten === 0) {
      return false;
    }
    const refused = this.require(record.transfer.transferId);
    this.decide("aborting", refusedFailure(refused), false, refused);
    this.setDue(refused.transfer.transferId, refused.attempt, Date.now());
    return true;
  }

  /**
   * After both legs said "prepared": while the approval is still pending,
   * marks the legs held and the record due at the expiry, and returns
   * true (no decision now). False when there is no approval or it is
   * pending no longer: the round decides as any other.
   */
  protected override holdForApproval(record: TxnRecord): boolean {
    const now = this.read(record.transfer.transferId);
    if (
      now === null ||
      now.attempt !== record.attempt ||
      now.approval?.state !== "pending"
    ) {
      return false;
    }
    this.sql.exec(
      `UPDATE txns SET approval_held = 1, due_at = approval_expires_at
       WHERE transfer_id = ? AND attempt = ? AND state = 'preparing'
         AND approval_state = 'pending'`,
      record.transfer.transferId,
      record.attempt,
    );
    return true;
  }

  /** The transfer id an approval belongs to, or null. */
  private findApproval(approvalId: string): string | null {
    return (
      this.sql
        .exec<{ transfer_id: string }>(
          "SELECT transfer_id FROM txns WHERE approval_id = ?",
          approvalId,
        )
        .toArray()[0]?.transfer_id ?? null
    );
  }

  /** This pool object's index, once found (undefined: not looked up yet). */
  private poolIndexFound: number | null | undefined;

  /**
   * This pool object's index. `ctx.id.name` is missing from an instance
   * started by an alarm set before the platform kept names with alarms
   * (2026-03-15), or by a stub made from the id's string, and such an
   * instance keeps serving calls by name; so the index is found by
   * comparing the id with each pool name's, in the deployment's
   * jurisdiction (as residency.ts places an object), once.
   */
  protected poolIndex(): number {
    if (this.poolIndexFound === undefined) {
      this.poolIndexFound = this.findPoolIndex();
    }
    if (this.poolIndexFound === null) {
      throw new DomainError(
        "invalid_request",
        "approvals and change sets are kept by the pooled coordinators only",
      );
    }
    return this.poolIndexFound;
  }

  private findPoolIndex(): number | null {
    const named = /^pool#(\d+)$/.exec(this.ctx.id.name ?? "")?.[1];
    if (named !== undefined) {
      return Number(named);
    }
    if (this.ctx.id.name !== undefined) {
      return null;
    }
    for (let index = 0; index < COORDINATOR_POOL_SIZE; index++) {
      if (isCoordinatorNamed(this.env, this.ctx.id, `pool#${index}`)) {
        return index;
      }
    }
    return null;
  }

  /** A new approval id naming this pool object. */
  protected override newApprovalId(): string {
    return newPooledId("apr", this.poolIndex());
  }
}
