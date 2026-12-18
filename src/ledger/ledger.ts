/**
 * The double-entry ledger of one shard, as plain functions over SQLite.
 *
 * Model
 *  - An account holds an integer balance in minor units. Floats are never
 *    used for money.
 *  - A transfer moves an amount from one account to another. It is recorded
 *    as two entries: a debit (negative) in the source account's history and
 *    a credit (positive) in the destination's. Each entry names the transfer
 *    id and the counterparty, so either entry alone describes the transfer.
 *  - "user" accounts can never go negative. "system" accounts can: they
 *    stand for the outside world (a bank, a mint), and money enters the
 *    ledger as a transfer from a system account. Because money only ever
 *    moves between accounts, the sum of ALL balances across ALL shards is
 *    always exactly zero. That is the invariant the tests and audits check.
 *
 * Why everything hangs off the account
 *  Slots move between shards, and an account moves with its slot. So all
 *  durable facts about an account -- balance, version, history and the ids
 *  of the transfers already applied to it -- live in rows keyed by the
 *  account and tagged with its slot. There is deliberately no shard-wide
 *  transfer table or sequence: it would be left behind by a move.
 *
 * Ordering
 *  Each account has a version that increases by one per entry. Entries are
 *  ordered by that version. Nothing is ordered by wall-clock time.
 *
 * Concurrency
 *  Every function here is synchronous and is called inside the Durable
 *  Object's `transactionSync`. A Durable Object is single-threaded and its
 *  input gate blocks other events while synchronous code runs, so a balance
 *  read and the write that depends on it can never be interleaved with
 *  another transfer. There must never be an `await` in this module.
 *
 * Idempotency
 *  The client-chosen transfer id is the idempotency key. An account's
 *  history holds at most one entry per transfer id (a UNIQUE index), and
 *  that entry is written in the same transaction as the balance change, so
 *  "the effect happened" and "the key is remembered" can never disagree. A
 *  retry with the same id and parameters returns the stored transfer without
 *  moving money again. Because the record lives in the accounts' histories,
 *  it follows the accounts when a slot moves to another shard.
 *
 *  Scope: a transfer id is unique per account. Reusing an id for a transfer
 *  that touches either of the same accounts is detected as a conflict.
 */

import { DomainError } from "../core/errors";
import type { Migration } from "../core/migrations";
import { slotOf } from "../slots/partition";
import { requireOwned } from "../slots/ownership";
import {
  MAX_BALANCE_MINOR,
  validateAmount,
  validateId,
} from "../core/validation";

/** Whether an account may hold a negative balance. */
export type AccountKind = "user" | "system";

/** All valid account kinds, for input validation. */
export const ACCOUNT_KINDS: readonly AccountKind[] = ["user", "system"];

/** An account as returned to callers. */
export interface Account {
  readonly accountId: string;
  readonly kind: AccountKind;
  /** Balance in minor units. */
  readonly balance: number;
  /** Incremented on every balance change. Starts at 0. */
  readonly version: number;
  /**
   * The client that opened the account (attribution, THREAT-MODEL.md
   * I28); null for an account opened before it was recorded.
   */
  readonly createdBy: string | null;
}

/** What a client asks for when moving money. */
export interface TransferRequest {
  /** Client-chosen id; doubles as the idempotency key. */
  readonly transferId: string;
  readonly fromAccount: string;
  readonly toAccount: string;
  /** Positive integer, minor units. */
  readonly amount: number;
}

/** A committed transfer. */
export type Transfer = TransferRequest;

/** Result of {@link createAccount}. */
export interface CreateAccountOutcome {
  readonly account: Account;
  /** False when the account already existed (an idempotent retry). */
  readonly created: boolean;
}

/** Result of {@link applyTransfer}. */
export interface TransferOutcome {
  readonly transfer: Transfer;
  /** True when this call found an earlier commit of the same transfer. */
  readonly replayed: boolean;
  /**
   * Where a coordinated transfer spent its time, in milliseconds, for the
   * Server-Timing header. Absent on the single-shard path.
   */
  readonly timing?: TransferTiming;
}

/** The phases of a coordinated transfer, in milliseconds. */
export interface TransferTiming {
  /** Recording the transaction and arming its recovery alarm. */
  readonly beginMs: number;
  /** Phase one: both prepares and the decision. */
  readonly prepareMs: number;
  /** Phase two: both commits (or aborts) and the final record. */
  readonly finishMs: number;
}

/** One line of an account's history. */
export interface Entry {
  /** The account's version right after this entry; the pagination cursor. */
  readonly version: number;
  readonly transferId: string;
  /** The other account of the transfer. */
  readonly counterparty: string;
  /** Signed change in minor units: negative for a debit. */
  readonly amount: number;
  /** The account's balance right after this entry. */
  readonly balanceAfter: number;
  /**
   * The client that sent the transfer (attribution); null for an entry
   * made before it was recorded.
   */
  readonly by: string | null;
}

/** One page of an account's history. */
export interface EntryPage {
  readonly entries: readonly Entry[];
  /** Pass as `after` to fetch the next page; null when there is none. */
  readonly nextAfter: number | null;
}

/**
 * Totals and consistency checks over the ledger rows of ONE shard.
 *
 * A single shard's balances need not sum to zero: the other side of a
 * transfer may live on another shard, or have moved there. The global
 * invariant is that `balanceSum` added up over all shards is zero.
 */
export interface LedgerAudit {
  readonly accountCount: number;
  readonly entryCount: number;
  /** Sum of the balances on this shard. */
  readonly balanceSum: number;
  /**
   * Sum of the balances in the slots this shard is the authority for (owned,
   * or exporting while a move copies them away). Each slot is counted by
   * exactly one shard, so these add up to zero across the cluster even in
   * the middle of a move, when the same rows exist on two shards.
   */
  readonly authoritativeBalanceSum: number;
  /**
   * `authoritativeBalanceSum` exactly, as a decimal string: the number is
   * only exact up to 2^53, and adding inexact numbers over the cluster can
   * hide money created or lost. See {@link sumAuthoritativeBalances}.
   */
  readonly exactAuthoritativeBalanceSum: string;
  /** Sum of the entries on this shard. Equals `balanceSum` when consistent. */
  readonly entrySum: number;
  /**
   * Accounts whose balance differs from the sum of their entries, or whose
   * version differs from their number of entries.
   */
  readonly mismatchedAccounts: number;
  /** User accounts below zero. */
  readonly overdrawnUserAccounts: number;
  /** Prepared cross-shard legs awaiting a decision. Zero when quiescent. */
  readonly pendingHolds: number;
  /** True when every local check passes. */
  readonly consistent: boolean;
}

/** Entries returned per page when the caller does not ask for a size. */
export const DEFAULT_ENTRY_PAGE_SIZE = 50;
/** Largest page of entries a caller may request. */
export const MAX_ENTRY_PAGE_SIZE = 200;

/** Schema of the ledger. Appended to the shard's migration list. */
export const LEDGER_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE accounts (
     account_id TEXT PRIMARY KEY,
     slot INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('user', 'system')),
     balance INTEGER NOT NULL,
     version INTEGER NOT NULL,
     CHECK (kind = 'system' OR balance >= 0)
   ) WITHOUT ROWID`,
  `CREATE INDEX accounts_by_slot ON accounts (slot, account_id)`,
  // `slot` is repeated on every entry so a slot's history can be exported
  // and deleted with one indexed range scan when the slot moves.
  `CREATE TABLE entries (
     account_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     slot INTEGER NOT NULL,
     transfer_id TEXT NOT NULL,
     counterparty TEXT NOT NULL,
     amount INTEGER NOT NULL CHECK (amount != 0),
     balance_after INTEGER NOT NULL,
     PRIMARY KEY (account_id, version)
   ) WITHOUT ROWID`,
  // At most one entry per transfer id per account: the idempotency record.
  `CREATE UNIQUE INDEX entries_by_transfer ON entries (account_id, transfer_id)`,
  `CREATE INDEX entries_by_slot ON entries (slot, account_id, version)`,
];

type AccountRow = {
  account_id: string;
  kind: string;
  balance: number;
  version: number;
  created_by: string | null;
};

type EntryRow = {
  version: number;
  transfer_id: string;
  counterparty: string;
  amount: number;
  balance_after: number;
  written_by: string | null;
};

function toAccount(row: AccountRow): Account {
  return {
    accountId: row.account_id,
    // The CHECK constraint on the column guarantees one of the two kinds.
    kind: row.kind === "system" ? "system" : "user",
    balance: row.balance,
    version: row.version,
    createdBy: row.created_by,
  };
}

function toEntry(row: EntryRow): Entry {
  return {
    version: row.version,
    transferId: row.transfer_id,
    counterparty: row.counterparty,
    amount: row.amount,
    balanceAfter: row.balance_after,
    by: row.written_by,
  };
}

/** Reads one account, or null. The cursor is fully consumed by toArray(). */
function findAccount(sql: SqlStorage, accountId: string): Account | null {
  const rows = sql
    .exec<AccountRow>(
      "SELECT account_id, kind, balance, version, created_by FROM accounts WHERE account_id = ?",
      accountId,
    )
    .toArray();
  const row = rows[0];
  return row === undefined ? null : toAccount(row);
}

/**
 * Reads an account that must exist.
 * @throws DomainError `account_not_found`.
 */
export function requireAccount(sql: SqlStorage, accountId: string): Account {
  const account = findAccount(sql, accountId);
  if (account === null) {
    throw new DomainError(
      "account_not_found",
      `account ${accountId} does not exist`,
    );
  }
  return account;
}

/** Finds the entry a transfer left in one account's history, or null. */
export function findEntry(
  sql: SqlStorage,
  accountId: string,
  transferId: string,
): Entry | null {
  const row = sql
    .exec<EntryRow>(
      `SELECT version, transfer_id, counterparty, amount, balance_after,
              written_by
       FROM entries WHERE account_id = ? AND transfer_id = ?`,
      accountId,
      transferId,
    )
    .toArray()[0];
  return row === undefined ? null : toEntry(row);
}

/**
 * Validates an account id and checks that this shard owns its slot.
 * @throws DomainError `invalid_request`, `stale_map`, `slot_migrating`.
 */
export function ownedAccountSlot(sql: SqlStorage, accountId: string): number {
  validateId(accountId, "accountId");
  const slot = slotOf(accountId);
  requireOwned(sql, slot, null);
  return slot;
}

/**
 * Creates an account with a zero balance.
 *
 * Idempotent: creating an account that already exists with the same kind
 * succeeds and reports `created: false`, so a retry after an unknown outcome
 * is harmless.
 *
 * @param by the client opening it (attribution), or null.
 * @throws DomainError `account_conflict` if it exists with a different kind;
 *   `stale_map` or `slot_migrating` if this shard cannot serve the account.
 */
export function createAccount(
  sql: SqlStorage,
  accountId: string,
  kind: AccountKind,
  by: string | null,
): CreateAccountOutcome {
  const slot = ownedAccountSlot(sql, accountId);
  const existing = findAccount(sql, accountId);
  if (existing !== null) {
    if (existing.kind !== kind) {
      throw new DomainError(
        "account_conflict",
        `account ${accountId} already exists with kind ${existing.kind}`,
      );
    }
    return { account: existing, created: false };
  }
  sql.exec(
    "INSERT INTO accounts (account_id, slot, kind, balance, version, created_by) VALUES (?, ?, ?, 0, 0, ?)",
    accountId,
    slot,
    kind,
    by,
  );
  return {
    account: { accountId, kind, balance: 0, version: 0, createdBy: by },
    created: true,
  };
}

/**
 * Reads an account.
 * @throws DomainError `account_not_found`, `stale_map`, `slot_migrating`.
 */
export function getAccount(sql: SqlStorage, accountId: string): Account {
  ownedAccountSlot(sql, accountId);
  return requireAccount(sql, accountId);
}

function validateTransferRequest(request: TransferRequest): void {
  validateId(request.transferId, "transferId");
  validateId(request.fromAccount, "fromAccount");
  validateId(request.toAccount, "toAccount");
  validateAmount(request.amount);
  if (request.fromAccount === request.toAccount) {
    throw new DomainError(
      "invalid_request",
      "fromAccount and toAccount must differ",
    );
  }
}

/**
 * Which of this transfer id's legs are already in the ledger.
 *
 * Both accounts' histories are consulted. A same-shard transfer writes both
 * entries atomically, so for a genuine retry both exist and both match the
 * request. An entry that does not match the request (another counterparty
 * or amount) means the id was used before for a different transfer
 * touching one of these accounts: a client bug, reported as a conflict
 * rather than silently executed.
 *
 * One matching entry without the other is a cross-shard transfer that
 * committed with a leg lost to a restore (holds.ts `lost_legs`, the
 * coordinator's `lost_accounts`), its accounts on one shard since. See
 * applyTransfer.
 *
 * @returns "none" for a new transfer, "both" for a replay, or the one leg
 *   that is applied.
 * @throws DomainError `idempotency_conflict`.
 */
function appliedLegs(
  sql: SqlStorage,
  request: TransferRequest,
): "none" | "both" | "debit" | "credit" {
  const debit = findEntry(sql, request.fromAccount, request.transferId);
  const credit = findEntry(sql, request.toAccount, request.transferId);
  if (debit === null && credit === null) {
    return "none";
  }
  const debitMatches =
    debit === null ||
    (debit.counterparty === request.toAccount &&
      debit.amount === -request.amount);
  const creditMatches =
    credit === null ||
    (credit.counterparty === request.fromAccount &&
      credit.amount === request.amount);
  if (!debitMatches || !creditMatches) {
    throw new DomainError(
      "idempotency_conflict",
      `transfer ${request.transferId} was already used with different parameters`,
    );
  }
  return debit === null ? "credit" : credit === null ? "debit" : "both";
}

/**
 * Funds reserved on an account by cross-shard transfers that are prepared
 * but not yet decided (see holds.ts). Both numbers are positive totals.
 */
export interface HeldTotals {
  /** Money promised to leave the account. */
  readonly debits: number;
  /** Money promised to arrive in the account. */
  readonly credits: number;
}

/** Sums the holds on an account. */
export function heldTotals(sql: SqlStorage, accountId: string): HeldTotals {
  return sql
    .exec<{ debits: number; credits: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN amount < 0 THEN -amount END), 0) AS debits,
         COALESCE(SUM(CASE WHEN amount > 0 THEN amount END), 0) AS credits
       FROM holds WHERE account_id = ?`,
      accountId,
    )
    .one();
}

/** Whether a prepared, undecided leg of `transferId` exists on the account. */
export function hasHold(
  sql: SqlStorage,
  accountId: string,
  transferId: string,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM holds WHERE account_id = ? AND transfer_id = ?",
        accountId,
        transferId,
      )
      .toArray().length > 0
  );
}

/**
 * Rejects taking `amount` out of an account.
 *
 * Held debits count as already spent: a prepared transfer has been promised
 * that money, and the promise must hold whatever happens in between. Held
 * credits do NOT count as available: they may still be aborted.
 *
 * @throws DomainError `insufficient_funds`, `balance_limit_exceeded`.
 */
export function assertCanDebit(
  account: Account,
  amount: number,
  held: HeldTotals,
): void {
  const available = account.balance - held.debits;
  if (account.kind === "user" && available < amount) {
    throw new DomainError(
      "insufficient_funds",
      `account ${account.accountId} has insufficient funds`,
    );
  }
  if (available - amount < -MAX_BALANCE_MINOR) {
    throw new DomainError(
      "balance_limit_exceeded",
      `transfer would move a balance beyond ${MAX_BALANCE_MINOR} minor units`,
    );
  }
}

/**
 * Rejects putting `amount` into an account when that could push the balance
 * past the cap. Held credits count, so prepared transfers can always commit.
 *
 * @throws DomainError `balance_limit_exceeded`.
 */
export function assertCanCredit(
  account: Account,
  amount: number,
  held: HeldTotals,
): void {
  if (account.balance + held.credits + amount > MAX_BALANCE_MINOR) {
    throw new DomainError(
      "balance_limit_exceeded",
      `transfer would move a balance beyond ${MAX_BALANCE_MINOR} minor units`,
    );
  }
}

/**
 * Sets a new balance, bumps the version and appends the history entry,
 * recording `by`, the client that sent the transfer (null for none known).
 */
export function postEntry(
  sql: SqlStorage,
  account: Account,
  slot: number,
  transferId: string,
  counterparty: string,
  signedAmount: number,
  by: string | null,
): void {
  const balanceAfter = account.balance + signedAmount;
  const version = account.version + 1;
  sql.exec(
    "UPDATE accounts SET balance = ?, version = ? WHERE account_id = ?",
    balanceAfter,
    version,
    account.accountId,
  );
  sql.exec(
    `INSERT INTO entries
       (account_id, version, slot, transfer_id, counterparty, amount,
        balance_after, written_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    account.accountId,
    version,
    slot,
    transferId,
    counterparty,
    signedAmount,
    balanceAfter,
    by,
  );
}

/**
 * Moves money between two accounts that both live on this shard.
 *
 * MUST be called inside `transactionSync`: both balance updates and both
 * entries commit together or not at all. A thrown DomainError rolls
 * everything back.
 *
 * Only committed transfers are remembered. A transfer that failed (for
 * example with `insufficient_funds`) changed nothing, so evaluating a retry
 * of it from scratch is safe: it can never apply an effect twice.
 *
 * @throws DomainError `invalid_request`, `account_not_found`,
 *   `insufficient_funds`, `balance_limit_exceeded`, `idempotency_conflict`,
 *   `transfer_in_progress`, and `stale_map` or `slot_migrating` if either
 *   account's slot is not owned by this shard.
 * @param by the client that sent it (attribution), or null.
 */
export function applyTransfer(
  sql: SqlStorage,
  request: TransferRequest,
  by: string | null,
): TransferOutcome {
  validateTransferRequest(request);
  const fromSlot = ownedAccountSlot(sql, request.fromAccount);
  const toSlot = ownedAccountSlot(sql, request.toAccount);

  const { transferId, amount } = request;

  // The same transfer is in flight through the coordinator (the accounts
  // were on different shards when it started). Applying it here as well
  // would race the coordinator's decision, so this path steps aside.
  if (
    hasHold(sql, request.fromAccount, transferId) ||
    hasHold(sql, request.toAccount, transferId)
  ) {
    throw new DomainError(
      "transfer_in_progress",
      `transfer ${transferId} is being processed`,
    );
  }
  const applied = appliedLegs(sql, request);
  if (applied === "both") {
    return { transfer: request, replayed: true };
  }

  const from = requireAccount(sql, request.fromAccount);
  const to = requireAccount(sql, request.toAccount);
  // One leg applied, the other not: a cross-shard transfer committed with
  // that leg lost to a restore, its accounts on this shard since. Sending
  // the transfer again is how the lost leg is put right (THREAT-MODEL.md
  // I10), as the coordinator does for a resend once it has forgotten the
  // transfer: the missing leg alone is applied, if the account can take
  // it, so the transfer ends whole and its id moves money once. No hold of
  // either leg is left (checked above), so no attempt can still commit
  // it; a late prepare or commit of an attempt finds the entry and applies
  // nothing (holds.ts prepareLeg, settleCommit), and a lost leg's
  // tombstone only refuses the attempts that recorded it lost.
  if (applied !== "debit") {
    assertCanDebit(from, amount, heldTotals(sql, from.accountId));
  }
  if (applied !== "credit") {
    assertCanCredit(to, amount, heldTotals(sql, to.accountId));
  }

  if (applied !== "debit") {
    postEntry(sql, from, fromSlot, transferId, to.accountId, -amount, by);
  }
  if (applied !== "credit") {
    postEntry(sql, to, toSlot, transferId, from.accountId, amount, by);
  }
  return { transfer: request, replayed: false };
}

/**
 * Lists an account's entries in version order, one page at a time.
 *
 * @param after return entries with a version greater than this.
 * @param limit page size, 1 to {@link MAX_ENTRY_PAGE_SIZE}.
 * @throws DomainError `account_not_found`, `invalid_request`, `stale_map`,
 *   `slot_migrating`.
 */
export function listEntries(
  sql: SqlStorage,
  accountId: string,
  after: number,
  limit: number,
): EntryPage {
  ownedAccountSlot(sql, accountId);
  if (!Number.isSafeInteger(after) || after < 0) {
    throw new DomainError(
      "invalid_request",
      "after must be a non-negative integer",
    );
  }
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_ENTRY_PAGE_SIZE
  ) {
    throw new DomainError(
      "invalid_request",
      `limit must be between 1 and ${MAX_ENTRY_PAGE_SIZE}`,
    );
  }
  requireAccount(sql, accountId);

  // One extra row is fetched to learn whether another page exists without a
  // second query.
  const rows = sql
    .exec<EntryRow>(
      `SELECT version, transfer_id, counterparty, amount, balance_after,
              written_by
       FROM entries WHERE account_id = ? AND version > ?
       ORDER BY version LIMIT ?`,
      accountId,
      after,
      limit + 1,
    )
    .toArray();

  const entries = rows.slice(0, limit).map(toEntry);
  const last = entries.at(-1);
  const hasMore = rows.length > limit && last !== undefined;
  return { entries, nextAfter: hasMore ? last.version : null };
}

function count(sql: SqlStorage, query: string): number {
  // semguard: -sql-text-from-constants -- every caller (auditLedger) passes a template of module constants
  return sql.exec<{ n: number }>(query).one().n;
}

/**
 * Sums an integer column of the authoritative slots exactly. SQLite's
 * SUM() overflows its 64-bit accumulator once a shard holds enough
 * near-cap balances or entries, so each value is split at 2^32 (SQLite's
 * `/` and `%` truncate toward zero, so value = high * 2^32 + low), and each
 * half is summed in SQL, where it cannot overflow below 2^31 rows; the
 * halves are put together in BigInt.
 */
function exactSum(
  sql: SqlStorage,
  column: "balance" | "amount",
  table: "accounts" | "entries",
): bigint {
  // semguard: -sql-text-from-constants -- column and table are typed literals, AUTHORITATIVE_SLOTS and SPLIT module constants
  const row = sql
    .exec<{ high: string; low: string }>(
      `SELECT CAST(COALESCE(SUM(${column} / ${SPLIT}), 0) AS TEXT) AS high,
              CAST(COALESCE(SUM(${column} % ${SPLIT}), 0) AS TEXT) AS low
       FROM ${table} WHERE slot IN ${AUTHORITATIVE_SLOTS}`,
    )
    .one();
  return BigInt(row.high) * BigInt(SPLIT) + BigInt(row.low);
}

/** Where exactSum splits a value: 2^32. */
const SPLIT = 4_294_967_296;

/**
 * The slots whose ledger rows this shard answers for. A slot being copied
 * in (importing) may hold a partial copy, and one moved away (released)
 * may hold rows cleanup has not deleted yet; neither is served, so neither
 * is audited. Every slot is authoritative on exactly one shard.
 */
const AUTHORITATIVE_SLOTS = `(
  SELECT slot FROM slots WHERE state IN ('owned', 'exporting')
)`;

/**
 * Checks the ledger rows of this shard's authoritative slots with
 * aggregate queries. Read-only, and not gated on slot ownership, so it can
 * run while slots move.
 */
export function auditLedger(sql: SqlStorage): LedgerAudit {
  const accountCount = count(
    sql,
    `SELECT COUNT(*) AS n FROM accounts WHERE slot IN ${AUTHORITATIVE_SLOTS}`,
  );
  const entryCount = count(
    sql,
    `SELECT COUNT(*) AS n FROM entries WHERE slot IN ${AUTHORITATIVE_SLOTS}`,
  );
  const balanceSum = exactSum(sql, "balance", "accounts");
  // The same sum; kept as its own field for the cluster-wide check.
  const authoritativeBalanceSum = balanceSum;
  const entrySum = exactSum(sql, "amount", "entries");
  const mismatchedAccounts = count(
    sql,
    `SELECT COUNT(*) AS n FROM accounts a
     WHERE a.slot IN ${AUTHORITATIVE_SLOTS} AND (
       a.balance != (
         SELECT COALESCE(SUM(e.amount), 0) FROM entries e
         WHERE e.account_id = a.account_id
       ) OR a.version != (
         SELECT COUNT(*) FROM entries e WHERE e.account_id = a.account_id
       )
     )`,
  );
  const overdrawnUserAccounts = count(
    sql,
    `SELECT COUNT(*) AS n FROM accounts
     WHERE kind = 'user' AND balance < 0 AND slot IN ${AUTHORITATIVE_SLOTS}`,
  );
  const pendingHolds = count(
    sql,
    `SELECT COUNT(*) AS n FROM holds WHERE slot IN ${AUTHORITATIVE_SLOTS}`,
  );
  const consistent =
    balanceSum === entrySum &&
    mismatchedAccounts === 0 &&
    overdrawnUserAccounts === 0;
  return {
    accountCount,
    entryCount,
    balanceSum: Number(balanceSum),
    authoritativeBalanceSum: Number(authoritativeBalanceSum),
    exactAuthoritativeBalanceSum: authoritativeBalanceSum.toString(),
    entrySum: Number(entrySum),
    mismatchedAccounts,
    overdrawnUserAccounts,
    pendingHolds,
    consistent,
  };
}

/**
 * Adds up the authoritative balance sums of several shards exactly. Zero
 * when money is conserved across them.
 */
export function sumAuthoritativeBalances(
  audits: readonly LedgerAudit[],
): bigint {
  return audits.reduce(
    (sum, audit) => sum + BigInt(audit.exactAuthoritativeBalanceSum),
    0n,
  );
}

/** One entry reduced to what a cross-shard pairing check needs. */
export interface EntryLeg {
  readonly transferId: string;
  readonly accountId: string;
  readonly counterparty: string;
  /** Signed amount: negative for the debit leg. */
  readonly amount: number;
}

/** A page of entry legs, in (account, version) order. */
export interface EntryLegPage {
  readonly legs: readonly EntryLeg[];
  /** Pass back to continue; null when the shard has no more entries. */
  readonly next: {
    readonly accountId: string;
    readonly version: number;
  } | null;
}

/** Most entry legs one audit page returns. */
export const MAX_LEG_PAGE_SIZE = 1_000;

/**
 * Lists the entries of the accounts in this shard's authoritative slots,
 * a page at a time, for the cluster-wide check that every transfer has
 * exactly one debit and one credit that cancel out. Like the audit, it
 * skips copies a slot move leaves behind, which would count a transfer's
 * legs twice.
 */
export function listEntryLegs(
  sql: SqlStorage,
  after: { readonly accountId: string; readonly version: number } | null,
): EntryLegPage {
  const rows = sql
    .exec<{
      account_id: string;
      version: number;
      transfer_id: string;
      counterparty: string;
      amount: number;
    }>(
      `SELECT account_id, version, transfer_id, counterparty, amount FROM entries
       WHERE (account_id, version) > (?, ?) AND slot IN ${AUTHORITATIVE_SLOTS}
       ORDER BY account_id, version LIMIT ?`,
      after?.accountId ?? "",
      after?.version ?? 0,
      MAX_LEG_PAGE_SIZE,
    )
    .toArray();
  const last = rows.at(-1);
  return {
    legs: rows.map((row) => ({
      transferId: row.transfer_id,
      accountId: row.account_id,
      counterparty: row.counterparty,
      amount: row.amount,
    })),
    next:
      rows.length < MAX_LEG_PAGE_SIZE || last === undefined
        ? null
        : { accountId: last.account_id, version: last.version },
  };
}
