/**
 * The participant side of two-phase commit: what one shard does for one
 * account ("leg") of a cross-shard transfer.
 *
 * A transfer between accounts on different shards cannot be one SQLite
 * transaction. Instead a Coordinator (coordinator.ts) asks each account's
 * shard to PREPARE its leg, decides, and then tells both to COMMIT or ABORT.
 *
 *   prepare  check the leg can be applied and reserve it as a "hold".
 *            Answering "prepared" is a promise: from now on this shard can
 *            commit the leg no matter what else happens to the account.
 *   commit   turn the hold into a real ledger entry.
 *   abort    drop the hold.
 *
 * The promise is kept by counting holds in every later funds check (see
 * `assertCanDebit` / `assertCanCredit` in ledger.ts), and by the hold being
 * a row in SQLite: it is durable before the reply leaves the shard (the
 * output gate), and survives eviction.
 *
 * Everything here is idempotent, because the Coordinator retries after any
 * failure and messages can arrive twice or late:
 *  - prepare on a leg that is already held or already applied reports so;
 *  - commit on a leg that is already applied does nothing;
 *  - abort on a leg with no hold does nothing.
 *
 * Like the rest of the ledger, every function is synchronous and runs
 * inside `transactionSync`.
 */

import { DomainError } from "./errors";
import {
  assertCanCredit,
  assertCanDebit,
  findEntry,
  heldTotals,
  ownedAccountSlot,
  postEntry,
  requireAccount,
} from "./ledger";
import type { Migration } from "./migrations";
import { validateId } from "./validation";

/** One account's side of a transfer. */
export interface TransferLeg {
  readonly transferId: string;
  readonly accountId: string;
  /** The other account of the transfer. */
  readonly counterparty: string;
  /** Signed change in minor units: negative for the debit leg. */
  readonly amount: number;
}

/**
 * How a prepare ended. "applied" means the leg is already in the ledger (an
 * earlier commit, or the single-shard path, got there first).
 */
export type PrepareOutcome = "prepared" | "applied";

/** A prepared, undecided leg. */
export interface Hold extends TransferLeg {
  /** When the shard should next ask the coordinator what was decided. */
  readonly checkAt: number;
}

/** Schema of the holds table. */
export const HOLDS_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE holds (
     account_id TEXT NOT NULL,
     transfer_id TEXT NOT NULL,
     slot INTEGER NOT NULL,
     counterparty TEXT NOT NULL,
     amount INTEGER NOT NULL CHECK (amount != 0),
     check_at INTEGER NOT NULL,
     PRIMARY KEY (account_id, transfer_id)
   ) WITHOUT ROWID`,
  `CREATE INDEX holds_by_slot ON holds (slot, account_id, transfer_id)`,
  // Lets the alarm find the next hold to look into without a full scan.
  `CREATE INDEX holds_by_check ON holds (check_at)`,
];

type HoldRow = {
  account_id: string;
  transfer_id: string;
  counterparty: string;
  amount: number;
  check_at: number;
};

function toHold(row: HoldRow): Hold {
  return {
    accountId: row.account_id,
    transferId: row.transfer_id,
    counterparty: row.counterparty,
    amount: row.amount,
    checkAt: row.check_at,
  };
}

const HOLD_COLUMNS = "account_id, transfer_id, counterparty, amount, check_at";

function findHold(
  sql: SqlStorage,
  accountId: string,
  transferId: string,
): Hold | null {
  const row = sql
    .exec<HoldRow>(
      `SELECT ${HOLD_COLUMNS} FROM holds WHERE account_id = ? AND transfer_id = ?`,
      accountId,
      transferId,
    )
    .toArray()[0];
  return row === undefined ? null : toHold(row);
}

function deleteHold(
  sql: SqlStorage,
  accountId: string,
  transferId: string,
): void {
  sql.exec(
    "DELETE FROM holds WHERE account_id = ? AND transfer_id = ?",
    accountId,
    transferId,
  );
}

function conflict(leg: TransferLeg): DomainError {
  return new DomainError(
    "idempotency_conflict",
    `transfer ${leg.transferId} was already used with different parameters`,
  );
}

function sameLeg(
  known: { counterparty: string; amount: number },
  leg: TransferLeg,
): boolean {
  return known.counterparty === leg.counterparty && known.amount === leg.amount;
}

/**
 * Phase one. Checks that the leg can be applied and reserves it.
 *
 * @param checkAt when to start asking the coordinator about this hold if no
 *   decision has arrived by then.
 * @throws DomainError `account_not_found`, `insufficient_funds`,
 *   `balance_limit_exceeded`, `idempotency_conflict` (each is a "no" vote),
 *   and `stale_map` or `slot_migrating` if this shard cannot serve the
 *   account.
 */
export function prepareLeg(
  sql: SqlStorage,
  leg: TransferLeg,
  checkAt: number,
): PrepareOutcome {
  validateId(leg.transferId, "transferId");
  validateId(leg.counterparty, "counterparty");
  const slot = ownedAccountSlot(sql, leg.accountId);

  // Already in the ledger: nothing to reserve. A different transfer under
  // the same id is a client bug and must not be committed over.
  const entry = findEntry(sql, leg.accountId, leg.transferId);
  if (entry !== null) {
    if (!sameLeg(entry, leg)) {
      throw conflict(leg);
    }
    return "applied";
  }
  // Already prepared (a retried or duplicated prepare).
  const hold = findHold(sql, leg.accountId, leg.transferId);
  if (hold !== null) {
    if (!sameLeg(hold, leg)) {
      throw conflict(leg);
    }
    return "prepared";
  }

  const account = requireAccount(sql, leg.accountId);
  const held = heldTotals(sql, leg.accountId);
  if (leg.amount < 0) {
    assertCanDebit(account, -leg.amount, held);
  } else {
    assertCanCredit(account, leg.amount, held);
  }
  sql.exec(
    `INSERT INTO holds
       (account_id, transfer_id, slot, counterparty, amount, check_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    leg.accountId,
    leg.transferId,
    slot,
    leg.counterparty,
    leg.amount,
    checkAt,
  );
  return "prepared";
}

/**
 * Phase two, commit: turns the hold into a ledger entry, atomically.
 * Idempotent: a leg that is already applied is left alone.
 *
 * @throws DomainError `transfer_not_prepared` when there is neither a hold
 *   nor an entry: the coordinator must never commit an unprepared leg, so
 *   this indicates a bug and is surfaced instead of ignored.
 */
export function commitLeg(
  sql: SqlStorage,
  transferId: string,
  accountId: string,
): void {
  const slot = ownedAccountSlot(sql, accountId);
  const hold = findHold(sql, accountId, transferId);
  if (hold === null) {
    if (findEntry(sql, accountId, transferId) !== null) {
      return;
    }
    throw new DomainError(
      "transfer_not_prepared",
      `transfer ${transferId} has no prepared leg on account ${accountId}`,
    );
  }
  // The prepare-time checks plus the hold guarantee this cannot overdraw.
  const account = requireAccount(sql, accountId);
  postEntry(sql, account, slot, transferId, hold.counterparty, hold.amount);
  deleteHold(sql, accountId, transferId);
}

/**
 * Phase two, abort: drops the hold. Idempotent, and a no-op when the leg
 * was never prepared here.
 */
export function abortLeg(
  sql: SqlStorage,
  transferId: string,
  accountId: string,
): void {
  ownedAccountSlot(sql, accountId);
  deleteHold(sql, accountId, transferId);
}

/** Returns up to `limit` holds whose check time has passed, oldest first. */
export function dueHolds(sql: SqlStorage, now: number, limit: number): Hold[] {
  return sql
    .exec<HoldRow>(
      `SELECT ${HOLD_COLUMNS} FROM holds WHERE check_at <= ?
       ORDER BY check_at LIMIT ?`,
      now,
      limit,
    )
    .toArray()
    .map(toHold);
}

/** Postpones the next check of a hold that is still undecided. */
export function deferHold(sql: SqlStorage, hold: Hold, checkAt: number): void {
  sql.exec(
    "UPDATE holds SET check_at = ? WHERE account_id = ? AND transfer_id = ?",
    checkAt,
    hold.accountId,
    hold.transferId,
  );
}

/** Returns the earliest check time of any hold, or null when there is none. */
export function nextHoldCheck(sql: SqlStorage): number | null {
  return sql
    .exec<{ at: number | null }>("SELECT MIN(check_at) AS at FROM holds")
    .one().at;
}
