/**
 * Shard: one Durable Object holding a slice of the data in its own SQLite
 * database.
 *
 * Why a Durable Object: there is exactly one live instance per shard name,
 * it is single-threaded, and its storage is local and transactional. That
 * gives each shard serializable transactions without any locking code.
 *
 * Rules every method here follows
 *  - RPC methods are synchronous. With no `await`, the input gate keeps
 *    other requests out for the whole method, so a read and the write that
 *    depends on it are atomic. The output gate then holds the reply until
 *    the writes are durable, so a caller never sees a result that could
 *    still be lost.
 *  - Domain failures are RETURNED as a `Result`, never thrown across RPC
 *    (see errors.ts). Anything that throws is a bug or an infrastructure
 *    fault.
 *  - No state lives in instance fields. Fields vanish on eviction; SQLite
 *    does not.
 */

import { DurableObject } from "cloudflare:workers";
import { capture, type Result } from "./errors";
import {
  applyTransfer,
  auditLedger,
  createAccount,
  getAccount,
  getTransfer,
  LEDGER_MIGRATION_STATEMENTS,
  listEntries,
  type Account,
  type AccountKind,
  type CreateAccountOutcome,
  type EntryPage,
  type LedgerAudit,
  type Transfer,
  type TransferOutcome,
  type TransferRequest,
} from "./ledger";
import { log } from "./log";
import { runMigrations, type Migration } from "./migrations";
import { validateKey, validateValue } from "./validation";

/**
 * The shard's schema history. Append only; never edit a shipped entry.
 */
export const SHARD_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "key-value table",
    statements: [
      "CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
    ],
  },
  {
    version: 2,
    name: "ledger tables",
    statements: LEDGER_MIGRATION_STATEMENTS,
  },
];

/** Whether a put created a new key or replaced an existing one. */
export type PutOutcome = "created" | "updated";

/** A SQLite-backed shard. See the module comment for its concurrency rules. */
export class Shard extends DurableObject<Cloudflare.Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Synchronous, so the schema is current before the first request runs.
    runMigrations(ctx.storage, SHARD_MIGRATIONS);
  }

  /** Reads a value. Returns null when the key does not exist. */
  getValue(key: string): Result<string | null> {
    return capture(() => {
      validateKey(key);
      const rows = this.sql
        .exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key)
        .toArray();
      return rows[0]?.value ?? null;
    });
  }

  /**
   * Writes a value. Idempotent: repeating the same put leaves the same state
   * (only the reported outcome changes from "created" to "updated").
   */
  putValue(key: string, value: string): Result<PutOutcome> {
    return capture(() => {
      validateKey(key);
      validateValue(value);
      // The existence check and the write are both synchronous, so no other
      // request can slip in between them.
      return this.ctx.storage.transactionSync(() => {
        const existed = this.keyExists(key);
        this.sql.exec(
          "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          key,
          value,
        );
        return existed ? "updated" : "created";
      });
    });
  }

  /**
   * Deletes a key. Idempotent: deleting a missing key succeeds.
   * @returns whether the key existed.
   */
  deleteValue(key: string): Result<boolean> {
    return capture(() => {
      validateKey(key);
      const cursor = this.sql.exec("DELETE FROM kv WHERE key = ?", key);
      return cursor.rowsWritten > 0;
    });
  }

  /** Creates a ledger account. Idempotent; see {@link createAccount}. */
  createAccount(
    accountId: string,
    kind: AccountKind,
  ): Result<CreateAccountOutcome> {
    return capture(() =>
      this.ctx.storage.transactionSync(() =>
        createAccount(this.sql, accountId, kind),
      ),
    );
  }

  /** Reads a ledger account. */
  getAccount(accountId: string): Result<Account> {
    return capture(() => getAccount(this.sql, accountId));
  }

  /**
   * Moves money between two accounts of this shard, exactly once per
   * transfer id. See {@link applyTransfer}.
   *
   * @param requestId the Worker request that caused this call, so one
   *   transfer can be followed through Worker and shard logs.
   */
  transfer(
    request: TransferRequest,
    requestId: string,
  ): Result<TransferOutcome> {
    const result = capture(() =>
      this.ctx.storage.transactionSync(() => applyTransfer(this.sql, request)),
    );
    log("info", "transfer", {
      requestId,
      transferId: request.transferId,
      shard: this.ctx.id.name,
      outcome: describeTransferResult(result),
      seq: result.ok ? result.value.transfer.seq : undefined,
    });
    return result;
  }

  /** Reads a committed transfer by id. */
  getTransfer(transferId: string): Result<Transfer> {
    return capture(() => getTransfer(this.sql, transferId));
  }

  /** Lists one page of an account's entries. See {@link listEntries}. */
  listEntries(
    accountId: string,
    after: number,
    limit: number,
  ): Result<EntryPage> {
    return capture(() => listEntries(this.sql, accountId, after, limit));
  }

  /** Checks the ledger invariants of this shard. Read-only. */
  auditLedger(): LedgerAudit {
    return auditLedger(this.sql);
  }

  private keyExists(key: string): boolean {
    return (
      this.sql.exec("SELECT 1 FROM kv WHERE key = ?", key).toArray().length > 0
    );
  }
}

/** A short label for the transfer log line. */
function describeTransferResult(result: Result<TransferOutcome>): string {
  if (!result.ok) {
    return result.error.code;
  }
  return result.value.replayed ? "replayed" : "committed";
}
