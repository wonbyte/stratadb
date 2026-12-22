/**
 * Leases: locks with fencing tokens, for agents that must not work on the
 * same thing at once.
 *
 * A lease has a name (validated like a key, and living in that key's
 * slot), a holder (an id the caller chooses), an expiry and a fencing
 * token. Acquiring succeeds when the lease is free or its expiry has
 * passed, and hands out a new token: the slot's next commit sequence
 * (keyed.ts), so a lease's tokens strictly increase and never repeat,
 * across expiry, slot moves, restores and promotions. Renewing moves the
 * expiry on and releasing ends the lease; both name the token, and are
 * refused (`lease_lost`) unless the lease is still held with it, unexpired.
 *
 * A lock alone cannot keep a holder that was paused past its expiry from
 * writing after the next holder began: the token can. A key-value write or
 * a transaction commit may carry a fence (`name=token`), checked in the
 * write's own transaction (`requireFence`): the write is refused unless
 * the lease is held, now, with exactly that token. The lease must be in
 * the write's slot for that check to be atomic: a fenced write's keys
 * share the lease's {hash tag}, or it is refused `keys_not_colocated`.
 *
 * Rows travel with their slot like every other slot row (slot-data.ts,
 * slot-moves.ts), are logged and backed up (changelog.ts), and a
 * promotion ends every lease of the slots it takes over (promotion.ts
 * adoptSlots), so no token issued before a promotion passes a fence
 * after it. The clock decides only expiry; nothing is ordered by it.
 *
 * There must never be an `await` in this module.
 */

import { DomainError } from "../core/errors";
import type { Migration } from "../core/migrations";
import { validateId, validateKey } from "../core/validation";
import { requireOwned } from "../slots/ownership";
import { slotOf } from "../slots/partition";
import { collectGarbage } from "./kv";
import {
  findKeyed,
  isRecorded,
  nextSeq,
  ownedByAnother,
  recordKeyed,
  type KeyedOp,
} from "./keyed";

/** The shortest lease, in milliseconds. */
export const MIN_LEASE_TTL_MS = 1_000;
/** The longest lease, in milliseconds: an hour. Renew for longer. */
export const MAX_LEASE_TTL_MS = 60 * 60 * 1_000;
/**
 * How long an expired lease's row is kept, in milliseconds, before a
 * write to its slot deletes it. Only GET tells the difference: a deleted
 * lease reads as never held.
 */
export const EXPIRED_LEASE_RETENTION_MS = 24 * 60 * 60 * 1_000;
/** Expired leases one write deletes, at most. */
const LEASE_GC_ROWS = 16;

/** The columns of `leases`, as shard migration 31 created them. */
export const LEASES_COLUMNS: readonly string[] = [
  "name",
  "slot",
  "holder",
  "token",
  "expires_at",
  "acquired_at",
];

/** Shard migration 31: the leases table. */
export const LEASES_MIGRATION_STATEMENTS: Migration["statements"] = [
  `CREATE TABLE leases (
     name TEXT PRIMARY KEY,
     slot INTEGER NOT NULL,
     holder TEXT NOT NULL,
     token INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     acquired_at INTEGER NOT NULL
   )`,
  "CREATE INDEX leases_by_slot ON leases (slot, expires_at)",
];

/**
 * Shard migration 41: who acquired a lease, as `<token>:<client>`, so a
 * release names the client that acquired it. Nullable: a row from before,
 * or one acquired again by code from before (whose token no longer
 * matches the stored one), has no known acquirer and is released by its
 * token alone, as before.
 */
export const LEASE_ACQUIRED_BY_MIGRATION_STATEMENTS: Migration["statements"] = [
  "ALTER TABLE leases ADD COLUMN acquired_by TEXT",
];

/** A lease as a reader sees it. */
export interface LeaseState {
  readonly name: string;
  /** Whether the lease is held now (acquired and not expired). */
  readonly held: boolean;
  /** The holder and token while held; null otherwise. */
  readonly holder: string | null;
  readonly token: number | null;
  /** When it expires, in milliseconds since the epoch; null when free. */
  readonly expiresAt: number | null;
}

/** A held lease, as acquire and renew answer it. */
export interface LeaseGrant {
  readonly name: string;
  readonly holder: string;
  /** The fencing token: pass it to renew, release and fenced writes. */
  readonly token: number;
  readonly expiresAt: number;
  /** True when this answered a retry of an earlier request. */
  readonly replayed: boolean;
}

/** A fence a write carries: the lease it needs held, and its token. */
export interface Fence {
  readonly name: string;
  readonly fencingToken: number;
}

type LeaseRow = {
  holder: string;
  fencing_token: number;
  expires_at: number;
  /** `<token>:<client>` since shard migration 41; null before. */
  acquired_by: string | null;
};

/**
 * @throws DomainError `invalid_request` for a bad name, holder or ttl.
 */
export function validateLease(lease: {
  readonly name: string;
  readonly holder?: string;
  readonly ttlMs?: number;
  readonly fencingToken?: number;
}): void {
  validateKey(lease.name);
  if (lease.holder !== undefined) {
    validateId(lease.holder, "holder");
  }
  if (
    lease.ttlMs !== undefined &&
    (!Number.isSafeInteger(lease.ttlMs) ||
      lease.ttlMs < MIN_LEASE_TTL_MS ||
      lease.ttlMs > MAX_LEASE_TTL_MS)
  ) {
    throw new DomainError(
      "invalid_request",
      `ttlMs must be a whole number of milliseconds from ${MIN_LEASE_TTL_MS} to ${MAX_LEASE_TTL_MS}`,
    );
  }
  if (
    lease.fencingToken !== undefined &&
    (!Number.isSafeInteger(lease.fencingToken) || lease.fencingToken < 1)
  ) {
    throw new DomainError(
      "invalid_request",
      "a fencing token is a positive integer",
    );
  }
}

function readLease(sql: SqlStorage, name: string): LeaseRow | null {
  return (
    sql
      .exec<LeaseRow>(
        "SELECT holder, token AS fencing_token, expires_at, acquired_by FROM leases WHERE name = ?",
        name,
      )
      .toArray()[0] ?? null
  );
}

function lost(): DomainError {
  return new DomainError(
    "lease_lost",
    "the lease is not held with this token: it expired, was released, or another holder acquired it",
  );
}

/** Deletes a few leases of the slot that expired long ago. */
function sweepLeases(sql: SqlStorage, slot: number, now: number): void {
  sql.exec(
    `DELETE FROM leases WHERE name IN (
       SELECT name FROM leases WHERE slot = ? AND expires_at < ? LIMIT ?
     )`,
    slot,
    now - EXPIRED_LEASE_RETENTION_MS,
    LEASE_GC_ROWS,
  );
}

/** The lease's state now. */
export function getLease(
  sql: SqlStorage,
  name: string,
  now: number,
): LeaseState {
  validateLease({ name });
  requireOwned(sql, slotOf(name), [name]);
  const row = readLease(sql, name);
  if (row === null || row.expires_at <= now) {
    return { name, held: false, holder: null, token: null, expiresAt: null };
  }
  return {
    name,
    held: true,
    holder: row.holder,
    token: row.fencing_token,
    expiresAt: row.expires_at,
  };
}

/**
 * Acquires a free or expired lease for `holder`, with a new fencing token.
 * A retry under the same idempotency key answers the grant it made, while
 * that grant still holds the lease. Must run inside `transactionSync`.
 * @throws DomainError `lease_held` while another grant holds it (the same
 *   holder included: one grant at a time), `lease_lost` for a retry whose
 *   grant has ended, `idempotency_conflict`, `invalid_request`,
 *   `stale_map`, `slot_migrating`.
 */
export function acquireLease(
  sql: SqlStorage,
  lease: {
    readonly name: string;
    readonly holder: string;
    readonly ttlMs: number;
  },
  op: KeyedOp,
  now: number,
  by: string | null = null,
): LeaseGrant {
  validateLease(lease);
  const { name, holder } = lease;
  const slot = slotOf(name);
  requireOwned(sql, slot, [name]);
  const replay = findKeyed(sql, slot, op, now);
  const row = readLease(sql, name);
  if (replay !== null) {
    if (row === null || row.fencing_token !== replay || row.expires_at <= now) {
      throw lost();
    }
    return {
      name,
      holder: row.holder,
      token: row.fencing_token,
      expiresAt: row.expires_at,
      replayed: true,
    };
  }
  if (row !== null && row.expires_at > now) {
    throw new DomainError(
      "lease_held",
      `the lease is held until ${row.expires_at}; acquire it again after that, or wait for its release`,
    );
  }
  const issued = nextSeq(sql, slot);
  const expiresAt = now + lease.ttlMs;
  sql.exec(
    `INSERT INTO leases (name, slot, holder, token, expires_at, acquired_at,
       acquired_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE
       SET holder = excluded.holder, token = excluded.token,
           expires_at = excluded.expires_at,
           acquired_at = excluded.acquired_at,
           acquired_by = excluded.acquired_by`,
    name,
    slot,
    holder,
    issued,
    expiresAt,
    now,
    by === null ? null : `${issued}:${by}`,
  );
  recordKeyed(sql, slot, op, issued, now);
  sweepLeases(sql, slot, now);
  collectGarbage(sql, slot, now);
  return { name, holder, token: issued, expiresAt, replayed: false };
}

/**
 * Moves the expiry of a lease held with `token` to `ttlMs` from now. A
 * retry under the same idempotency key answers the lease as it is, while
 * the token still holds it. Must run inside `transactionSync`.
 * Only the client that acquired it renews it (`by`), as only it releases
 * it: a token is a slot's sequence number, and another client that read
 * or guessed it could keep the lease held after its holder stopped.
 * @throws DomainError `lease_lost` unless the token holds the lease now,
 *   `forbidden` when another client acquired it.
 */
export function renewLease(
  sql: SqlStorage,
  lease: {
    readonly name: string;
    readonly fencingToken: number;
    readonly ttlMs: number;
  },
  op: KeyedOp,
  now: number,
  by: string | null = null,
): LeaseGrant {
  validateLease(lease);
  const { name, fencingToken } = lease;
  const slot = slotOf(name);
  requireOwned(sql, slot, [name]);
  const replay = findKeyed(sql, slot, op, now);
  const row = readLease(sql, name);
  if (
    row === null ||
    row.fencing_token !== fencingToken ||
    row.expires_at <= now
  ) {
    throw lost();
  }
  if (ownedByAnother(row.acquired_by ?? null, fencingToken, by)) {
    throw new DomainError(
      "forbidden",
      "another client acquired this lease: only the client that acquired it may renew it",
    );
  }
  if (replay !== null) {
    return {
      name,
      holder: row.holder,
      token: fencingToken,
      expiresAt: row.expires_at,
      replayed: true,
    };
  }
  const expiresAt = now + lease.ttlMs;
  sql.exec("UPDATE leases SET expires_at = ? WHERE name = ?", expiresAt, name);
  recordKeyed(sql, slot, op, fencingToken, now);
  collectGarbage(sql, slot, now);
  return {
    name,
    holder: row.holder,
    token: fencingToken,
    expiresAt,
    replayed: false,
  };
}

/**
 * Ends a lease held with `token`. A retry under the same idempotency key
 * answers success again. Must run inside `transactionSync`.
 * Only the client that acquired it releases it (`by`; found by the
 * security audit: tokens are a slot's sequence numbers, and a suspended
 * client may still release, so another client's release is refused).
 * @returns whether this answered a retry of an earlier release.
 * @throws DomainError `lease_lost` unless the token holds the lease (an
 *   expired lease still named by its token is released all the same),
 *   `forbidden` when another client acquired it.
 */
export function releaseLease(
  sql: SqlStorage,
  lease: { readonly name: string; readonly fencingToken: number },
  op: KeyedOp,
  now: number,
  by: string | null = null,
): { readonly replayed: boolean } {
  validateLease(lease);
  const { name, fencingToken } = lease;
  const slot = slotOf(name);
  requireOwned(sql, slot, [name]);
  if (findKeyed(sql, slot, op, now) !== null) {
    return { replayed: true };
  }
  const row = readLease(sql, name);
  if (row === null || row.fencing_token !== fencingToken) {
    throw lost();
  }
  if (ownedByAnother(row.acquired_by ?? null, fencingToken, by)) {
    throw new DomainError(
      "forbidden",
      "another client acquired this lease: only the client that acquired it may release it",
    );
  }
  sql.exec("DELETE FROM leases WHERE name = ?", name);
  recordKeyed(sql, slot, op, fencingToken, now);
  collectGarbage(sql, slot, now);
  return { replayed: false };
}

/**
 * Checks a fenced write's fence, in the write's transaction: the lease is
 * in the write's slot and held now with exactly the fence's token. A
 * write that is a replay (its idempotency record is in the slot) is let
 * through, to replay the answer it had.
 * @throws DomainError `keys_not_colocated` when the lease is in another
 *   slot, `lease_lost` when the token does not hold it now,
 *   `stale_map` or `slot_migrating`.
 */
export function requireFence(
  sql: SqlStorage,
  slot: number,
  fence: Fence,
  idempotencyKey: string,
  now: number,
): void {
  validateLease(fence);
  if (slotOf(fence.name) !== slot) {
    throw notColocated();
  }
  requireOwned(sql, slot, [fence.name]);
  if (isRecorded(sql, slot, idempotencyKey, now)) {
    return;
  }
  const row = readLease(sql, fence.name);
  if (
    row === null ||
    row.fencing_token !== fence.fencingToken ||
    row.expires_at <= now
  ) {
    throw lost();
  }
}

/** The refusal of a fence whose lease is not in the write's slot. */
export function notColocated(): DomainError {
  return new DomainError(
    "keys_not_colocated",
    "a fenced write's keys must share the lease's slot: give the lease and the keys the same {hash tag}",
  );
}

/**
 * Ends every lease of `slot`: a promotion does this for the slots it
 * takes over, so no token issued before it passes a fence after it.
 */
export function endLeases(sql: SqlStorage, slot: number): void {
  sql.exec("DELETE FROM leases WHERE slot = ?", slot);
}
