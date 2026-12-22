/**
 * The Shard's lease and queue RPCs: one class of its chain (see shard.ts).
 * The rules live in kv/leases.ts and kv/queues.ts; each RPC here runs one
 * of them in one synchronous transaction (`write`), or reads, and returns
 * domain failures as a `Result`.
 *
 * A write RPC takes an idempotency key: the Worker sends the client's, or
 * one it makes per request, so a retry of the same call (the router's,
 * after an unknown outcome) replays instead of acting twice. The dead
 * items' requeue and delete need none: doing either twice changes
 * nothing more.
 */

import { capture, type Result } from "../core/errors";
import { sha256Hex } from "../core/digest";
import {
  acquireLease,
  getLease,
  releaseLease,
  renewLease,
  type LeaseGrant,
  type LeaseState,
} from "../kv/leases";
import {
  ackItem,
  claimItems,
  deleteDead,
  enqueueItem,
  extendClaim,
  listDead,
  queueStats,
  releaseItem,
  requeueDead,
  type ClaimedItem,
  type DeadItem,
  type QueueStats,
} from "../kv/queues";
import type { KeyedOp } from "../kv/keyed";
import { ShardPromotion } from "./promotion-rpcs";

/** A keyed operation's fingerprint: its kind and arguments, digested. */
async function keyed(
  idempotencyKey: string,
  kind: string,
  args: readonly unknown[],
): Promise<KeyedOp> {
  return {
    idempotencyKey,
    fingerprint: await sha256Hex(JSON.stringify([kind, ...args])),
  };
}

/**
 * Leases (locks with fencing tokens) and work queues. Abstract, like
 * every class of the chain but the last.
 */
export abstract class ShardCoordination extends ShardPromotion {
  // Leases

  /** The lease's state now. A read. */
  getLease(name: string): Result<LeaseState> {
    return capture(() => getLease(this.sql, name, Date.now()));
  }

  /** Acquires a free or expired lease. See kv/leases.ts acquireLease. */
  async acquireLease(
    lease: {
      readonly name: string;
      readonly holder: string;
      readonly ttlMs: number;
    },
    idempotencyKey: string,
    by: string | null = null,
  ): Promise<Result<LeaseGrant>> {
    const op = await keyed(idempotencyKey, "lease.acquire", [
      lease.name,
      lease.holder,
      lease.ttlMs,
    ]);
    return capture(() =>
      this.writeAs(by, () => acquireLease(this.sql, lease, op, Date.now(), by)),
    );
  }

  /** Renews a lease held with the token. See kv/leases.ts renewLease. */
  async renewLease(
    lease: {
      readonly name: string;
      readonly fencingToken: number;
      readonly ttlMs: number;
    },
    idempotencyKey: string,
    by: string | null = null,
  ): Promise<Result<LeaseGrant>> {
    const op = await keyed(idempotencyKey, "lease.renew", [
      lease.name,
      lease.fencingToken,
      lease.ttlMs,
    ]);
    return capture(() =>
      this.writeAs(by, () => renewLease(this.sql, lease, op, Date.now(), by)),
    );
  }

  /** Releases a lease held with the token. See kv/leases.ts releaseLease. */
  async releaseLease(
    lease: { readonly name: string; readonly fencingToken: number },
    idempotencyKey: string,
    by: string | null = null,
  ): Promise<Result<{ readonly replayed: boolean }>> {
    const op = await keyed(idempotencyKey, "lease.release", [
      lease.name,
      lease.fencingToken,
    ]);
    return capture(() =>
      // Not writeAs: a suspended client may still let go of its own lease;
      // `by` makes sure it is its own.
      this.write(() => releaseLease(this.sql, lease, op, Date.now(), by)),
    );
  }

  // Queues

  /** Adds an item, at most once per idempotency key. */
  async enqueueItem(
    item: {
      readonly queue: string;
      readonly value: string;
      readonly delayMs: number;
      readonly maxAttempts: number;
    },
    idempotencyKey: string,
    by: string | null = null,
  ): Promise<Result<{ readonly id: number; readonly replayed: boolean }>> {
    const op = await keyed(idempotencyKey, "queue.enqueue", [
      item.queue,
      item.value,
      item.delayMs,
      item.maxAttempts,
    ]);
    return capture(() =>
      this.writeAs(by, () => enqueueItem(this.sql, item, op, Date.now())),
    );
  }

  /** Claims visible items. See kv/queues.ts claimItems. */
  async claimItems(
    item: {
      readonly queue: string;
      readonly visibilityMs: number;
      readonly max: number;
    },
    idempotencyKey: string,
    by: string | null = null,
  ): Promise<Result<ClaimedItem[]>> {
    const op = await keyed(idempotencyKey, "queue.claim", [
      item.queue,
      item.visibilityMs,
      item.max,
    ]);
    return capture(() =>
      this.writeAs(by, () => claimItems(this.sql, item, op, Date.now(), by)),
    );
  }

  /** Acks a claimed item: deletes it. */
  async ackItem(
    item: {
      readonly queue: string;
      readonly id: number;
      readonly claimToken: number;
    },
    idempotencyKey: string,
    by: string | null = null,
  ): Promise<Result<{ readonly replayed: boolean }>> {
    const op = await keyed(idempotencyKey, "queue.ack", [
      item.queue,
      item.id,
      item.claimToken,
    ]);
    return capture(() =>
      // Not writeAs: a suspended client may still let go of its own claim;
      // `by` makes sure it is its own.
      this.write(() => ackItem(this.sql, item, op, Date.now(), by)),
    );
  }

  /** Gives a claimed item back (or to the dead items, at its limit). */
  async releaseItem(
    item: {
      readonly queue: string;
      readonly id: number;
      readonly claimToken: number;
      readonly delayMs: number;
    },
    idempotencyKey: string,
    by: string | null = null,
  ): Promise<
    Result<{
      readonly dead: boolean;
      readonly visibleAt: number | null;
      readonly replayed: boolean;
    }>
  > {
    const op = await keyed(idempotencyKey, "queue.release", [
      item.queue,
      item.id,
      item.claimToken,
      item.delayMs,
    ]);
    return capture(() =>
      this.write(() => releaseItem(this.sql, item, op, Date.now(), by)),
    );
  }

  /** Extends a claim's timeout. */
  async extendClaim(
    item: {
      readonly queue: string;
      readonly id: number;
      readonly claimToken: number;
      readonly visibilityMs: number;
    },
    idempotencyKey: string,
    by: string | null = null,
  ): Promise<
    Result<{ readonly claimExpiresAt: number; readonly replayed: boolean }>
  > {
    const op = await keyed(idempotencyKey, "queue.extend", [
      item.queue,
      item.id,
      item.claimToken,
      item.visibilityMs,
    ]);
    return capture(() =>
      this.writeAs(by, () => extendClaim(this.sql, item, op, Date.now(), by)),
    );
  }

  /** The queue's counts. A read. */
  queueStats(queue: string): Result<QueueStats> {
    return capture(() => queueStats(this.sql, queue, Date.now()));
  }

  /** One page of the queue's dead items. A read. */
  listDead(item: {
    readonly queue: string;
    readonly after: number;
    readonly limit: number;
  }): Result<{ readonly items: DeadItem[]; readonly next: number | null }> {
    return capture(() => listDead(this.sql, item, Date.now()));
  }

  /** Makes a dead item visible again. Idempotent. */
  requeueDead(
    item: {
      readonly queue: string;
      readonly id: number;
    },
    by: string | null = null,
  ): Result<{ readonly requeued: boolean }> {
    return capture(() =>
      this.writeAs(by, () => requeueDead(this.sql, item, Date.now())),
    );
  }

  /** Deletes a dead item. Idempotent. */
  deleteDead(
    item: {
      readonly queue: string;
      readonly id: number;
    },
    by: string | null = null,
  ): Result<{ readonly deleted: boolean }> {
    return capture(() =>
      this.writeAs(by, () => deleteDead(this.sql, item, Date.now())),
    );
  }
}
