/**
 * Cluster-wide consistent restore: every shard rebuilt as of one point in
 * time, into copies that together form a state the ledger could have been
 * in, and that can then be put into service together.
 *
 * Restoring shards one by one to the same time is not enough: a
 * cross-shard transfer is committed on its two shards at slightly
 * different moments, so a cut through the middle can find it committed on
 * one copy and only prepared (a hold), or not yet seen at all, on the
 * other. The coordinator's decision cannot be asked for either: it is
 * live history, possibly made after the restore point.
 *
 *   1. restore  every shard in the map into `<shard>-<suffix>`, as of
 *               `time`. Each copy stops at the end of a source
 *               transaction, so each is a state its shard was really in.
 *   2. close    each copy stopped by its own shard's clock, and clocks
 *               disagree: a copy can stop just before the prepare of a
 *               transfer (or key-value transaction part) that another
 *               copy shows committed. Such a copy is replayed further
 *               along its own log, to just past that prepare, until no
 *               commit is missing its other side (closeCut).
 *   3. trim     a slot that was moving at the restore point is in two
 *               copies: complete in the source's (`owned` or `exporting`)
 *               and partial in the target's (`importing`). Each copy keeps
 *               the slots it was authoritative for, as `owned`, and drops
 *               the rest. Every slot must then be in exactly one copy.
 *   4. settle   each restored hold is committed when its counterpart leg
 *               is in the other copy's ledger (the transfer had committed
 *               there before the cut, so it was decided "commit"), and
 *               aborted otherwise (neither leg committed before the cut:
 *               dropping both holds leaves the transfer wholly undone).
 *               Prepared parts of multi-slot key-value transactions are
 *               settled the same way: committed when some part of the
 *               transaction has a commit record in any copy.
 *   5. audit    balances must sum to zero, no hold may remain, and every
 *               transfer must have both legs. A transfer committed on one
 *               copy whose other side is in no log within
 *               MAX_CLOCK_SKEW_MS of the cut shows up here; the copies are
 *               then not promotable and another time should be tried.
 *
 * Then `promoteRestoredCluster` hands every slot to the copies in one new
 * map version (Directory.promoteCluster). Copies stay inert until then:
 * none of the above touches a live shard.
 */

import { findUnpairedTransfers } from "./audit";
import type { PromotionReport } from "../directory/promotions";
import type { DirectoryStatus } from "../directory/store";
import { DomainError, unwrap, type Result } from "../core/errors";
import type { Hold, TransferLeg } from "../ledger/holds";
import type { KvPartRef, PreparedPart } from "../kv/txn";
import { sumAuthoritativeBalances, type LedgerAudit } from "../ledger/ledger";
import { log } from "../core/log";
import { slotOf, SLOT_COUNT } from "../slots/partition";
import { directoryStub, shardStub } from "../cluster/residency";
import { withRetry } from "../core/retry";
import {
  findLogMarks,
  type LogMark,
  type RestoreReport,
} from "../backup/backup";
import { slotsByShard } from "../cluster/shard-map";
import type { SlotRecord } from "../slots/ownership";

/** A suffix names one cluster restore: its copies are `<shard>-<suffix>`. */
const SUFFIX_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** One restored copy in a cluster restore. */
export interface RestoredCopy {
  readonly source: string;
  readonly copy: string;
  /** The source LSN the copy was restored to. */
  readonly restoredLsn: number;
  /** How many slots it is authoritative for. */
  readonly slots: number;
}

/** The consistency check of a set of restored copies. */
export interface CopiesAudit {
  /**
   * Sum of all balances over the copies. Zero when money is conserved.
   * Only exact up to 2^53 in magnitude; `exactBalanceSum` always is.
   */
  readonly balanceSum: number;
  /** `balanceSum` exactly, as a decimal string. */
  readonly exactBalanceSum: string;
  readonly pendingHolds: number;
  /** Prepared multi-slot key-value transaction parts still unsettled. */
  readonly pendingKvParts: number;
  /** Key-value transaction locks still held. */
  readonly pendingKvLocks: number;
  /** Transfers without exactly one debit and one credit that cancel out. */
  readonly unpairedTransfers: readonly string[];
  /** Multi-slot key-value transactions missing a peer slot's commit record. */
  readonly unpairedKvTxns: readonly string[];
  /** True when a pairing or log-mark scan stopped at its limit. */
  readonly truncated: boolean;
  readonly consistent: boolean;
}

/** What a cluster restore did. */
export interface ClusterRestoreReport extends CopiesAudit {
  readonly time: number;
  readonly suffix: string;
  readonly copies: readonly RestoredCopy[];
  /** Restored holds committed and aborted to make the cut consistent. */
  readonly holds: { readonly committed: number; readonly aborted: number };
  /** Prepared multi-slot key-value transaction parts, likewise. */
  readonly kvParts: { readonly committed: number; readonly aborted: number };
  /** Copies replayed past `time` so no transfer or transaction is cut in two. */
  readonly advanced: readonly AdvancedCopy[];
}

/** A copy moved past `time` to close the cut. */
export interface AdvancedCopy {
  readonly copy: string;
  readonly from: number;
  readonly to: number;
}

/**
 * How far past the restore point a copy may be advanced to close the cut,
 * by its own shard's clock: a bound on how far the shards' clocks
 * disagree, plus how long a transfer takes.
 */
export const MAX_CLOCK_SKEW_MS = 60_000;

/** Rounds of advancing copies before giving up on closing the cut. */
const MAX_CLOSURE_ROUNDS = 8;
/**
 * Sources whose logs closeCut reads at once (like listSnapshots'
 * MANIFEST_READ_CONCURRENCY, src/backup/backup.ts).
 */
export const LOG_MARK_READ_CONCURRENCY = 8;

/** Most unpaired transfers listed in a report. */
const MAX_REPORTED_TRANSFERS = 100;

/** Most items sent in one restoredEntries / restoredKvCommits RPC call. */
const RPC_BATCH_SIZE = 500;

function shard(env: Cloudflare.Env, name: string) {
  return shardStub(env, name);
}

function refuse(reason: string): never {
  throw new DomainError("promotion_refused", reason);
}

function validateSuffix(suffix: unknown): asserts suffix is string {
  if (typeof suffix !== "string" || !SUFFIX_PATTERN.test(suffix)) {
    throw new DomainError(
      "invalid_request",
      "suffix must be 1 to 32 characters of a-z 0-9 -, starting with a letter or digit",
    );
  }
}

/** The live shards in the map and the copy name each restores into. */
async function plan(
  env: Cloudflare.Env,
  suffix: string,
): Promise<{ source: string; copy: string }[]> {
  const status: DirectoryStatus = await withRetry(() =>
    directoryStub(env).status(),
  );
  if (status.moves.length > 0 || status.promotion !== null) {
    throw new DomainError(
      "rebalance_in_progress",
      "slots are being moved or promoted; try again once that is done",
    );
  }
  if (
    (status.map.placements ?? []).some((placement) =>
      placement.slots.some((owner) => owner !== null),
    )
  ) {
    // Its copies could not be promoted (promotions.ts): say so first.
    throw new DomainError(
      "promotion_refused",
      "tenant placements hold keys: a cluster restore is not supported with placements yet; restore single keys with POST /admin/restore-keys",
    );
  }
  // semguard: -keys-compared-in-sqlite-order -- shard names are ASCII: UTF-16 order is SQLite's
  return [...slotsByShard(status.map).keys()].sort().map((source) => ({
    source,
    copy: `${source}-${suffix}`,
  }));
}

/**
 * Restores the whole cluster as of `time` into copies named
 * `<shard>-<suffix>` and makes them consistent with one another (see the
 * module comment). Touches no live shard. The report's `consistent` says
 * whether the copies can be promoted.
 *
 * @throws DomainError `invalid_request` for a bad suffix or time,
 *   `rebalance_in_progress` while slots move, a restore's own error (for
 *   example `backup_incomplete`, or `restore_target_not_empty` when the
 *   suffix was used before: discard those copies or pick another), and
 *   `promotion_refused` when the copies do not cover every slot exactly
 *   once (the shards in the map today are not the ones that held the data
 *   at `time`: restore to a point after the last rebalance or promotion).
 */
export async function restoreCluster(
  env: Cloudflare.Env,
  suffix: unknown,
  time: unknown,
): Promise<ClusterRestoreReport> {
  validateSuffix(suffix);
  if (typeof time !== "number" || !Number.isSafeInteger(time) || time <= 0) {
    throw new DomainError(
      "invalid_request",
      "time must be milliseconds since the epoch",
    );
  }
  const pairs = await plan(env, suffix);

  // 1. Restore. In parallel: each copy reads only its own source's backup.
  const reports = await Promise.all(
    pairs.map(async ({ source, copy }) => {
      const result: Result<RestoreReport> = await shard(env, copy).restoreFrom(
        source,
        { time },
      );
      if (!result.ok) {
        throw new DomainError(
          result.error.code,
          `${copy}: ${result.error.reason}`,
        );
      }
      return result.value;
    }),
  );

  // 2. Close: advance copies whose shard's clock ran ahead (see closeCut).
  const restoredLsns = new Map(
    pairs.map(({ copy }, index) => [copy, reports[index]?.restoredLsn ?? 0]),
  );
  const closed = await closeCut(env, pairs, restoredLsns, time);
  const advanced = closed.advanced;

  // 3. Trim: keep in each copy only the slots it is authoritative for.
  const { holder, held } = await holders(env, pairs);
  for (const { copy } of pairs) {
    const slots = held.get(copy) ?? [];
    unwrap(
      // semguard: -typescript/no-await-in-loop -- copies are trimmed one at a time, so the first failure stops the restore before another copy is changed
      await withRetry(
        async (): Promise<Result<void>> =>
          await shard(env, copy).trimRestoredCopy(slots),
      ),
    );
  }

  // 4. Settle: commit a hold whose counterpart leg committed before the cut.
  // Read in parallel, like the restores: each copy reports only its own.
  const restoredHolds = await Promise.all(
    pairs.map(async ({ copy }) =>
      unwrap(
        await withRetry(
          async (): Promise<Result<Hold[]>> =>
            await shard(env, copy).restoredHolds(),
        ),
      ),
    ),
  );
  const holdsByCopy = new Map<string, Hold[]>(
    pairs.map(({ copy }, index) => [copy, restoredHolds[index] ?? []]),
  );
  const lookups = new Map<string, Hold[]>();
  for (const holds of holdsByCopy.values()) {
    for (const hold of holds) {
      const where = holder[slotOf(hold.counterparty)] ?? "";
      let list = lookups.get(where);
      if (list === undefined) {
        list = [];
        lookups.set(where, list);
      }
      list.push(hold);
    }
  }
  const committed = new Set<Hold>();
  for (const [copy, holds] of lookups) {
    if (copy === "") {
      continue;
    }
    // semguard: -typescript/no-await-in-loop -- one copy's lookups at a time, each in batches of RPC_BATCH_SIZE, so no copy gets a burst of RPCs
    const legs = await restoredEntriesChunked(
      shard(env, copy),
      holds.map((hold) => ({
        accountId: hold.counterparty,
        transferId: hold.transferId,
      })),
    );
    holds.forEach((hold, index) => {
      const leg = legs[index];
      if (
        leg !== null &&
        leg !== undefined &&
        leg.counterparty === hold.accountId &&
        leg.amount === -hold.amount
      ) {
        committed.add(hold);
      }
    });
  }
  for (const [copy, holds] of holdsByCopy) {
    if (holds.length === 0) {
      continue;
    }
    const decisions = holds.map((hold) => ({
      leg: {
        transferId: hold.transferId,
        accountId: hold.accountId,
        counterparty: hold.counterparty,
        amount: hold.amount,
        attempt: hold.attempt,
      },
      commit: committed.has(hold),
    }));
    unwrap(
      // semguard: -typescript/no-await-in-loop -- holds are settled one copy at a time, so the first failure stops the restore before another copy is changed
      await withRetry(
        async (): Promise<Result<void>> =>
          await shard(env, copy).settleRestoredHolds(decisions),
      ),
    );
  }
  const holdCount = [...holdsByCopy.values()].reduce(
    (sum, holds) => sum + holds.length,
    0,
  );
  const kvParts = await settleKvParts(
    env,
    pairs.map(({ copy }) => copy),
  );

  // 5. Audit.
  const audit = await auditCopies(
    env,
    pairs.map(({ copy }) => copy),
    closed.truncated,
  );
  const report: ClusterRestoreReport = {
    time,
    suffix,
    copies: pairs.map(({ source, copy }, index) => ({
      source,
      copy,
      restoredLsn: restoredLsns.get(copy) ?? reports[index]?.restoredLsn ?? 0,
      slots: held.get(copy)?.length ?? 0,
    })),
    advanced,
    holds: { committed: committed.size, aborted: holdCount - committed.size },
    kvParts,
    ...audit,
  };
  const holdsCommitted: number = report.holds.committed;
  const holdsAborted: number = report.holds.aborted;
  log(report.consistent ? "info" : "error", "cluster restored", {
    suffix: report.suffix,
    time: report.time,
    copies: pairs.length,
    copiesAdvanced: advanced.length,
    holdsCommitted,
    holdsAborted,
    // semguard: -log-fields-flat -- the exact sum of the restored balances, a decimal string
    balanceSum: report.exactBalanceSum,
    unpairedTransfers: report.unpairedTransfers.length,
    consistent: report.consistent,
  });
  return report;
}

/**
 * Finds the copy authoritative for each slot: the one whose source owned
 * it (or was exporting it) at the cut.
 *
 * @throws DomainError `promotion_refused` when a slot is in two copies or
 *   in none.
 */
async function holders(
  env: Cloudflare.Env,
  pairs: readonly { copy: string }[],
): Promise<{
  holder: (string | undefined)[];
  held: Map<string, number[]>;
}> {
  const holder: (string | undefined)[] = Array.from(
    { length: SLOT_COUNT },
    () => undefined,
  );
  const held = new Map<string, number[]>();
  // Read in parallel (each copy lists only its own slots), then checked in
  // the order of the pairs.
  const listed: SlotRecord[][] = await Promise.all(
    pairs.map(({ copy }) => withRetry(() => shard(env, copy).listSlots())),
  );
  for (const [index, { copy }] of pairs.entries()) {
    const records = listed[index] ?? [];
    const slots: number[] = [];
    for (const record of records) {
      if (record.state !== "owned" && record.state !== "exporting") {
        continue;
      }
      const other = holder[record.slot];
      if (other !== undefined) {
        refuse(`slot ${record.slot} is held by both ${other} and ${copy}`);
      }
      holder[record.slot] = copy;
      slots.push(record.slot);
    }
    held.set(copy, slots);
  }
  const missing = holder.flatMap((copy, slot) =>
    copy === undefined ? [slot] : [],
  );
  if (missing.length > 0) {
    refuse(
      `no copy holds slots ${missing.slice(0, 10).join(", ")}: the shards in the map now are not the ones that held the data at that time; restore to a point after the last rebalance or promotion`,
    );
  }
  return { holder, held };
}

/**
 * Makes the cut causally closed: whenever a copy has committed one side of
 * a transfer or one part of a multi-slot transaction, every other copy
 * must have its side too, at least prepared (settling then finishes it).
 *
 * Each copy stops at the last source transaction stamped at or before
 * `time` by its own shard's clock. When one shard's clock runs ahead of
 * another's, the first copy stops early in real terms: it can miss the
 * prepare of a transfer the second copy already shows committed. Such a
 * copy is advanced, along its own source's log, to the end of the
 * transaction that wrote the missing row. That can bring in new commits
 * whose other sides are missing elsewhere, so this repeats until nothing
 * moves (each round only moves copies forward, and only within
 * MAX_CLOCK_SKEW_MS of `time`, so it ends).
 *
 * Rows stamped more than MAX_CLOCK_SKEW_MS after `time` are not looked
 * for: a gap that needs them stays, and the audit reports it.
 *
 * @param restoredLsns each copy's LSN; updated as copies advance.
 * @returns the copies advanced, with the LSNs they moved between.
 */
export async function closeCut(
  env: Cloudflare.Env,
  pairs: readonly { source: string; copy: string }[],
  restoredLsns: Map<string, number>,
  time: number,
): Promise<{ readonly advanced: AdvancedCopy[]; readonly truncated: boolean }> {
  const advanced = new Map<string, AdvancedCopy>();
  let truncated = false;
  for (let round = 0; round < MAX_CLOSURE_ROUNDS; round++) {
    // semguard: -typescript/no-await-in-loop -- each closure round reads the slots after the copies the previous round advanced
    const { holder } = await holders(env, pairs);
    const marksByCopy = new Map<string, readonly LogMark[]>();
    // A few at a time, each reading only its own source's log: every
    // read holds up to a segment (BACKUP_OBJECT_BYTES) in this Worker's
    // memory, so all of a large cluster's at once could exhaust it.
    // Results stay in pair order.
    const allFound: Awaited<ReturnType<typeof findLogMarks>>[] = [];
    for (
      let offset = 0;
      offset < pairs.length;
      offset += LOG_MARK_READ_CONCURRENCY
    ) {
      // semguard: -typescript/no-await-in-loop -- one bounded batch of log reads at a time, so a large cluster does not hold every source's segment in memory at once
      const found = await Promise.all(
        pairs
          .slice(offset, offset + LOG_MARK_READ_CONCURRENCY)
          .map(({ source, copy }) =>
            findLogMarks(
              env.BACKUPS,
              source,
              restoredLsns.get(copy) ?? 0,
              time + MAX_CLOCK_SKEW_MS,
            ),
          ),
      );
      allFound.push(...found);
    }
    for (const [index, { copy }] of pairs.entries()) {
      const found = allFound[index];
      if (found === undefined) {
        continue;
      }
      if (found.truncated) {
        truncated = true;
      }
      marksByCopy.set(copy, found.marks);
    }
    const marks = [...marksByCopy.values()].flat();
    if (marks.length === 0) {
      break;
    }

    // Transfers: is the other side committed in the copy that holds it?
    const ledgerMarks = marks.filter(
      (mark) => mark.table !== "kv_parts" && mark.counterparty !== undefined,
    );
    const legsByCopy = new Map<
      string,
      { accountId: string; transferId: string }[]
    >();
    for (const mark of ledgerMarks) {
      const where = holder[slotOf(mark.counterparty ?? "")];
      if (where === undefined) {
        continue;
      }
      let list = legsByCopy.get(where);
      if (list === undefined) {
        list = [];
        legsByCopy.set(where, list);
      }
      list.push({ accountId: mark.counterparty ?? "", transferId: mark.id });
    }
    const committedLegs = new Set<string>();
    for (const [copy, keys] of legsByCopy) {
      // semguard: -typescript/no-await-in-loop -- one copy's lookups at a time, each in batches of RPC_BATCH_SIZE, so no copy gets a burst of RPCs
      const legs = await restoredEntriesChunked(shard(env, copy), keys);
      keys.forEach((key, index) => {
        if (legs[index] !== null && legs[index] !== undefined) {
          committedLegs.add(JSON.stringify([key.transferId, key.accountId]));
        }
      });
    }

    // Multi-slot transactions: has any copy a commit record? One with
    // the transaction's fingerprint: a single-key write may have used the
    // same idempotency key.
    const txns = new Map<string, { txnId: string; fingerprint: string }>();
    for (const mark of marks) {
      if (mark.table === "kv_parts") {
        const txn = { txnId: mark.id, fingerprint: mark.fingerprint ?? "" };
        txns.set(txnKey(txn), txn);
      }
    }
    const committedTxns = new Set<string>();
    if (txns.size > 0) {
      for (const { copy } of pairs) {
        // semguard: -typescript/no-await-in-loop -- one copy's lookups at a time, each in batches of RPC_BATCH_SIZE, so no copy gets a burst of RPCs
        for (const txn of await kvCommitsOn(shard(env, copy), [
          ...txns.values(),
        ])) {
          committedTxns.add(txnKey(txn));
        }
      }
    }

    let moved = false;
    for (const { copy } of pairs) {
      const from = restoredLsns.get(copy) ?? 0;
      // The earliest row of each missing side is enough (a hold, which
      // settling then commits, before the entry that commits it).
      const earliest = new Map<string, number>();
      for (const mark of marksByCopy.get(copy) ?? []) {
        const needed =
          mark.table === "kv_parts"
            ? committedTxns.has(
                txnKey({ txnId: mark.id, fingerprint: mark.fingerprint ?? "" }),
              )
            : committedLegs.has(JSON.stringify([mark.id, mark.counterparty]));
        if (!needed) {
          continue;
        }
        const side = JSON.stringify(
          mark.table === "kv_parts"
            ? [true, mark.id, mark.of, mark.fingerprint ?? ""]
            : [false, mark.id, mark.of],
        );
        earliest.set(
          side,
          Math.min(earliest.get(side) ?? Infinity, mark.endLsn),
        );
      }
      if (earliest.size > 0) {
        // A later round can find the entry that commits a side whose hold
        // an earlier round brought in: that side is there already.
        // semguard: -typescript/no-await-in-loop -- a copy is advanced right after it is checked for the sides it already has; copies are advanced one at a time
        for (const side of await sidesPresent(env, copy, earliest.keys())) {
          earliest.delete(side);
        }
      }
      const target = Math.max(from, ...earliest.values());
      if (target === from) {
        continue;
      }
      // semguard: -typescript/no-await-in-loop -- copies are advanced one at a time, so the first failure stops the round before another copy is changed
      const result: Result<RestoreReport> = await shard(
        env,
        copy,
      ).advanceRestore(target);
      if (!result.ok) {
        throw new DomainError(
          result.error.code,
          `${copy}: ${result.error.reason}`,
        );
      }
      restoredLsns.set(copy, result.value.restoredLsn);
      advanced.set(copy, {
        copy,
        from: advanced.get(copy)?.from ?? from,
        to: result.value.restoredLsn,
      });
      moved = true;
    }
    if (!moved) {
      break;
    }
  }
  return { advanced: [...advanced.values()], truncated };
}

/**
 * Which of these sides (`[isKvPart, id, account or slot]`, as JSON) a
 * copy already holds: a ledger entry or hold for the transfer and
 * account, or a prepared part or commit record for the transaction.
 */
async function sidesPresent(
  env: Cloudflare.Env,
  copy: string,
  sides: Iterable<string>,
): Promise<string[]> {
  const parsed = [...sides].map(
    (side) =>
      [side, JSON.parse(side) as [boolean, string, string, string?]] as const,
  );
  const ledger = parsed.filter(([, [kv]]) => !kv);
  const kv = parsed.filter(([, [isKv]]) => isKv);
  const present: string[] = [];
  if (ledger.length > 0) {
    const stub = shard(env, copy);
    const holds = unwrap(
      await withRetry(
        async (): Promise<Result<Hold[]>> => await stub.restoredHolds(),
      ),
    );
    const held = new Set(
      holds.map((hold) => JSON.stringify([hold.transferId, hold.accountId])),
    );
    const entries = await restoredEntriesChunked(
      stub,
      ledger.map(([, [, transferId, accountId]]) => ({
        accountId,
        transferId,
      })),
    );
    ledger.forEach(([side, [, transferId, accountId]], index) => {
      if (
        entries[index] !== null ||
        held.has(JSON.stringify([transferId, accountId]))
      ) {
        present.push(side);
      }
    });
  }
  if (kv.length > 0) {
    const stub = shard(env, copy);
    const parts = unwrap(
      await withRetry(
        async (): Promise<Result<PreparedPart[]>> =>
          await stub.restoredKvParts(),
      ),
    );
    // A part or commit record counts only in the side's own slot and with
    // the transaction's fingerprint (not a single-key write, or another
    // transaction, that used the same idempotency key).
    const sideOf = (txnId: string, slot: number, fingerprint: string) =>
      JSON.stringify([true, txnId, String(slot), fingerprint]);
    const found = new Set(
      parts.map((part) =>
        sideOf(part.txnId, part.slot, part.fingerprint ?? ""),
      ),
    );
    const committed = await kvCommitsOn(
      shard(env, copy),
      kv.map(([, [, txnId, slot, fingerprint = ""]]) => ({
        txnId,
        fingerprint,
        slot: Number(slot),
      })),
    );
    for (const txn of committed) {
      found.add(sideOf(txn.txnId, txn.slot ?? 0, txn.fingerprint));
    }
    for (const [side] of kv) {
      if (found.has(side)) {
        present.push(side);
      }
    }
  }
  return present;
}

/**
 * Settles the prepared parts of multi-slot key-value transactions the
 * copies restored: a part is committed when any copy has a commit record
 * for its transaction (some part had committed before the cut, so the
 * transaction was decided "commit"), and aborted otherwise.
 */
async function settleKvParts(
  env: Cloudflare.Env,
  copies: readonly string[],
): Promise<{ committed: number; aborted: number }> {
  // Read in parallel, like the restores: each copy reports only its own.
  const restoredParts = await Promise.all(
    copies.map(async (copy) =>
      unwrap(
        await withRetry(
          async (): Promise<Result<PreparedPart[]>> =>
            await shard(env, copy).restoredKvParts(),
        ),
      ),
    ),
  );
  const partsByCopy = new Map<string, PreparedPart[]>(
    copies.map((copy, index) => [copy, restoredParts[index] ?? []]),
  );
  // Each transaction once, with its fingerprint: a commit record under the
  // same id from a single-key write is not this transaction's.
  // (kv_parts.fingerprint is NOT NULL; a part without one is asked about
  // by its id alone.)
  const txns = new Map<
    string,
    string | { txnId: string; fingerprint: string }
  >();
  for (const part of [...partsByCopy.values()].flat()) {
    txns.set(
      `${part.txnId}\u0000${part.fingerprint ?? ""}`,
      part.fingerprint === undefined
        ? part.txnId
        : { txnId: part.txnId, fingerprint: part.fingerprint },
    );
  }
  if (txns.size === 0) {
    return { committed: 0, aborted: 0 };
  }
  // Keyed by id and fingerprint: a record of another transaction under
  // the same id decides nothing for this one.
  const decided = new Set<string>();
  const bareIds = [...txns.values()].filter(
    (txn): txn is string => typeof txn === "string",
  );
  const withFingerprint = [...txns.values()].filter(
    (txn): txn is { txnId: string; fingerprint: string } =>
      typeof txn !== "string",
  );
  for (const copy of copies) {
    for (let i = 0; i < bareIds.length; i += RPC_BATCH_SIZE) {
      const batch = bareIds.slice(i, i + RPC_BATCH_SIZE);
      const found = unwrap(
        // semguard: -typescript/no-await-in-loop -- one batch of RPC_BATCH_SIZE lookups at a time against one copy, then the next copy
        await withRetry(
          async (): Promise<Result<string[]>> =>
            await shard(env, copy).restoredKvCommits(batch),
        ),
      );
      found.forEach((txnId) => decided.add(`${txnId}\u0000`));
    }
    // semguard: -typescript/no-await-in-loop -- one copy's lookups at a time, each in batches of RPC_BATCH_SIZE, so no copy gets a burst of RPCs
    for (const txn of await kvCommitsOn(shard(env, copy), withFingerprint)) {
      decided.add(txnKey(txn));
    }
  }
  let committed = 0;
  let aborted = 0;
  for (const [copy, parts] of partsByCopy) {
    if (parts.length === 0) {
      continue;
    }
    const decisions = parts.map((part) => {
      const commit = decided.has(
        txnKey({ txnId: part.txnId, fingerprint: part.fingerprint ?? "" }),
      );
      if (commit) {
        committed += 1;
      } else {
        aborted += 1;
      }
      const ref: KvPartRef = {
        txnId: part.txnId,
        attempt: part.attempt,
        slot: part.slot,
      };
      return { part: ref, commit };
    });
    unwrap(
      // semguard: -typescript/no-await-in-loop -- parts are settled one copy at a time, so the first failure stops the restore before another copy is changed
      await withRetry(
        async (): Promise<Result<void>> =>
          await shard(env, copy).settleRestoredKvParts(decisions),
      ),
    );
  }
  return { committed, aborted };
}

/**
 * How much earlier than its peers a part of a multi-slot transaction may
 * have been applied (by the coordinator's recovery) and its commit record
 * written. See auditCopies.
 */
const KV_PAIRING_MARGIN_MS = 60 * 60 * 1_000;

/** Checks restored copies as one ledger and key-value store. Read-only. */
export async function auditCopies(
  env: Cloudflare.Env,
  copies: readonly string[],
  marksTruncated = false,
): Promise<CopiesAudit> {
  const ledgers: LedgerAudit[] = [];
  let pendingKvParts = 0;
  let pendingKvLocks = 0;
  let kvTruncated = false;
  const kvCommitSet = new Set<string>();
  const kvCommits: {
    readonly slot: number;
    readonly txnId: string;
    readonly fingerprint: string;
    readonly peers: readonly number[];
    readonly expiresAt: number;
  }[] = [];
  let latestWrite: number | null = null;
  for (const copy of copies) {
    // A new stub per attempt: one that threw may be broken.
    // semguard: -typescript/no-await-in-loop -- one copy's full ledger and key-value audit at a time
    const [ledger, kv] = await Promise.all([
      withRetry(() => shard(env, copy).auditLedger()),
      withRetry(() => shard(env, copy).auditKv()),
    ]);
    ledgers.push(ledger);
    pendingKvParts += kv.pendingParts;
    pendingKvLocks += kv.pendingLocks;
    if (kv.truncated) {
      kvTruncated = true;
    }
    if (kv.latestWrite !== null) {
      latestWrite = Math.max(latestWrite ?? kv.latestWrite, kv.latestWrite);
    }
    for (const commit of kv.commits) {
      kvCommits.push(commit);
      kvCommitSet.add(`${commit.slot}\u0000${txnKey(commit)}`);
    }
  }
  // A commit record goes once it has expired and a later write to its slot
  // collects it, so a transaction's records can outlive one another. None
  // was collected after the copies' latest write, so a record that expires
  // KV_PAIRING_MARGIN_MS or more after it must still have its peers (whose
  // records the same commit wrote, a part applied late by recovery at most
  // that much earlier). Older ones are not checked.
  const pairedFrom = (latestWrite ?? 0) + KV_PAIRING_MARGIN_MS;
  const unpairedKvSet = new Set<string>();
  if (!kvTruncated) {
    for (const commit of kvCommits) {
      if (commit.expiresAt < pairedFrom) {
        continue;
      }
      const key = txnKey(commit);
      if (
        commit.peers.length === 0 ||
        commit.peers.some((peer) => !kvCommitSet.has(`${peer}\u0000${key}`))
      ) {
        unpairedKvSet.add(commit.txnId);
      }
    }
  }
  const unpairedKvTxns = [...unpairedKvSet].slice(0, MAX_REPORTED_TRANSFERS);
  const balanceSum = sumAuthoritativeBalances(ledgers);
  const pendingHolds = ledgers.reduce(
    (sum, ledger) => sum + ledger.pendingHolds,
    0,
  );
  const pairing = await findUnpairedTransfers(env, copies);
  const truncated = pairing.truncated || kvTruncated || marksTruncated;
  return {
    balanceSum: Number(balanceSum),
    exactBalanceSum: balanceSum.toString(),
    pendingHolds,
    pendingKvParts,
    pendingKvLocks,
    unpairedTransfers: pairing.unpaired.slice(0, MAX_REPORTED_TRANSFERS),
    unpairedKvTxns,
    truncated,
    consistent:
      ledgers.every((ledger) => ledger.consistent) &&
      balanceSum === 0n &&
      pendingHolds === 0 &&
      pendingKvParts === 0 &&
      pendingKvLocks === 0 &&
      !truncated &&
      pairing.unpaired.length === 0 &&
      unpairedKvTxns.length === 0,
  };
}

/**
 * Puts the copies of a cluster restore into service in place of every
 * shard in the map, in one new map version. Refused unless the copies
 * pass the audit. Everything the live cluster took in after the restore
 * point is gone from the live data (it stays in the old shards' backups).
 */
export async function promoteRestoredCluster(
  env: Cloudflare.Env,
  suffix: unknown,
): Promise<PromotionReport> {
  validateSuffix(suffix);
  const status: DirectoryStatus = await withRetry(() =>
    directoryStub(env).status(),
  );
  const directory = directoryStub(env);
  if (status.promotion === null) {
    const copies = (await plan(env, suffix)).map(({ copy }) => copy);
    const audit = await auditCopies(env, copies);
    if (!audit.consistent) {
      refuse(
        `the copies are not consistent (balance sum ${audit.exactBalanceSum}, ${audit.pendingHolds} holds, ${audit.unpairedTransfers.length} unpaired transfers, ${audit.pendingKvParts} kv parts, ${audit.pendingKvLocks} kv locks, ${audit.unpairedKvTxns.length} unpaired kv txns${audit.truncated ? ", audit truncated" : ""}); restore again to another time`,
      );
    }
    return unwrap(
      await withRetry(
        async (): Promise<Result<PromotionReport>> =>
          await directory.promoteCluster(copies),
      ),
    );
  }
  // Resuming: the map still names the old shards until the commit, and
  // names the copies after it; either way the promotion in progress has
  // the list.
  const copies = status.promotion.copies.map((part) => part.shard);
  const sourceSet = new Set(status.promotion.sources.map((part) => part.shard));
  const matchesSuffix =
    status.promotion.copies.length > 0 &&
    status.promotion.copies.every((part) =>
      part.restoredFrom !== undefined
        ? part.shard === `${part.restoredFrom}-${suffix}`
        : part.shard.endsWith(`-${suffix}`) &&
          sourceSet.has(part.shard.slice(0, -(suffix.length + 1))),
    );
  if (!matchesSuffix) {
    throw new DomainError(
      "rebalance_in_progress",
      `a promotion of ${status.promotion.copy} is already in progress`,
    );
  }
  return unwrap(
    await withRetry(
      async (): Promise<Result<PromotionReport>> =>
        await directory.promoteCluster(copies),
    ),
  );
}

/**
 * Deletes the copies of a cluster restore (those that exist and are still
 * restored copies). Returns the names deleted.
 */
export async function discardRestoredCluster(
  env: Cloudflare.Env,
  suffix: unknown,
): Promise<string[]> {
  validateSuffix(suffix);
  const deleted: string[] = [];
  const pairs = await plan(env, suffix);
  for (const { copy } of pairs) {
    // semguard: -typescript/no-await-in-loop -- a copy is checked to be a restored copy right before it is deleted
    const status = await withRetry(() => shard(env, copy).backupStatus());
    if (status.restoredFrom === null) {
      continue;
    }
    unwrap(
      // semguard: -typescript/no-await-in-loop -- copies are deleted one at a time, so the first failure stops before another is deleted
      await (async (): Promise<Result<void>> =>
        await shard(env, copy).discardCopy())(),
    );
    deleted.push(copy);
  }
  return deleted;
}

/** A multi-slot transaction's key: its id and fingerprint together. */
function txnKey(txn: { txnId: string; fingerprint: string }): string {
  return `${txn.txnId}\u0000${txn.fingerprint}`;
}

/** A commit record to look for: a transaction, and where given its slot. */
interface KvCommitQuery {
  readonly txnId: string;
  readonly fingerprint: string;
  readonly slot?: number;
}

/**
 * The queries the copy `copy` has a commit record for. restoredKvCommits answers
 * with ids alone, so it is asked in rounds in which each id appears
 * once: an id it gives back then names one query, never another
 * transaction (or slot) under the same id.
 */
async function kvCommitsOn(
  copy: ReturnType<typeof shard>,
  queries: readonly KvCommitQuery[],
): Promise<KvCommitQuery[]> {
  const found: KvCommitQuery[] = [];
  let rest = [...queries];
  while (rest.length > 0) {
    const round = new Map<string, KvCommitQuery>();
    const later: KvCommitQuery[] = [];
    for (const query of rest) {
      if (round.has(query.txnId)) {
        later.push(query);
      } else {
        round.set(query.txnId, query);
      }
    }
    const roundValues = [...round.values()];
    const ids = new Set<string>();
    for (let i = 0; i < roundValues.length; i += RPC_BATCH_SIZE) {
      const batch = roundValues.slice(i, i + RPC_BATCH_SIZE);
      const matched = unwrap(
        // semguard: -typescript/no-await-in-loop -- a round's ids are asked in batches of RPC_BATCH_SIZE, one at a time against one copy; the next round waits for this one
        await withRetry(
          async (): Promise<Result<string[]>> =>
            await copy.restoredKvCommits(batch),
        ),
      );
      matched.forEach((id) => ids.add(id));
    }
    found.push(...roundValues.filter((query) => ids.has(query.txnId)));
    rest = later;
  }
  return found;
}

async function restoredEntriesChunked(
  copy: ReturnType<typeof shard>,
  keys: readonly { accountId: string; transferId: string }[],
): Promise<(TransferLeg | null)[]> {
  const result: (TransferLeg | null)[] = [];
  for (let i = 0; i < keys.length; i += RPC_BATCH_SIZE) {
    const batch = keys.slice(i, i + RPC_BATCH_SIZE);
    const legs = unwrap(
      // semguard: -typescript/no-await-in-loop -- batches of RPC_BATCH_SIZE go one at a time, so one copy gets one RPC at a time
      await withRetry(
        async (): Promise<Result<(TransferLeg | null)[]>> =>
          await copy.restoredEntries(batch),
      ),
    );
    result.push(...legs);
  }
  return result;
}
