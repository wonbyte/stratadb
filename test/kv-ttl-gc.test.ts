import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  collectGarbage,
  commitKeys,
  nextExpirySweep,
  readKeys,
  slotsWithExpiredKeys,
  VERSION_RETENTION_MS,
} from "../src/kv";
import { slotOf } from "../src/partition";
import { freshShard, unique } from "./helpers";

/**
 * A write's expiry is worked out when the request is parsed (the Worker
 * turns `ttl` into an absolute time), but the write can commit later: a
 * multi-slot transaction stores its writes at prepare and applies them at
 * commit, possibly much later. So a write can arrive already past its
 * expiry. Collecting its version must not let the value it replaced come
 * back.
 */
describe("a version written after its own expiry", () => {
  const t0 = 1_000_000_000_000;
  // The client asked for a 1 s time-to-live at parse time; the commit
  // landed 30 s later.
  const expiresAt = t0 + 2_000;
  const committedAt = t0 + 31_000;
  // Past the expiry plus retention, but not past the write plus retention.
  const gcAt = expiresAt + VERSION_RETENTION_MS + 10;
  const later = committedAt + VERSION_RETENTION_MS + 10;

  /**
   * Writes "old", then "new" with the early expiry. `legacy` stores the
   * expiry as given, as versions written before it was clamped were.
   */
  async function overwriteLate(legacy: boolean) {
    const shard = await freshShard();
    const key = unique("{ttl-gc}k");
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      const write = (value: string, at: number, ttl?: number) =>
        commitKeys(
          sql,
          {
            reads: [],
            writes: [
              ttl === undefined
                ? { key, value }
                : { key, value, expiresAt: ttl },
            ],
            idempotencyKey: unique("w"),
            fingerprint: value,
          },
          "transaction_conflict",
          at,
        );
      state.storage.transactionSync(() => {
        write("old", t0);
        write("new", committedAt, expiresAt);
        if (legacy) {
          sql.exec(
            "UPDATE kv_versions SET expires_at = ? WHERE key = ? AND seq = 2",
            expiresAt,
            key,
          );
        }
      });
    });
    return { shard, key };
  }

  for (const legacy of [false, true]) {
    const suffix = legacy ? " (stored before the clamp)" : "";

    it(`is not collected before the value it replaced${suffix}`, async () => {
      const { shard, key } = await overwriteLate(legacy);
      await runInDurableObject(shard, (_instance, state) => {
        const sql = state.storage.sql;
        const read = (now: number) =>
          readKeys(sql, [key], null, { now, waitForCommits: true }).items[0]
            ?.value;
        expect(read(gcAt)).toBeNull();
        state.storage.transactionSync(() =>
          collectGarbage(sql, slotOf(key), gcAt),
        );
        expect(read(gcAt)).toBeNull();
        // Once both are past retention both go, and the key stays absent.
        state.storage.transactionSync(() =>
          collectGarbage(sql, slotOf(key), later),
        );
        expect(read(later)).toBeNull();
        expect(
          sql.exec("SELECT 1 FROM kv_versions WHERE key = ?", key).toArray(),
        ).toHaveLength(0);
      });
    });

    it(`is swept no earlier than the write's own retention${suffix}`, async () => {
      const { shard, key } = await overwriteLate(legacy);
      await runInDurableObject(shard, (_instance, state) => {
        const sql = state.storage.sql;
        const slot = slotOf(key);
        expect(slotsWithExpiredKeys(sql, gcAt, 1000)).not.toContain(slot);
        expect(slotsWithExpiredKeys(sql, later, 1000)).toContain(slot);
        expect(nextExpirySweep(sql)).toBeGreaterThan(
          committedAt + VERSION_RETENTION_MS,
        );
      });
    });
  }

  it("keeps the expiry it was given when that is still ahead", async () => {
    const shard = await freshShard();
    const key = unique("{ttl-gc}k");
    await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      state.storage.transactionSync(() =>
        commitKeys(
          sql,
          {
            reads: [],
            writes: [{ key, value: "v", expiresAt: t0 + 60_000 }],
            idempotencyKey: unique("w"),
            fingerprint: "v",
          },
          "transaction_conflict",
          t0,
        ),
      );
      const item = readKeys(sql, [key], null, { now: t0, waitForCommits: true })
        .items[0];
      expect(item?.expiresAt).toBe(t0 + 60_000);
    });
  });
});
