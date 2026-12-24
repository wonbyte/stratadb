/**
 * How a saga's step or compensation is sent (sagas.ts decides which, and
 * when): through the client's gate, as the client, to the shards (a
 * key-value commit, through kv-commits.ts's `commitAs`) or to a
 * transfer's coordinator, and what its answer comes to (`Outcome`). One
 * class of the saga engine's chain (see sagas.ts).
 */

import { loadConfig } from "../core/config";
import {
  DomainError,
  type ErrorCode,
  type Failure,
  type Result,
} from "../core/errors";
import { errorFields, log, logRef } from "../core/log";
import { isContention } from "../kv/txn";
import {
  callEachSlotPart,
  callSharedOwner,
  NOT_COLOCATED,
} from "../cluster/router";
import { ABSENT_HOLD_GRACE_MS, type KvItem } from "../kv/kv";
import type { TransferOutcome, TransferRequest } from "../ledger/ledger";
import { admitAtGate, finishAtGate, type GateFacts } from "./gate";
import { commitAs, type CommittedAs } from "./kv-commits";
import {
  type SagaRow,
  type Sent,
  type StepResult,
  type Outcome,
  failureOf,
  SagaStore,
} from "./saga-store";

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

/** A step that cannot be planned now, or ever: nothing of it was sent. */
export interface Unplanned {
  readonly kind: "failed" | "unread";
  readonly failure: Failure;
}

/**
 * What a failed read of a step's keys makes of the step: failed when no
 * later read could answer otherwise, else unread, to be read again.
 */
export function unplanned(error: unknown): Unplanned {
  return {
    kind:
      error instanceof DomainError && KV_DEFINITE.has(error.code)
        ? "failed"
        : "unread",
    failure: failureOf(error),
  };
}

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

/**
 * Sending a saga's requests: one class of the saga engine's chain (see
 * sagas.ts); abstract, like all but the last.
 */
export abstract class SagaSends extends SagaStore {
  /**
   * Sends one request through the client's gate: a ticket taken before,
   * given back with the outcome (an entry of its activity log). Never
   * throws: an unreachable gate or shard is an unknown outcome.
   */
  protected async issue(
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
   * since" can be answered: from each delete's own sequence, which is
   * what the compensation asks about. Best effort: with no hold the check refuses
   * once the slot's floor has passed the delete (kv.ts writtenSince),
   * and the saga is stuck rather than undo a write it cannot rule out.
   */
  protected async holdDeleted(row: SagaRow, result: StepResult): Promise<void> {
    const deletedAt = result.deletedAt ?? {};
    const keys = Object.keys(deletedAt);
    if (keys.length === 0) {
      return;
    }
    try {
      await callEachSlotPart(this.env, keys, (shard, group) =>
        shard.readKeysHeld(
          group,
          row.expires_at + ABSENT_HOLD_GRACE_MS,
          Object.fromEntries(
            group.flatMap((key) =>
              deletedAt[key] === undefined ? [] : [[key, deletedAt[key]]],
            ),
          ),
        ),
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
        local ?? (await this.transfers.run(transfer, requestId, row.client));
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
   * (routes/ledger.ts). Null when it must go through its coordinator. A
   * refusal is answered, not thrown: the shard's "insufficient funds" is as
   * definite as a coordinator's (review: thrown, it counted as an unknown
   * outcome, and the saga retried it until it was stuck).
   */
  private async transferOnOneShard(
    client: string,
    transfer: TransferRequest,
    requestId: string,
  ): Promise<Result<TransferOutcome> | null> {
    try {
      const outcome = await callSharedOwner(
        this.env,
        [transfer.fromAccount, transfer.toAccount],
        (shard) => shard.transfer(transfer, requestId, client),
      );
      return outcome === NOT_COLOCATED ? null : { ok: true, value: outcome };
    } catch (error) {
      if (!(error instanceof DomainError)) {
        throw error;
      }
      if (error.code === "transfer_in_progress") {
        return null;
      }
      return {
        ok: false,
        error: { code: error.code, reason: error.message },
      };
    }
  }

  /** Whether a proposed transfer still waits for an operator's decision. */
  protected async stillAwaiting(transferId: string): Promise<boolean> {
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

  /** The keys' items now, one read per slot (per part of one). */
  protected async readItems(
    keys: readonly string[],
  ): Promise<Map<string, KvItem>> {
    const views = await callEachSlotPart(this.env, keys, (shard, group) =>
      shard.readKeys(group, null),
    );
    return new Map(
      views.flatMap(({ value }) => value.items.map((item) => [item.key, item])),
    );
  }
}
