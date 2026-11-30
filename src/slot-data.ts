/**
 * Copying a slot's data between shards: paged export from the source, paged
 * import into the target, and the final purge on the source.
 *
 * A slot can hold more data than fits in one RPC message, so it is copied
 * in pages. The Directory drives the loop and persists the cursor after
 * every page, so a crash resumes where it stopped. Import is an upsert:
 * receiving the same page twice leaves the same rows, which is what makes
 * the resume (and any retry) safe.
 *
 * The source is frozen (state `exporting`) for the whole copy, so the pages
 * together are a consistent snapshot even though they are read at different
 * times.
 */

import type { AccountKind } from "./ledger";

/** A key-value row in transit. */
export interface KvRecord {
  readonly key: string;
  readonly value: string;
}

/** An account row in transit. */
export interface AccountRecord {
  readonly accountId: string;
  readonly kind: AccountKind;
  readonly balance: number;
  readonly version: number;
}

/** A ledger entry row in transit. */
export interface EntryRecord {
  readonly accountId: string;
  readonly version: number;
  readonly transferId: string;
  readonly counterparty: string;
  readonly amount: number;
  readonly balanceAfter: number;
}

/**
 * Where an export stands. Tables are exported one after another (`phase`);
 * within a table, rows after (`key`, `version`) in primary-key order.
 */
export interface SlotCursor {
  readonly phase: "kv" | "accounts" | "entries";
  readonly key: string;
  readonly version: number;
}

/** One page of a slot's data. Only the current phase's array is filled. */
export interface SlotPage {
  readonly kv: readonly KvRecord[];
  readonly accounts: readonly AccountRecord[];
  readonly entries: readonly EntryRecord[];
  /** Cursor for the next page, or null when the slot is fully exported. */
  readonly next: SlotCursor | null;
}

/** The cursor of the first page. The empty key sorts before every real key. */
export const FIRST_SLOT_CURSOR: SlotCursor = {
  phase: "kv",
  key: "",
  version: 0,
};

/** Most rows in one page. */
export const EXPORT_PAGE_ROWS = 200;

/**
 * Approximate byte budget of one page of key-value rows. Values can be 64
 * KiB each, so a page is cut by size as well as by row count to stay far
 * below RPC message limits.
 */
export const EXPORT_PAGE_BYTES = 512 * 1024;

const EMPTY_PAGE = { kv: [], accounts: [], entries: [] };

function exportKv(sql: SqlStorage, slot: number, cursor: SlotCursor): SlotPage {
  const kv: KvRecord[] = [];
  let bytes = 0;
  let exhausted = true;
  // Iterating lets the loop stop early on the byte budget without loading
  // the rest. Stopping early is safe: there is no await in this function,
  // so the cursor is never left open across one.
  for (const row of sql.exec<{ key: string; value: string }>(
    "SELECT key, value FROM kv WHERE slot = ? AND key > ? ORDER BY key LIMIT ?",
    slot,
    cursor.key,
    EXPORT_PAGE_ROWS + 1,
  )) {
    if (kv.length === EXPORT_PAGE_ROWS || bytes >= EXPORT_PAGE_BYTES) {
      exhausted = false;
      break;
    }
    kv.push({ key: row.key, value: row.value });
    // String length undercounts multi-byte text, which is fine for a budget.
    bytes += row.key.length + row.value.length;
  }
  const last = kv.at(-1);
  const next: SlotCursor =
    exhausted || last === undefined
      ? { phase: "accounts", key: "", version: 0 }
      : { phase: "kv", key: last.key, version: 0 };
  return { ...EMPTY_PAGE, kv, next };
}

function exportAccounts(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
): SlotPage {
  const rows = sql
    .exec<{
      account_id: string;
      kind: string;
      balance: number;
      version: number;
    }>(
      `SELECT account_id, kind, balance, version FROM accounts
       WHERE slot = ? AND account_id > ? ORDER BY account_id LIMIT ?`,
      slot,
      cursor.key,
      EXPORT_PAGE_ROWS,
    )
    .toArray();
  const accounts = rows.map((row): AccountRecord => ({
    accountId: row.account_id,
    kind: row.kind === "system" ? "system" : "user",
    balance: row.balance,
    version: row.version,
  }));
  const last = accounts.at(-1);
  const next: SlotCursor =
    accounts.length < EXPORT_PAGE_ROWS || last === undefined
      ? { phase: "entries", key: "", version: 0 }
      : { phase: "accounts", key: last.accountId, version: 0 };
  return { ...EMPTY_PAGE, accounts, next };
}

function exportEntries(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
): SlotPage {
  // Row-value comparison walks the (account_id, version) primary key order.
  const rows = sql
    .exec<{
      account_id: string;
      version: number;
      transfer_id: string;
      counterparty: string;
      amount: number;
      balance_after: number;
    }>(
      `SELECT account_id, version, transfer_id, counterparty, amount, balance_after
       FROM entries
       WHERE slot = ? AND (account_id, version) > (?, ?)
       ORDER BY account_id, version LIMIT ?`,
      slot,
      cursor.key,
      cursor.version,
      EXPORT_PAGE_ROWS,
    )
    .toArray();
  const entries = rows.map((row): EntryRecord => ({
    accountId: row.account_id,
    version: row.version,
    transferId: row.transfer_id,
    counterparty: row.counterparty,
    amount: row.amount,
    balanceAfter: row.balance_after,
  }));
  const last = entries.at(-1);
  const next: SlotCursor | null =
    entries.length < EXPORT_PAGE_ROWS || last === undefined
      ? null
      : { phase: "entries", key: last.accountId, version: last.version };
  return { ...EMPTY_PAGE, entries, next };
}

/**
 * Reads one page of a slot's data, starting after `cursor`. The caller must
 * have checked that the slot is in the `exporting` state.
 */
export function exportSlotPage(
  sql: SqlStorage,
  slot: number,
  cursor: SlotCursor,
): SlotPage {
  switch (cursor.phase) {
    case "kv":
      return exportKv(sql, slot, cursor);
    case "accounts":
      return exportAccounts(sql, slot, cursor);
    case "entries":
      return exportEntries(sql, slot, cursor);
  }
}

/**
 * Writes one page into this shard. Upserts, so applying a page twice is
 * harmless. The caller must have checked that the slot is `importing` and
 * must run this inside `transactionSync`.
 */
export function importSlotPage(
  sql: SqlStorage,
  slot: number,
  page: SlotPage,
): void {
  for (const row of page.kv) {
    sql.exec(
      "INSERT OR REPLACE INTO kv (key, value, slot) VALUES (?, ?, ?)",
      row.key,
      row.value,
      slot,
    );
  }
  for (const row of page.accounts) {
    sql.exec(
      "INSERT OR REPLACE INTO accounts (account_id, slot, kind, balance, version) VALUES (?, ?, ?, ?, ?)",
      row.accountId,
      slot,
      row.kind,
      row.balance,
      row.version,
    );
  }
  for (const row of page.entries) {
    sql.exec(
      `INSERT OR REPLACE INTO entries
         (account_id, version, slot, transfer_id, counterparty, amount, balance_after)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      row.accountId,
      row.version,
      slot,
      row.transferId,
      row.counterparty,
      row.amount,
      row.balanceAfter,
    );
  }
}

/**
 * Deletes every row of a slot. Used by the source once the target owns the
 * slot, and by a target before it starts a fresh import. Must run inside
 * `transactionSync` together with the ownership change it belongs to.
 */
export function purgeSlot(sql: SqlStorage, slot: number): void {
  sql.exec("DELETE FROM kv WHERE slot = ?", slot);
  sql.exec("DELETE FROM entries WHERE slot = ?", slot);
  sql.exec("DELETE FROM accounts WHERE slot = ?", slot);
}
