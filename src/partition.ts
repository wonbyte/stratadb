/**
 * Partitioning: every key and every account id maps to one of a fixed number
 * of slots, and slots (not individual keys) are what shards own and what
 * rebalancing moves.
 *
 * Why slots instead of hashing straight to a shard: with `hash % shardCount`
 * a change of the shard count would move almost every key. With a fixed slot
 * count, the key-to-slot mapping never changes; only the small slot-to-shard
 * table does, and a rebalance moves whole slots one at a time.
 */

/**
 * Number of slots. Fixed forever: changing it would change which slot every
 * existing key belongs to. 256 slots allow up to 256 shards and keep the
 * shard map small enough to read on every cold start.
 */
export const SLOT_COUNT = 256;

/** FNV-1a 32-bit parameters (public-domain hash by Fowler, Noll and Vo). */
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

const encoder = new TextEncoder();

/**
 * Returns the slot of a key or account id.
 *
 * Uses FNV-1a over the UTF-8 bytes: synchronous (so a shard can re-check
 * ownership without an await), dependency-free, and identical in the Worker
 * and in every Durable Object. It is not a cryptographic hash, and does not
 * need to be: it only spreads keys.
 *
 * THIS FUNCTION MUST NEVER CHANGE once data exists. It decides where data
 * lives, so any change would make existing data unreachable.
 */
export function slotOf(text: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (const byte of encoder.encode(text)) {
    hash ^= byte;
    // Math.imul keeps the multiplication in 32 bits; >>> 0 makes it unsigned.
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  // Fold the high bits into the low bits before reducing: the low bits of
  // FNV alone are its weakest.
  return ((hash ^ (hash >>> 16)) >>> 0) % SLOT_COUNT;
}
