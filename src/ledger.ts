/**
 * The double-entry ledger of one shard, as plain functions over SQLite.
 *
 * Model
 *  - An account holds an integer balance in minor units. Floats are never
 *    used for money.
 *  - A transfer moves an amount from one account to another. It is recorded
 *    as one row in `transfers` plus two rows in `entries`: a debit (negative)
 *    on the source and a credit (positive) on the destination. The two
 *    entries of a transfer always sum to zero.
 *  - "user" accounts can never go negative. "system" accounts can: they
 *    stand for the outside world (a bank, a mint), and money enters the
 *    ledger as a transfer from a system account. Because money only ever
 *    moves between accounts, the sum of ALL balances is always exactly zero.
 *    That is the invariant the tests and the audit check.
 *
 * Concurrency
 *  Every function here is synchronous and is called inside the Durable
 *  Object's `transactionSync`. A Durable Object is single-threaded and its
 *  input gate blocks other events while synchronous code runs, so a balance
 *  read and the write that depends on it can never be interleaved with
 *  another transfer. There must never be an `await` in this module.
 *
 * Idempotency
 *  The client-chosen transfer id is the idempotency key. It is stored in the
 *  same transaction as the balance changes (UNIQUE column on `transfers`), so
 *  "the effect happened" and "the key is remembered" can never disagree. A
 *  retry with the same id and the same parameters returns the stored
 *  transfer without moving money again.
 */

import { DomainError } from "./errors";
import type { Migration } from "./migrations";
import { MAX_BALANCE_MINOR, validateAmount, validateId } from "./validation";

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
export interface Transfer extends TransferRequest {
  /** Position in this shard's transfer log. Strictly increasing. */
  readonly seq: number;
}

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
}

/** One line of an account's history. */
export interface Entry {
  /** The transfer's sequence number; also the pagination cursor. */
  readonly seq: number;
  readonly transferId: string;
  /** Signed change in minor units: negative for a debit. */
  readonly amount: number;
  /** The account's balance right after this entry. */
  readonly balanceAfter: number;
}

/** One page of an account's history. */
export interface EntryPage {
  readonly entries: readonly Entry[];
  /** Pass as `after` to fetch the next page; null when there is none. */
  readonly nextAfter: number | null;
}

/** Totals and consistency checks over the whole ledger of a shard. */
export interface LedgerAudit {
  readonly accountCount: number;
  readonly transferCount: number;
  /** Sum of all balances. Zero in a consistent ledger. */
  readonly balanceSum: number;
  /** Sum of all entries. Zero in a consistent ledger. */
  readonly entrySum: number;
  /** Transfers whose entries are not exactly one debit plus one credit. */
  readonly unbalancedTransfers: number;
  /** Accounts whose balance differs from the sum of their entries. */
  readonly mismatchedAccounts: number;
  /** User accounts below zero. */
  readonly overdrawnUserAccounts: number;
  /** True when every check above passes. */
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
     kind TEXT NOT NULL CHECK (kind IN ('user', 'system')),
     balance INTEGER NOT NULL,
     version INTEGER NOT NULL,
     CHECK (kind = 'system' OR balance >= 0)
   ) WITHOUT ROWID`,
  // AUTOINCREMENT guarantees a sequence number is never reused, even if the
  // newest row were ever deleted. Ordering inside a shard uses `seq`, never
  // the wall clock.
  `CREATE TABLE transfers (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     transfer_id TEXT NOT NULL UNIQUE,
     from_account TEXT NOT NULL,
     to_account TEXT NOT NULL,
     amount INTEGER NOT NULL CHECK (amount > 0),
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE entries (
     account_id TEXT NOT NULL,
     transfer_seq INTEGER NOT NULL,
     amount INTEGER NOT NULL,
     balance_after INTEGER NOT NULL,
     PRIMARY KEY (account_id, transfer_seq)
   ) WITHOUT ROWID`,
  `CREATE INDEX entries_by_transfer ON entries (transfer_seq)`,
];

type AccountRow = {
  account_id: string;
  kind: string;
  balance: number;
  version: number;
};

type TransferRow = {
  seq: number;
  transfer_id: string;
  from_account: string;
  to_account: string;
  amount: number;
};

function toAccount(row: AccountRow): Account {
  return {
    accountId: row.account_id,
    // The CHECK constraint on the column guarantees one of the two kinds.
    kind: row.kind === "system" ? "system" : "user",
    balance: row.balance,
    version: row.version,
  };
}

function toTransfer(row: TransferRow): Transfer {
  return {
    seq: row.seq,
    transferId: row.transfer_id,
    fromAccount: row.from_account,
    toAccount: row.to_account,
    amount: row.amount,
  };
}

/** Reads one account, or null. The cursor is fully consumed by toArray(). */
function findAccount(sql: SqlStorage, accountId: string): Account | null {
  const rows = sql
    .exec<AccountRow>(
      "SELECT account_id, kind, balance, version FROM accounts WHERE account_id = ?",
      accountId,
    )
    .toArray();
  const row = rows[0];
  return row === undefined ? null : toAccount(row);
}

function requireAccount(sql: SqlStorage, accountId: string): Account {
  const account = findAccount(sql, accountId);
  if (account === null) {
    throw new DomainError(
      "account_not_found",
      `account ${accountId} does not exist`,
    );
  }
  return account;
}

function findTransfer(sql: SqlStorage, transferId: string): Transfer | null {
  const rows = sql
    .exec<TransferRow>(
      "SELECT seq, transfer_id, from_account, to_account, amount FROM transfers WHERE transfer_id = ?",
      transferId,
    )
    .toArray();
  const row = rows[0];
  return row === undefined ? null : toTransfer(row);
}

/**
 * Creates an account with a zero balance.
 *
 * Idempotent: creating an account that already exists with the same kind
 * succeeds and reports `created: false`, so a retry after an unknown outcome
 * is harmless.
 *
 * @throws DomainError `account_conflict` if it exists with a different kind.
 */
export function createAccount(
  sql: SqlStorage,
  accountId: string,
  kind: AccountKind,
): CreateAccountOutcome {
  validateId(accountId, "accountId");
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
    "INSERT INTO accounts (account_id, kind, balance, version) VALUES (?, ?, 0, 0)",
    accountId,
    kind,
  );
  return {
    account: { accountId, kind, balance: 0, version: 0 },
    created: true,
  };
}

/**
 * Reads an account.
 * @throws DomainError `account_not_found`.
 */
export function getAccount(sql: SqlStorage, accountId: string): Account {
  validateId(accountId, "accountId");
  return requireAccount(sql, accountId);
}

/**
 * Reads a committed transfer by its id.
 * @throws DomainError `transfer_not_found`.
 */
export function getTransfer(sql: SqlStorage, transferId: string): Transfer {
  validateId(transferId, "transferId");
  const transfer = findTransfer(sql, transferId);
  if (transfer === null) {
    throw new DomainError(
      "transfer_not_found",
      `transfer ${transferId} does not exist`,
    );
  }
  return transfer;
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
 * Handles a transfer id that was already committed: the same parameters are
 * a retry and get the stored result; different parameters mean the client
 * reused a key for a different operation, which is always a client bug.
 */
function replayOf(existing: Transfer, request: TransferRequest): Transfer {
  const sameRequest =
    existing.fromAccount === request.fromAccount &&
    existing.toAccount === request.toAccount &&
    existing.amount === request.amount;
  if (!sameRequest) {
    throw new DomainError(
      "idempotency_conflict",
      `transfer ${request.transferId} was already used with different parameters`,
    );
  }
  return existing;
}

/** Rejects a transfer that would overdraw or overflow either account. */
function assertBalancesAllowed(
  from: Account,
  to: Account,
  amount: number,
): void {
  if (from.kind === "user" && from.balance < amount) {
    throw new DomainError(
      "insufficient_funds",
      `account ${from.accountId} has insufficient funds`,
    );
  }
  if (
    from.balance - amount < -MAX_BALANCE_MINOR ||
    to.balance + amount > MAX_BALANCE_MINOR
  ) {
    throw new DomainError(
      "balance_limit_exceeded",
      `transfer would move a balance beyond ${MAX_BALANCE_MINOR} minor units`,
    );
  }
}

/** Sets a new balance, bumps the version and appends the history entry. */
function postEntry(
  sql: SqlStorage,
  account: Account,
  transferSeq: number,
  signedAmount: number,
): void {
  const balanceAfter = account.balance + signedAmount;
  sql.exec(
    "UPDATE accounts SET balance = ?, version = version + 1 WHERE account_id = ?",
    balanceAfter,
    account.accountId,
  );
  sql.exec(
    "INSERT INTO entries (account_id, transfer_seq, amount, balance_after) VALUES (?, ?, ?, ?)",
    account.accountId,
    transferSeq,
    signedAmount,
    balanceAfter,
  );
}

/**
 * Moves money between two accounts of this shard.
 *
 * MUST be called inside `transactionSync`: the transfer row, both balance
 * updates and both entries commit together or not at all. A thrown
 * DomainError rolls everything back.
 *
 * Only committed transfers are remembered. A transfer that failed (for
 * example with `insufficient_funds`) changed nothing, so evaluating a retry
 * of it from scratch is safe: it can never apply an effect twice.
 *
 * @throws DomainError `invalid_request`, `account_not_found`,
 *   `insufficient_funds`, `balance_limit_exceeded`, `idempotency_conflict`.
 */
export function applyTransfer(
  sql: SqlStorage,
  request: TransferRequest,
): TransferOutcome {
  validateTransferRequest(request);

  const existing = findTransfer(sql, request.transferId);
  if (existing !== null) {
    return { transfer: replayOf(existing, request), replayed: true };
  }

  const from = requireAccount(sql, request.fromAccount);
  const to = requireAccount(sql, request.toAccount);
  assertBalancesAllowed(from, to, request.amount);

  // RETURNING hands back the sequence number SQLite assigned. Date.now() is
  // stored for humans and logs only; nothing orders by it.
  const { seq } = sql
    .exec<{ seq: number }>(
      `INSERT INTO transfers (transfer_id, from_account, to_account, amount, created_at)
       VALUES (?, ?, ?, ?, ?) RETURNING seq`,
      request.transferId,
      request.fromAccount,
      request.toAccount,
      request.amount,
      Date.now(),
    )
    .one();
  postEntry(sql, from, seq, -request.amount);
  postEntry(sql, to, seq, request.amount);

  return { transfer: { ...request, seq }, replayed: false };
}

/**
 * Lists an account's entries in sequence order, one page at a time.
 *
 * @param after return entries with a sequence number greater than this.
 * @param limit page size, 1 to {@link MAX_ENTRY_PAGE_SIZE}.
 * @throws DomainError `account_not_found`, `invalid_request`.
 */
export function listEntries(
  sql: SqlStorage,
  accountId: string,
  after: number,
  limit: number,
): EntryPage {
  validateId(accountId, "accountId");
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
    .exec<{
      seq: number;
      transfer_id: string;
      amount: number;
      balance_after: number;
    }>(
      `SELECT e.transfer_seq AS seq, t.transfer_id, e.amount, e.balance_after
       FROM entries e JOIN transfers t ON t.seq = e.transfer_seq
       WHERE e.account_id = ? AND e.transfer_seq > ?
       ORDER BY e.transfer_seq LIMIT ?`,
      accountId,
      after,
      limit + 1,
    )
    .toArray();

  const entries = rows.slice(0, limit).map((row) => ({
    seq: row.seq,
    transferId: row.transfer_id,
    amount: row.amount,
    balanceAfter: row.balance_after,
  }));
  const last = entries.at(-1);
  const hasMore = rows.length > limit && last !== undefined;
  return { entries, nextAfter: hasMore ? last.seq : null };
}

function count(sql: SqlStorage, query: string): number {
  return sql.exec<{ n: number }>(query).one().n;
}

/**
 * Checks every ledger invariant of this shard with aggregate queries.
 * Read-only. Used by tests now and by the invariant checker later.
 */
export function auditLedger(sql: SqlStorage): LedgerAudit {
  const accountCount = count(sql, "SELECT COUNT(*) AS n FROM accounts");
  const transferCount = count(sql, "SELECT COUNT(*) AS n FROM transfers");
  const balanceSum = count(
    sql,
    "SELECT COALESCE(SUM(balance), 0) AS n FROM accounts",
  );
  const entrySum = count(
    sql,
    "SELECT COALESCE(SUM(amount), 0) AS n FROM entries",
  );
  const unbalancedTransfers = count(
    sql,
    `SELECT COUNT(*) AS n FROM (
       SELECT t.seq FROM transfers t
       LEFT JOIN entries e ON e.transfer_seq = t.seq
       GROUP BY t.seq
       HAVING COUNT(e.account_id) != 2 OR COALESCE(SUM(e.amount), 0) != 0
     )`,
  );
  const mismatchedAccounts = count(
    sql,
    `SELECT COUNT(*) AS n FROM accounts a
     WHERE a.balance != (
       SELECT COALESCE(SUM(e.amount), 0) FROM entries e
       WHERE e.account_id = a.account_id
     )`,
  );
  const overdrawnUserAccounts = count(
    sql,
    "SELECT COUNT(*) AS n FROM accounts WHERE kind = 'user' AND balance < 0",
  );
  const consistent =
    balanceSum === 0 &&
    entrySum === 0 &&
    unbalancedTransfers === 0 &&
    mismatchedAccounts === 0 &&
    overdrawnUserAccounts === 0;
  return {
    accountCount,
    transferCount,
    balanceSum,
    entrySum,
    unbalancedTransfers,
    mismatchedAccounts,
    overdrawnUserAccounts,
    consistent,
  };
}
