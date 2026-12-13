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
  /**
   * Which attempt of the transfer this leg belongs to (see coordinator.ts).
   * An aborted transfer id may be tried again, so one id can have several
   * attempts over time. A hold remembers its attempt, and abort and the
   * in-doubt inquiry only act on a hold of the attempt they are about;
   * commit also takes the same leg held by an earlier attempt (see
   * canCommit), never a different one. Without this, a hold left behind by
   * an aborted attempt could be committed under a later attempt with
   * different accounts.
   */
  readonly attempt: number;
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
  /**
   * The attempt the hold was made for, when a newer attempt has since
   * adopted it (see prepareLeg); null for a hold still of the attempt that
   * made it. An abort of the adopting attempt gives the hold back to this
   * attempt instead of dropping it (see abortLeg).
   */
  readonly adoptedFrom: number | null;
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

/**
 * Adds the attempt number to holds. Rows from before it count as attempt 1,
 * which is what every transfer's first attempt is.
 */
export const HOLD_ATTEMPT_MIGRATION_STATEMENTS: Migration["statements"] = [
  "ALTER TABLE holds ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1",
];

/**
 * Adds the attempt a hold was made for before a newer attempt adopted it.
 * NULL (every row from before it) means not adopted.
 */
export const HOLD_ADOPTED_MIGRATION_STATEMENTS: Migration["statements"] = [
  "ALTER TABLE holds ADD COLUMN adopted_from INTEGER",
];

type HoldRow = {
  account_id: string;
  transfer_id: string;
  counterparty: string;
  amount: number;
  check_at: number;
  attempt: number;
  adopted_from: number | null;
};

function toHold(row: HoldRow): Hold {
  return {
    accountId: row.account_id,
    transferId: row.transfer_id,
    counterparty: row.counterparty,
    amount: row.amount,
    checkAt: row.check_at,
    attempt: row.attempt,
    adoptedFrom: row.adopted_from,
  };
}

const HOLD_COLUMNS =
  "account_id, transfer_id, counterparty, amount, check_at, attempt, adopted_from";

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

/** Whether `hold` is exactly the reservation `leg` describes. */
function isHoldFor(hold: Hold, leg: TransferLeg): boolean {
  return sameLeg(hold, leg) && hold.attempt === leg.attempt;
}

/**
 * Whether `leg` may commit `hold`: the hold is this leg, of this attempt or
 * of an earlier one. An earlier attempt's hold of the same leg (one per
 * account and transfer id) is what prepareLeg would have adopted; a shard
 * holds one at commit time only when it is a promoted copy restored to
 * before the adoption. Committing it makes exactly the entry this attempt's
 * hold would have.
 */
function canCommit(hold: Hold, leg: TransferLeg): boolean {
  return sameLeg(hold, leg) && hold.attempt <= leg.attempt;
}

/**
 * Phase one. Checks that the leg can be applied and reserves it.
 *
 * @param checkAt when to start asking the coordinator about this hold if no
 *   decision has arrived by then.
 * @throws DomainError `account_not_found`, `insufficient_funds`,
 *   `balance_limit_exceeded`, `idempotency_conflict` (each is a "no" vote),
 *   `transfer_in_progress` (an older or newer attempt holds the leg; retry),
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
  // Already prepared (a retried or duplicated prepare), possibly by an
  // earlier attempt with the same parameters. A newer attempt adopts that
  // reservation; an older one never takes it back, so a late message from
  // a superseded attempt cannot steal the current attempt's hold.
  const hold = findHold(sql, leg.accountId, leg.transferId);
  if (hold !== null) {
    if (leg.attempt < hold.attempt) {
      // A late message from a superseded attempt. Answering "prepared"
      // would let that attempt believe it holds a reservation it does not.
      // Not a "no" vote: the superseded run just stops, and is retryable.
      throw new DomainError(
        "transfer_in_progress",
        `transfer ${leg.transferId} has a newer attempt in progress`,
      );
    }
    if (!sameLeg(hold, leg)) {
      if (leg.attempt > hold.attempt) {
        // The id was reused after an abort, and the older attempt's hold is
        // still waiting for its abort to arrive. That clears on its own, so
        // this is retryable, not a conflict.
        throw new DomainError(
          "transfer_in_progress",
          `transfer ${leg.transferId} is still releasing an earlier attempt`,
        );
      }
      throw conflict(leg);
    }
    if (leg.attempt > hold.attempt) {
      // Remember the attempt it was made for: if this attempt aborts, the
      // hold goes back to that one (see abortLeg). Adopted twice, it keeps
      // the first.
      sql.exec(
        `UPDATE holds SET attempt = ?, adopted_from = COALESCE(adopted_from, ?)
         WHERE account_id = ? AND transfer_id = ?`,
        leg.attempt,
        hold.attempt,
        leg.accountId,
        leg.transferId,
      );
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
       (account_id, transfer_id, slot, counterparty, amount, check_at, attempt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    leg.accountId,
    leg.transferId,
    slot,
    leg.counterparty,
    leg.amount,
    checkAt,
    leg.attempt,
  );
  return "prepared";
}

/**
 * Phase two, commit: turns the hold into a ledger entry, atomically.
 * Idempotent: a leg that is already applied is left alone.
 *
 * Commits a hold of this leg made for an earlier attempt too (see
 * canCommit).
 *
 * @throws DomainError `transfer_not_prepared` when this leg (same
 *   counterparty and amount, this attempt or an earlier one) is neither
 *   held nor applied. The coordinator only commits legs it saw prepared, so
 *   this means a restored copy put into service lost the leg.
 */
export function commitLeg(sql: SqlStorage, leg: TransferLeg): void {
  const slot = ownedAccountSlot(sql, leg.accountId);
  const hold = findHold(sql, leg.accountId, leg.transferId);
  if (hold === null) {
    const entry = findEntry(sql, leg.accountId, leg.transferId);
    if (entry !== null && sameLeg(entry, leg)) {
      return;
    }
  } else if (canCommit(hold, leg)) {
    // The prepare-time checks plus the hold guarantee this cannot overdraw.
    const account = requireAccount(sql, leg.accountId);
    postEntry(
      sql,
      account,
      slot,
      leg.transferId,
      hold.counterparty,
      hold.amount,
    );
    deleteHold(sql, leg.accountId, leg.transferId);
    return;
  }
  throw new DomainError(
    "transfer_not_prepared",
    `transfer ${leg.transferId} has no matching prepared leg on account ${leg.accountId}`,
  );
}

/**
 * Phase two, abort: drops the hold, but only if it is this exact leg of
 * this attempt. Idempotent, and a no-op when there is no such hold: a hold
 * belonging to another attempt is not this abort's to remove.
 *
 * A hold this attempt adopted from an earlier one is not this attempt's to
 * drop either: it was made for the earlier attempt, whose outcome this
 * abort says nothing about. That attempt may have committed (its record
 * since purged, and this shard a promoted copy restored to before the
 * commit), with the other leg's money moved. So the hold goes back to the
 * attempt it was made for and is due for an in-doubt check at
 * `returnedCheckAt`, which asks about that attempt (Shard.resolveHold).
 * Null drops it all the same: for a caller that decided from the whole
 * ledger, not from this attempt (a cluster restore).
 */
export function abortLeg(
  sql: SqlStorage,
  leg: TransferLeg,
  returnedCheckAt: number | null,
): void {
  ownedAccountSlot(sql, leg.accountId);
  const hold = findHold(sql, leg.accountId, leg.transferId);
  if (hold === null || !isHoldFor(hold, leg)) {
    return;
  }
  if (
    returnedCheckAt !== null &&
    hold.adoptedFrom !== null &&
    hold.adoptedFrom < hold.attempt
  ) {
    sql.exec(
      `UPDATE holds SET attempt = adopted_from, adopted_from = NULL,
                        check_at = ?
       WHERE account_id = ? AND transfer_id = ?`,
      returnedCheckAt,
      leg.accountId,
      leg.transferId,
    );
    return;
  }
  deleteHold(sql, leg.accountId, leg.transferId);
}

/** Every hold on this shard, in key order. For restored copies. */
export function listHolds(sql: SqlStorage): Hold[] {
  return sql
    .exec<HoldRow>(
      `SELECT ${HOLD_COLUMNS} FROM holds ORDER BY account_id, transfer_id`,
    )
    .toArray()
    .map(toHold);
}

/**
 * Returns up to `limit` holds whose check time has passed, oldest first.
 *
 * Only holds in slots this shard owns: one in a slot that is frozen or
 * moving cannot be settled here (its new owner will), and since its check
 * time is never pushed back it would otherwise fill every batch and starve
 * the holds that can be settled.
 */
export function dueHolds(sql: SqlStorage, now: number, limit: number): Hold[] {
  return sql
    .exec<HoldRow>(
      `SELECT ${HOLD_COLUMNS} FROM holds
       WHERE check_at <= ?
         AND slot IN (SELECT slot FROM slots WHERE state = 'owned')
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

/**
 * Returns the earliest check time of any hold this shard can settle (see
 * dueHolds), or null when there is none.
 */
export function nextHoldCheck(sql: SqlStorage): number | null {
  return sql
    .exec<{ at: number | null }>(
      `SELECT MIN(check_at) AS at FROM holds
       WHERE slot IN (SELECT slot FROM slots WHERE state = 'owned')`,
    )
    .one().at;
}
