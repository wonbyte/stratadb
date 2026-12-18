/**
 * The cluster-wide invariant checker.
 *
 * Each shard can check itself (see `auditLedger`), but the properties that
 * matter most span shards:
 *
 *  - Money is conserved: all balances, on all shards, sum to zero.
 *  - Every transfer is whole: exactly one debit and one credit, which
 *    cancel out, wherever the two accounts live (the "deep" check).
 *  - A slot has at most one owner, and when no move is in progress exactly
 *    the owner the shard map names.
 *
 * The checker only reads. It looks at shards one after another, not at one
 * instant, so on a busy cluster a transfer may be caught between its two
 * legs; the report says how many holds were pending so that an operator
 * can tell "in flight" from "broken". On a quiet cluster every check is
 * exact.
 */

import type { DirectoryStatus } from "../directory/store";
import {
  sumAuthoritativeBalances,
  type EntryLeg,
  type EntryLegPage,
  type LedgerAudit,
} from "../ledger/ledger";
import { SLOT_COUNT } from "../slots/partition";
import { directoryStub, shardStub } from "../cluster/residency";
import { withRetry } from "../core/retry";
import { allShards, placedOwner } from "../cluster/shard-map";
import type { SlotRecord } from "../slots/ownership";

/** The audit of one shard. */
export interface ShardAudit {
  readonly shard: string;
  readonly ledger: LedgerAudit;
  /** How many slots this shard has in each state. */
  readonly slots: Readonly<Record<SlotRecord["state"], number>>;
}

/** The audit of the whole cluster. */
export interface ClusterAudit {
  readonly mapVersion: number;
  readonly movesInProgress: number;
  readonly shards: readonly ShardAudit[];
  /**
   * Sum of all balances, each slot counted once on the shard that is
   * authoritative for it. Zero when money is conserved. Only exact up to
   * 2^53 in magnitude; `exactBalanceSum` always is.
   */
  readonly balanceSum: number;
  /** `balanceSum` exactly, as a decimal string. */
  readonly exactBalanceSum: string;
  /** Prepared transfer legs awaiting a decision, cluster-wide. */
  readonly pendingHolds: number;
  /** Slots that two or more shards claim to own. Must always be empty. */
  readonly doublyOwnedSlots: readonly number[];
  /**
   * Slots that are not being moved and whose map owner does not have them
   * in the `owned` state. Must be empty.
   */
  readonly misplacedSlots: readonly number[];
  /**
   * Transfers without exactly one debit and one credit that cancel out.
   * Null when the deep check was not requested. Non-empty only while a
   * cross-shard transfer is between its two commits (see `pendingHolds`),
   * or if something is wrong.
   */
  readonly unpairedTransfers: readonly string[] | null;
  /** True when the deep check stopped at {@link MAX_AUDIT_LEGS}. */
  readonly truncated: boolean;
  /** True when every check that was run passed. */
  readonly consistent: boolean;
}

/**
 * Most entry legs the deep check reads before giving up. Bounds the memory
 * and time of one audit request; a ledger larger than this needs an
 * offline audit from the R2 backups instead.
 */
export const MAX_AUDIT_LEGS = 200_000;

/** Most unpaired transfer ids listed in a report. */
const MAX_REPORTED_TRANSFERS = 100;

function countStates(
  records: readonly SlotRecord[],
): Record<SlotRecord["state"], number> {
  const counts = { owned: 0, exporting: 0, importing: 0, released: 0 };
  for (const record of records) {
    counts[record.state] += 1;
  }
  return counts;
}

/** Separates the parts of a pair key; cannot occur in an id. */
const PAIR_SEPARATOR = " ";

/**
 * Identifies one transfer for the pairing check: its id together with its
 * two accounts. A transfer id only has to be unique per account (see
 * ledger.ts), so the same id may legitimately name two transfers between
 * unrelated accounts; grouping by id alone would report both as broken.
 */
function pairKey(leg: EntryLeg): string {
  // semguard: -keys-compared-in-sqlite-order -- account ids are ASCII, and the order only pairs two legs
  const [first, second] = [leg.accountId, leg.counterparty].sort();
  return [leg.transferId, first, second].join(PAIR_SEPARATOR);
}

/**
 * Sums every transfer's legs across the given shards.
 * @returns the ids of transfers that are not one debit plus one credit
 *   summing to zero, and whether the scan was cut short.
 */
export async function findUnpairedTransfers(
  env: Cloudflare.Env,
  shardNames: readonly string[],
): Promise<{ unpaired: string[]; truncated: boolean }> {
  const totals = new Map<string, { sum: number; legs: number }>();
  let read = 0;
  for (const [shardIndex, name] of shardNames.entries()) {
    let after: EntryLegPage["next"] = null;
    do {
      const cursor = after;
      // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page, and the scan stops at MAX_AUDIT_LEGS counted across shards in order
      const page: EntryLegPage = await withRetry(() =>
        shardStub(env, name).listEntryLegs(cursor),
      );
      for (const leg of page.legs) {
        const key = pairKey(leg);
        const total = totals.get(key) ?? { sum: 0, legs: 0 };
        totals.set(key, {
          sum: total.sum + leg.amount,
          legs: total.legs + 1,
        });
      }
      read += page.legs.length;
      after = page.next;
    } while (after !== null && read < MAX_AUDIT_LEGS);
    if (
      read >= MAX_AUDIT_LEGS &&
      (after !== null || shardIndex < shardNames.length - 1)
    ) {
      // Totals are incomplete, so nothing can be concluded from them.
      return { unpaired: [], truncated: true };
    }
  }
  const unpaired = [...totals]
    .filter(([, total]) => total.legs !== 2 || total.sum !== 0)
    .map(([key]) => key.slice(0, key.indexOf(PAIR_SEPARATOR)));
  return { unpaired, truncated: false };
}

/** Times an audit is taken while slots move and it finds a problem. */
const AUDIT_ATTEMPTS_WHILE_MOVING = 5;
/** Pause between those attempts. */
const AUDIT_RETRY_PAUSE_MS = 300;

/**
 * Audits every shard named in the shard map, and optionally every
 * transfer.
 *
 * The shards are read one after another, not at one instant. While slots
 * move, a slot can change hands between two reads and be counted on both
 * shards or on neither, which looks like a fault but is not. So an audit
 * that finds a problem while moves are in progress is taken again, a
 * moment later; a real fault is found every time, a race is not.
 */
export async function auditCluster(
  env: Cloudflare.Env,
  deep: boolean,
): Promise<ClusterAudit> {
  for (let attempt = 1; ; attempt++) {
    // semguard: -typescript/no-await-in-loop -- an audit is taken again only when the previous one found a problem while slots moved
    const audit = await auditOnce(env, deep);
    if (
      audit.consistent ||
      audit.truncated ||
      audit.movesInProgress === 0 ||
      attempt >= AUDIT_ATTEMPTS_WHILE_MOVING
    ) {
      return audit;
    }
    // semguard: -typescript/no-await-in-loop -- the pause between audit attempts
    await new Promise((resolve) => setTimeout(resolve, AUDIT_RETRY_PAUSE_MS));
  }
}

async function auditOnce(
  env: Cloudflare.Env,
  deep: boolean,
): Promise<ClusterAudit> {
  const directory: DirectoryStatus = await withRetry(() =>
    directoryStub(env).status(),
  );
  const { map, moves } = directory;
  // Shards in the map, plus both ends of every move in progress.
  // semguard: -keys-compared-in-sqlite-order -- shard names are ASCII: UTF-16 order is SQLite's
  const shardNames = [
    ...new Set([
      ...allShards(map),
      ...moves.flatMap((move) => [move.from, move.to]),
    ]),
  ].sort();

  const owners = new Array<string[]>(SLOT_COUNT);
  // A placement's shard owns its slots for the placement's prefix only:
  // counted per placement, apart from the slot's owner.
  const placedOwners = new Map<string, string[]>();
  const shards: ShardAudit[] = [];
  for (const name of shardNames) {
    // semguard: -typescript/no-await-in-loop -- one shard's full-ledger audit at a time, so the scans do not load every shard at once
    const [ledger, records] = await Promise.all([
      withRetry(() => shardStub(env, name).auditLedger()),
      withRetry(() => shardStub(env, name).listSlots()),
    ]);
    shards.push({ shard: name, ledger, slots: countStates(records) });
    for (const record of records) {
      if (record.state !== "owned") {
        continue;
      }
      // From an older shard, `restrictions` is absent: held whole.
      const only = (record.restrictions ?? []).find(
        (restriction) => restriction.kind === "only",
      );
      if (only === undefined) {
        (owners[record.slot] ??= []).push(name);
      } else {
        const unit = `${record.slot}\u0000${only.prefix}`;
        placedOwners.set(unit, [...(placedOwners.get(unit) ?? []), name]);
      }
    }
  }

  const moving = new Set(moves.map((move) => move.slot));
  const doublyOwnedSlots: number[] = [];
  const misplacedSlots: number[] = [];
  map.slots.forEach((mapOwner, slot) => {
    const claimed = owners[slot] ?? [];
    if (claimed.length > 1) {
      doublyOwnedSlots.push(slot);
    } else if (!moving.has(slot) && claimed[0] !== mapOwner) {
      misplacedSlots.push(slot);
    }
  });
  for (const placement of map.placements ?? []) {
    map.slots.forEach((_owner, slot) => {
      const mapOwner = placedOwner(placement, slot);
      const claimed =
        placedOwners.get(`${slot}\u0000${placement.prefix}`) ?? [];
      if (claimed.length > 1) {
        doublyOwnedSlots.push(slot);
      } else if (!moving.has(slot) && (claimed[0] ?? null) !== mapOwner) {
        misplacedSlots.push(slot);
      }
    });
  }

  // Each slot's rows are counted once, on the shard that is authoritative
  // for it, so a slot being copied is not counted twice.
  const balanceSum = sumAuthoritativeBalances(
    shards.map((shard) => shard.ledger),
  );
  const pendingHolds = shards.reduce(
    (sum, shard) => sum + shard.ledger.pendingHolds,
    0,
  );
  const pairing = deep ? await findUnpairedTransfers(env, shardNames) : null;

  const consistent =
    shards.every((shard) => shard.ledger.consistent) &&
    balanceSum === 0n &&
    doublyOwnedSlots.length === 0 &&
    misplacedSlots.length === 0 &&
    (pairing === null || (!pairing.truncated && pairing.unpaired.length === 0));

  return {
    mapVersion: map.version,
    movesInProgress: moves.length,
    shards,
    balanceSum: Number(balanceSum),
    exactBalanceSum: balanceSum.toString(),
    pendingHolds,
    doublyOwnedSlots,
    misplacedSlots,
    unpairedTransfers:
      pairing === null
        ? null
        : pairing.unpaired.slice(0, MAX_REPORTED_TRANSFERS),
    truncated: pairing?.truncated ?? false,
    consistent,
  };
}
