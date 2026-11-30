/**
 * Shard: one Durable Object holding a set of slots in its own SQLite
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
 *  - Every data method first checks, in that same synchronous block, that
 *    this shard owns the slot of the key (see slots.ts). The caller's shard
 *    map is never trusted.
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
  LEDGER_MIGRATION_STATEMENTS,
  listEntries,
  type Account,
  type AccountKind,
  type CreateAccountOutcome,
  type EntryPage,
  type LedgerAudit,
  type TransferOutcome,
  type TransferRequest,
} from "./ledger";
import { log } from "./log";
import { runMigrations, type Migration } from "./migrations";
import { slotOf } from "./partition";
import {
  exportSlotPage,
  importSlotPage,
  purgeSlot,
  type SlotCursor,
  type SlotPage,
} from "./slot-data";
import {
  activateSlot,
  assignSlots,
  beginExport,
  beginImport,
  findSlot,
  listSlots,
  releaseSlot,
  requireOwned,
  requireState,
  SLOTS_MIGRATION_STATEMENTS,
  type SlotRecord,
} from "./slots";
import { validateKey, validateValue } from "./validation";

/**
 * The shard's schema history. Append only; never edit a shipped entry.
 */
export const SHARD_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "slot ownership table",
    statements: SLOTS_MIGRATION_STATEMENTS,
  },
  {
    version: 2,
    name: "key-value table",
    statements: [
      // `slot` is stored so a slot's rows can be exported and deleted with
      // one indexed range scan when the slot moves to another shard.
      `CREATE TABLE kv (
         key TEXT PRIMARY KEY,
         value TEXT NOT NULL,
         slot INTEGER NOT NULL
       ) WITHOUT ROWID`,
      "CREATE INDEX kv_by_slot ON kv (slot, key)",
    ],
  },
  {
    version: 3,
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

  // ---------------------------------------------------------------------
  // Key-value
  // ---------------------------------------------------------------------

  /** Reads a value. Returns null when the key does not exist. */
  getValue(key: string): Result<string | null> {
    return capture(() => {
      this.ownedKeySlot(key);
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
      const slot = this.ownedKeySlot(key);
      validateValue(value);
      // The existence check and the write are both synchronous, so no other
      // request can slip in between them.
      return this.ctx.storage.transactionSync(() => {
        const existed = this.keyExists(key);
        this.sql.exec(
          `INSERT INTO kv (key, value, slot) VALUES (?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          key,
          value,
          slot,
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
      this.ownedKeySlot(key);
      const cursor = this.sql.exec("DELETE FROM kv WHERE key = ?", key);
      return cursor.rowsWritten > 0;
    });
  }

  // ---------------------------------------------------------------------
  // Ledger
  // ---------------------------------------------------------------------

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
    });
    return result;
  }

  /** Lists one page of an account's entries. See {@link listEntries}. */
  listEntries(
    accountId: string,
    after: number,
    limit: number,
  ): Result<EntryPage> {
    return capture(() => listEntries(this.sql, accountId, after, limit));
  }

  /** Checks the ledger rows of this shard. Read-only. */
  auditLedger(): LedgerAudit {
    return auditLedger(this.sql);
  }

  // ---------------------------------------------------------------------
  // Slot ownership and migration. Called only by the Directory, which
  // drives the transitions in the order documented in slots.ts. Every
  // method is idempotent so the Directory can retry after any failure.
  // ---------------------------------------------------------------------

  /** Bootstrap: take ownership of slots this shard has no record of. */
  assignSlots(slots: readonly number[], mapVersion: number): void {
    this.ctx.storage.transactionSync(() =>
      assignSlots(this.sql, slots, mapVersion),
    );
  }

  /** Source: stop serving `slot` so that it can be copied. */
  beginSlotExport(slot: number): Result<void> {
    return capture(() => beginExport(this.sql, slot));
  }

  /** Source: read one page of the frozen slot. */
  exportSlotPage(slot: number, cursor: SlotCursor): Result<SlotPage> {
    return capture(() => {
      requireState(this.sql, slot, "exporting", "export a page of");
      return exportSlotPage(this.sql, slot, cursor);
    });
  }

  /**
   * Target: get ready to receive `slot`. Rows left behind by an earlier,
   * unfinished import of the same slot are cleared when the import starts
   * (not when it is retried), so a retry never discards copied pages.
   */
  beginSlotImport(slot: number): Result<void> {
    return capture(() =>
      this.ctx.storage.transactionSync(() => {
        const wasImporting = this.slotIs(slot, "importing");
        beginImport(this.sql, slot);
        if (!wasImporting) {
          purgeSlot(this.sql, slot);
        }
      }),
    );
  }

  /** Target: store one page. Applying the same page twice is harmless. */
  importSlotPage(slot: number, page: SlotPage): Result<void> {
    return capture(() =>
      this.ctx.storage.transactionSync(() => {
        requireState(this.sql, slot, "importing", "import a page into");
        importSlotPage(this.sql, slot, page);
      }),
    );
  }

  /** Target: the copy is complete and the new map is committed; serve. */
  activateSlot(slot: number, mapVersion: number): Result<void> {
    return capture(() => activateSlot(this.sql, slot, mapVersion));
  }

  /**
   * Source: the target owns the slot now. Marks it released and deletes its
   * rows in one transaction, so the shard never holds data for a slot it
   * has given up without knowing it.
   */
  releaseSlot(slot: number, mapVersion: number): Result<void> {
    return capture(() =>
      this.ctx.storage.transactionSync(() => {
        if (releaseSlot(this.sql, slot, mapVersion)) {
          purgeSlot(this.sql, slot);
        }
      }),
    );
  }

  /** Lists this shard's slot records. For audits, operators and tests. */
  listSlots(): SlotRecord[] {
    return listSlots(this.sql);
  }

  // ---------------------------------------------------------------------

  /** Validates a key and checks that this shard owns its slot. */
  private ownedKeySlot(key: string): number {
    validateKey(key);
    const slot = slotOf(key);
    requireOwned(this.sql, slot);
    return slot;
  }

  private slotIs(slot: number, state: SlotRecord["state"]): boolean {
    return findSlot(this.sql, slot)?.state === state;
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
