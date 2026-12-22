/**
 * Leases with fencing tokens and work queues (kv/leases.ts, kv/queues.ts):
 * the rules with time injected, then the shard's RPCs, slot moves,
 * backups and promotions carrying them, and the routes.
 */
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { DomainError, unwrap, type Result } from "../../src/core/errors";
import { AUTO_KEY_PREFIX } from "../../src/kv/kv";
import {
  acquireLease,
  getLease,
  releaseLease,
  renewLease,
  requireFence,
} from "../../src/kv/leases";
import {
  ackItem,
  claimItems,
  enqueueItem,
  extendClaim,
  listDead,
  queueStats,
  releaseItem,
  requeueDead,
} from "../../src/kv/queues";
import type { KeyedOp } from "../../src/kv/keyed";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import { directory, resetCluster, shardStub, status } from "../support/cluster";
import {
  autoKey,
  call,
  callAnonymous,
  callJson,
  freshShard,
  initialOwner,
  moveSlot,
  present,
  unassignedShard,
  unique,
  type ErrorBody,
} from "../support/helpers";

type ShardStub = DurableObjectStub<Shard>;

/** A keyed operation under a key of its own. */
function op(fingerprint = "test"): KeyedOp {
  return {
    idempotencyKey: `${AUTO_KEY_PREFIX}${crypto.randomUUID()}`,
    fingerprint,
  };
}

/**
 * Runs `rules` in one synchronous transaction of `shard`'s storage, as the
 * RPCs do, and answers its value or the code of the DomainError it threw.
 */
function inShard<T>(
  shard: ShardStub,
  rules: (sql: SqlStorage) => T,
): Promise<{ ok: true; value: T } | { ok: false; code: string }> {
  return runInDurableObject(shard, (_instance: Shard, state) => {
    try {
      return {
        ok: true as const,
        value: state.storage.transactionSync(() => rules(state.storage.sql)),
      };
    } catch (error) {
      if (error instanceof DomainError) {
        return { ok: false as const, code: error.code };
      }
      throw error;
    }
  });
}

async function valueIn<T>(
  shard: ShardStub,
  rules: (sql: SqlStorage) => T,
): Promise<T> {
  const result = await inShard(shard, rules);
  if (!result.ok) {
    throw new Error(`refused: ${result.code}`);
  }
  return result.value;
}

async function codeIn(
  shard: ShardStub,
  rules: (sql: SqlStorage) => unknown,
): Promise<string> {
  const result = await inShard(shard, rules);
  return result.ok ? "ok" : result.code;
}

function codeOf(result: Result<unknown>): string {
  return result.ok ? "ok" : result.error.code;
}

const T = 1_700_000_000_000;

describe("leases, time injected", () => {
  it("hands out a token that only grows, and refuses the old one once expired", async () => {
    const shard = await freshShard();
    const name = unique("{lease}:lock");
    const first = await valueIn(shard, (sql) =>
      acquireLease(sql, { name, holder: "a", ttlMs: 1_000 }, op(), T),
    );
    expect(
      await codeIn(shard, (sql) =>
        acquireLease(sql, { name, holder: "b", ttlMs: 1_000 }, op(), T + 999),
      ),
    ).toBe("lease_held");
    // Held until just before its expiry, with its token only.
    const slot = slotOf(name);
    const fence = { name, fencingToken: first.token };
    expect(
      await codeIn(shard, (sql) =>
        requireFence(sql, slot, fence, autoKey(), T + 999),
      ),
    ).toBe("ok");
    expect(
      await codeIn(shard, (sql) =>
        requireFence(
          sql,
          slot,
          { name, fencingToken: first.token + 1 },
          autoKey(),
          T + 999,
        ),
      ),
    ).toBe("lease_lost");

    // Expired: the old holder can neither write, renew nor take it back.
    expect(
      await codeIn(shard, (sql) =>
        requireFence(sql, slot, fence, autoKey(), T + 1_000),
      ),
    ).toBe("lease_lost");
    expect(
      await codeIn(shard, (sql) =>
        renewLease(
          sql,
          { name, fencingToken: first.token, ttlMs: 1_000 },
          op(),
          T + 1_000,
        ),
      ),
    ).toBe("lease_lost");

    const tokens = [first.token];
    for (let round = 1; round <= 5; round++) {
      const now = T + round * 1_000;
      const grant = await valueIn(shard, (sql) =>
        acquireLease(
          sql,
          { name, holder: `h${round}`, ttlMs: 1_000 },
          op(),
          now,
        ),
      );
      tokens.push(grant.token);
    }
    for (let index = 1; index < tokens.length; index++) {
      expect(present(tokens[index], "token")).toBeGreaterThan(
        present(tokens[index - 1], "token"),
      );
    }
    // A token from before can no longer release it either.
    expect(
      await codeIn(shard, (sql) =>
        releaseLease(sql, { name, fencingToken: first.token }, op(), T + 5_500),
      ),
    ).toBe("lease_lost");
    expect(
      await valueIn(shard, (sql) => getLease(sql, name, T + 5_500)),
    ).toMatchObject({ held: true, holder: "h5", token: tokens[5] });
  });

  it("refuses a fence whose lease is in another slot", async () => {
    const shard = await freshShard();
    const name = unique("{lease-a}:lock");
    const grant = await valueIn(shard, (sql) =>
      acquireLease(sql, { name, holder: "a", ttlMs: 1_000 }, op(), T),
    );
    const other = (slotOf(name) + 1) % 1024;
    expect(
      await codeIn(shard, (sql) =>
        requireFence(
          sql,
          other,
          { name, fencingToken: grant.token },
          autoKey(),
          T,
        ),
      ),
    ).toBe("keys_not_colocated");
  });

  it("replays an acquire while its grant holds, and only then", async () => {
    const shard = await freshShard();
    const name = unique("{lease}:lock");
    const keyed = op();
    const grant = await valueIn(shard, (sql) =>
      acquireLease(sql, { name, holder: "a", ttlMs: 1_000 }, keyed, T),
    );
    expect(
      await valueIn(shard, (sql) =>
        acquireLease(sql, { name, holder: "a", ttlMs: 1_000 }, keyed, T + 10),
      ),
    ).toMatchObject({ token: grant.token, replayed: true });
    expect(
      await codeIn(shard, (sql) =>
        acquireLease(
          sql,
          { name, holder: "a", ttlMs: 1_000 },
          keyed,
          T + 1_000,
        ),
      ),
    ).toBe("lease_lost");
    expect(
      await codeIn(shard, (sql) =>
        acquireLease(
          sql,
          { name, holder: "a", ttlMs: 1_000 },
          { ...keyed, fingerprint: "other" },
          T + 10,
        ),
      ),
    ).toBe("idempotency_conflict");
  });

  it("shares the slot's sequence with key versions", async () => {
    const shard = await freshShard();
    const tag = unique("{lease-seq}");
    const name = `${tag}:lock`;
    const grant = unwrap(
      await shard.acquireLease({ name, holder: "a", ttlMs: 10_000 }, autoKey()),
    );
    const put = unwrap(
      await shard.putValue(`${tag}:k`, "v", { kind: "any" }, autoKey(), {
        fence: { name, fencingToken: grant.token },
      }),
    );
    expect(put.version).toBeGreaterThan(grant.token);
    const released = unwrap(
      await shard.releaseLease({ name, fencingToken: grant.token }, autoKey()),
    );
    expect(released.replayed).toBe(false);
    const again = unwrap(
      await shard.acquireLease({ name, holder: "b", ttlMs: 10_000 }, autoKey()),
    );
    expect(again.token).toBeGreaterThan(put.version);
    // The released token's fenced write and delete apply nothing.
    const late = await shard.putValue(
      `${tag}:k`,
      "late",
      { kind: "any" },
      autoKey(),
      { fence: { name, fencingToken: grant.token } },
    );
    expect(codeOf(late)).toBe("lease_lost");
    const lateDelete = await shard.deleteValue(
      `${tag}:k`,
      { kind: "any" },
      autoKey(),
      { fence: { name, fencingToken: grant.token } },
    );
    expect(codeOf(lateDelete)).toBe("lease_lost");
  });

  it("checks the fence in a dry run's rehearsal as in the write", async () => {
    const shard = await freshShard();
    const tag = unique("{lease-dry}");
    const name = `${tag}:lock`;
    const key = `${tag}:k`;
    const first = unwrap(
      await shard.acquireLease({ name, holder: "a", ttlMs: 10_000 }, autoKey()),
    );
    unwrap(
      await shard.releaseLease({ name, fencingToken: first.token }, autoKey()),
    );
    const held = unwrap(
      await shard.acquireLease({ name, holder: "b", ttlMs: 10_000 }, autoKey()),
    );
    const stale = { name, fencingToken: first.token };
    const live = { name, fencingToken: held.token };
    const commit = (fencingToken: number) =>
      shard.dryRunCommit(
        {
          reads: [],
          writes: [{ key, value: "c" }],
          idempotencyKey: autoKey(),
          fingerprint: "dry-fenced",
        },
        { name, fencingToken },
      );
    // A stale token is refused by every rehearsal, as by the write.
    expect(
      codeOf(
        await shard.dryRunPut(key, "v", { kind: "any" }, autoKey(), {
          fence: stale,
        }),
      ),
    ).toBe("lease_lost");
    expect(
      codeOf(
        await shard.dryRunDelete(key, { kind: "any" }, autoKey(), {
          fence: stale,
        }),
      ),
    ).toBe("lease_lost");
    expect(codeOf(await commit(first.token))).toBe("lease_lost");
    // The holder's token passes, and the rehearsal writes nothing.
    expect(
      unwrap(
        await shard.dryRunPut(key, "v", { kind: "any" }, autoKey(), {
          fence: live,
        }),
      ).outcome,
    ).toBe("created");
    expect(codeOf(await commit(held.token))).toBe("ok");
    expect(unwrap(await shard.getValue(key, null)).version).toBeNull();
  });
});

describe("queues, time injected", () => {
  it("hands items out in the order they were enqueued", async () => {
    const shard = await freshShard();
    const queue = unique("{queue}:jobs");
    const item = { queue, delayMs: 0, maxAttempts: 5 };
    const ids: number[] = [];
    for (const value of ["1", "2", "3"]) {
      const enqueued = await valueIn(shard, (sql) =>
        enqueueItem(sql, { ...item, value }, op(), T),
      );
      ids.push(enqueued.id);
    }
    const claimed = await valueIn(shard, (sql) =>
      claimItems(sql, { queue, visibilityMs: 1_000, max: 2 }, op(), T),
    );
    expect(claimed.map((one) => one.id)).toEqual(ids.slice(0, 2));
    expect(claimed.map((one) => one.value)).toEqual(["1", "2"]);
    const rest = await valueIn(shard, (sql) =>
      claimItems(sql, { queue, visibilityMs: 1_000, max: 5 }, op(), T),
    );
    expect(rest.map((one) => one.id)).toEqual(ids.slice(2));
  });

  it("hands a lapsed claim out again, and refuses the first claimer's ack", async () => {
    const shard = await freshShard();
    const queue = unique("{queue}:jobs");
    await valueIn(shard, (sql) =>
      enqueueItem(
        sql,
        { queue, value: '"x"', delayMs: 0, maxAttempts: 5 },
        op(),
        T,
      ),
    );
    const claim = (now: number) =>
      valueIn(shard, (sql) =>
        claimItems(sql, { queue, visibilityMs: 1_000, max: 1 }, op(), now),
      );
    const [first] = await claim(T);
    const held = present(first, "first claim");
    expect(held.attempts).toBe(1);
    expect(await claim(T + 999)).toEqual([]);
    const [second] = await claim(T + 1_000);
    const again = present(second, "second claim");
    expect(again).toMatchObject({ id: held.id, attempts: 2 });
    expect(again.claimToken).toBeGreaterThan(held.claimToken);

    const ack = (claimToken: number, now: number) =>
      codeIn(shard, (sql) =>
        ackItem(sql, { queue, id: held.id, claimToken }, op(), now),
      );
    expect(await ack(held.claimToken, T + 1_001)).toBe("claim_lost");
    expect(
      await codeIn(shard, (sql) =>
        extendClaim(
          sql,
          {
            queue,
            id: held.id,
            claimToken: held.claimToken,
            visibilityMs: 1_000,
          },
          op(),
          T + 1_001,
        ),
      ),
    ).toBe("claim_lost");
    expect(await ack(again.claimToken, T + 1_001)).toBe("ok");
    // Acked once: never again, by either claimer.
    expect(await ack(again.claimToken, T + 1_002)).toBe("claim_lost");
    expect(
      await valueIn(shard, (sql) => queueStats(sql, queue, T + 1_002)),
    ).toMatchObject({ total: 0 });
  });

  it("lets only the client that claimed an item ack, release or extend it", async () => {
    const shard = await freshShard();
    const queue = unique("{queue}:owned");
    await valueIn(shard, (sql) =>
      enqueueItem(
        sql,
        { queue, value: '"x"', delayMs: 0, maxAttempts: 5 },
        op(),
        T,
      ),
    );
    const [claimed] = await valueIn(shard, (sql) =>
      claimItems(
        sql,
        { queue, visibilityMs: 10_000, max: 1 },
        op(),
        T,
        "worker-a",
      ),
    );
    const held = present(claimed, "claim");
    const item = { queue, id: held.id, claimToken: held.claimToken };
    // Another client holding the (guessable) token is refused each way.
    expect(
      await codeIn(shard, (sql) => ackItem(sql, item, op(), T + 1, "worker-b")),
    ).toBe("forbidden");
    expect(
      await codeIn(shard, (sql) =>
        releaseItem(sql, { ...item, delayMs: 0 }, op(), T + 1, "worker-b"),
      ),
    ).toBe("forbidden");
    expect(
      await codeIn(shard, (sql) =>
        extendClaim(
          sql,
          { ...item, visibilityMs: 1_000 },
          op(),
          T + 1,
          "worker-b",
        ),
      ),
    ).toBe("forbidden");
    expect(
      await codeIn(shard, (sql) => ackItem(sql, item, op(), T + 1, "worker-a")),
    ).toBe("ok");
  });

  it("lets only the client that acquired a lease renew or release it", async () => {
    const shard = await freshShard();
    const name = unique("{lease}:owned");
    const grant = await valueIn(shard, (sql) =>
      acquireLease(
        sql,
        { name, holder: "h", ttlMs: 10_000 },
        op(),
        T,
        "agent-a",
      ),
    );
    const lease = { name, fencingToken: grant.token };
    const renewal = { ...lease, ttlMs: 60_000 };
    // Another client that read the token cannot keep the lease held.
    expect(
      await codeIn(shard, (sql) =>
        renewLease(sql, renewal, op(), T + 1, "agent-b"),
      ),
    ).toBe("forbidden");
    expect(
      await valueIn(shard, (sql) => getLease(sql, name, T + 1)),
    ).toMatchObject({ expiresAt: T + 10_000 });
    expect(
      await codeIn(shard, (sql) =>
        renewLease(sql, renewal, op(), T + 1, "agent-a"),
      ),
    ).toBe("ok");
    expect(
      await codeIn(shard, (sql) =>
        releaseLease(sql, lease, op(), T + 1, "agent-b"),
      ),
    ).toBe("forbidden");
    expect(
      await codeIn(shard, (sql) =>
        releaseLease(sql, lease, op(), T + 1, "agent-a"),
      ),
    ).toBe("ok");
  });

  it("dead-letters an item claimed maxAttempts times, and requeues it", async () => {
    const shard = await freshShard();
    const queue = unique("{queue}:jobs");
    const { id } = await valueIn(shard, (sql) =>
      enqueueItem(
        sql,
        { queue, value: "1", delayMs: 0, maxAttempts: 2 },
        op(),
        T,
      ),
    );
    const claim = (now: number) =>
      valueIn(shard, (sql) =>
        claimItems(sql, { queue, visibilityMs: 1_000, max: 1 }, op(), now),
      );
    expect(await claim(T)).toHaveLength(1);
    expect(await claim(T + 1_000)).toHaveLength(1);
    // Its second claim lapsed: it is dead, counted and listed as such.
    expect(
      await valueIn(shard, (sql) => queueStats(sql, queue, T + 2_000)),
    ).toMatchObject({ ready: 0, claimed: 0, dead: 1, total: 1 });
    expect(await claim(T + 2_000)).toEqual([]);
    const dead = await valueIn(shard, (sql) =>
      listDead(sql, { queue, after: 0, limit: 10 }, T + 2_000),
    );
    expect(dead.items.map((item) => item.id)).toEqual([id]);

    await valueIn(shard, (sql) => requeueDead(sql, { queue, id }, T + 2_000));
    const [revived] = await claim(T + 2_000);
    expect(present(revived, "requeued item")).toMatchObject({
      id,
      attempts: 1,
    });
  });

  it("holds a delayed or released item back until its time", async () => {
    const shard = await freshShard();
    const queue = unique("{queue}:jobs");
    await valueIn(shard, (sql) =>
      enqueueItem(
        sql,
        { queue, value: "1", delayMs: 5_000, maxAttempts: 5 },
        op(),
        T,
      ),
    );
    const claim = (now: number) =>
      valueIn(shard, (sql) =>
        claimItems(sql, { queue, visibilityMs: 60_000, max: 1 }, op(), now),
      );
    expect(await claim(T + 4_999)).toEqual([]);
    const item = present((await claim(T + 5_000))[0], "claimed");
    const released = await valueIn(shard, (sql) =>
      releaseItem(
        sql,
        { queue, id: item.id, claimToken: item.claimToken, delayMs: 2_000 },
        op(),
        T + 5_500,
      ),
    );
    expect(released).toMatchObject({ dead: false, visibleAt: T + 7_500 });
    expect(await claim(T + 7_499)).toEqual([]);
    expect(await claim(T + 7_500)).toHaveLength(1);
  });

  it("enqueues and claims once per idempotency key", async () => {
    const shard = await freshShard();
    const queue = unique("{queue}:jobs");
    const keyed = op();
    const item = { queue, value: "1", delayMs: 0, maxAttempts: 5 };
    const first = await valueIn(shard, (sql) =>
      enqueueItem(sql, item, keyed, T),
    );
    const again = await valueIn(shard, (sql) =>
      enqueueItem(sql, item, keyed, T),
    );
    expect(again).toEqual({ id: first.id, replayed: true });
    const claimKey = op();
    const claimed = await valueIn(shard, (sql) =>
      claimItems(sql, { queue, visibilityMs: 1_000, max: 5 }, claimKey, T),
    );
    const replayed = await valueIn(shard, (sql) =>
      claimItems(sql, { queue, visibilityMs: 1_000, max: 5 }, claimKey, T + 1),
    );
    expect(replayed).toEqual(claimed);
    expect(
      await valueIn(shard, (sql) => queueStats(sql, queue, T + 1)),
    ).toMatchObject({ claimed: 1, total: 1 });
  });
});

describe("queues on a shard", () => {
  it("gives concurrent claimers disjoint items", async () => {
    const shard = await freshShard();
    const queue = unique("{queue}:jobs");
    const enqueued = await Promise.all(
      Array.from({ length: 10 }, async (_, index) =>
        unwrap(
          await shard.enqueueItem(
            { queue, value: String(index), delayMs: 0, maxAttempts: 5 },
            autoKey(),
          ),
        ),
      ),
    );
    const claims = await Promise.all(
      Array.from({ length: 4 }, async () =>
        unwrap(
          await shard.claimItems(
            { queue, visibilityMs: 60_000, max: 3 },
            autoKey(),
          ),
        ),
      ),
    );
    const ids = claims.flat().map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort((a, b) => a - b)).toEqual(
      enqueued.map((item) => item.id).sort((a, b) => a - b),
    );
  });
});

describe("leases and queues across a slot move", () => {
  it("move with the slot, and the next token is above every one before", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const tag = unique("{moving}");
    const name = `${tag}:lock`;
    const queue = `${tag}:jobs`;
    const slot = slotOf(name);
    const grant = unwrap(
      await source.acquireLease(
        { name, holder: "a", ttlMs: 60_000 },
        autoKey(),
      ),
    );
    for (const value of ["1", "2"]) {
      unwrap(
        await source.enqueueItem(
          { queue, value, delayMs: 0, maxAttempts: 5 },
          autoKey(),
        ),
      );
    }
    const [claimed] = unwrap(
      await source.claimItems(
        { queue, visibilityMs: 60_000, max: 1 },
        autoKey(),
      ),
    );
    const item = present(claimed, "claimed item");
    const stats = unwrap(await source.queueStats(queue));

    await moveSlot(source, target, slot, 2);

    expect(unwrap(await target.getLease(name))).toMatchObject({
      held: true,
      holder: "a",
      token: grant.token,
    });
    expect(unwrap(await target.queueStats(queue))).toEqual(stats);
    expect(codeOf(await source.queueStats(queue))).toBe("stale_map");
    expect(
      codeOf(
        await source.acquireLease(
          { name, holder: "b", ttlMs: 1_000 },
          autoKey(),
        ),
      ),
    ).toBe("stale_map");

    // The claim and the lease work on the new owner.
    unwrap(
      await target.ackItem(
        { queue, id: item.id, claimToken: item.claimToken },
        autoKey(),
      ),
    );
    unwrap(
      await target.releaseLease({ name, fencingToken: grant.token }, autoKey()),
    );
    const next = unwrap(
      await target.acquireLease({ name, holder: "b", ttlMs: 1_000 }, autoKey()),
    );
    expect(next.token).toBeGreaterThan(item.claimToken);
  });
});

describe("leases and queues in a backup", () => {
  it("are restored exactly", async () => {
    const shard = await freshShard();
    const tag = unique("{backed-up}");
    const name = `${tag}:lock`;
    const queue = `${tag}:jobs`;
    const grant = unwrap(
      await shard.acquireLease(
        { name, holder: "a", ttlMs: 600_000 },
        autoKey(),
      ),
    );
    unwrap(
      await shard.enqueueItem(
        { queue, value: "1", delayMs: 0, maxAttempts: 5 },
        autoKey(),
      ),
    );
    await shard.flushLog();
    const copy = unassignedShard();
    unwrap(await copy.restoreFrom((await shard.backupStatus()).shard, {}));
    expect(await copy.digest()).toEqual(await shard.digest());
    const tables = (await copy.digest()).tables;
    expect(tables["leases"]?.rows).toBeGreaterThan(0);
    expect(tables["queue_items"]?.rows).toBeGreaterThan(0);
    expect(
      await runInDurableObject(copy, (_instance: Shard, state) =>
        state.storage.sql
          .exec<{ token: number }>(
            "SELECT token FROM leases WHERE name = ?",
            name,
          )
          .one(),
      ),
    ).toEqual({ token: grant.token });
  });
});

const SOURCE = "shard-1";
const COPY = "shard-1-restored";

/** A name with `suffix` that the initial map places on SOURCE. */
function onSource(suffix: string): string {
  for (;;) {
    const tag = unique("{promoted");
    if (initialOwner(`${tag}}`) === SOURCE) {
      return `${tag}}:${suffix}`;
    }
  }
}

describe("leases and queues through a promotion", () => {
  beforeEach(async () => {
    await resetCluster();
    await directory().getMap();
  });

  it("ends the leases, keeps the queues, and never reissues a token", async () => {
    const name = onSource("lock");
    const tag = name.slice(0, name.indexOf("}") + 1);
    const queue = `${tag}:jobs`;
    const key = `${tag}:data`;
    const lease = `/leases/${encodeURIComponent(name)}`;
    const acquire = async (): Promise<number> => {
      const response = await callJson("POST", `${lease}/acquire`, {
        holder: "agent",
        ttlMs: 600_000,
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return (await response.json<{ token: number }>()).token;
    };
    const first = await acquire();
    const enqueued = await callJson(
      "POST",
      `/queues/${encodeURIComponent(queue)}/items`,
      { value: { job: 1 } },
    );
    expect(enqueued.status).toBe(201);
    await enqueued.body?.cancel();
    const source = shardStub(SOURCE);
    const { currentLsn } = await source.flushLog();

    // After the restore point the source hands out a later token.
    const release = await callJson("POST", `${lease}/release`, {
      token: first,
    });
    expect(release.status).toBe(200);
    await release.body?.cancel();
    const second = await acquire();
    expect(second).toBeGreaterThan(first);
    await source.flushLog();

    unwrap(await shardStub(COPY).restoreFrom(SOURCE, { lsn: currentLsn }));
    const promoted = await call(`/admin/shards/${COPY}/promote`, {
      method: "POST",
    });
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    expect((await status()).map.slots[slotOf(name)]).toBe(COPY);

    // The copy had `first` held; the promotion ended it.
    const state = await call(lease);
    expect(await state.json()).toMatchObject({ held: false, token: null });
    for (const token of [first, second]) {
      const fenced = await call(`/kv/${encodeURIComponent(key)}`, {
        method: "PUT",
        headers: { "x-stratadb-fence": `${encodeURIComponent(name)}=${token}` },
        body: "late",
      });
      expect(fenced.status).toBe(409);
      expect((await fenced.json<ErrorBody>()).error).toBe("lease_lost");
    }
    const third = await acquire();
    expect(third).toBeGreaterThan(second);

    // The queue is as of the restore point.
    const stats = await call(`/queues/${encodeURIComponent(queue)}`);
    expect(await stats.json()).toMatchObject({ ready: 1, total: 1 });
  }, 30_000);
});

describe("lease and queue routes", () => {
  it("rehearses a fenced write with the fence checked, and has no dry run of its own", async () => {
    const tag = unique("{route-dry}");
    const lease = encodeURIComponent(`${tag}:lock`);
    const key = encodeURIComponent(`${tag}:data`);
    const acquire = await callJson("POST", `/leases/${lease}/acquire`, {
      holder: "a",
      ttlMs: 10_000,
    });
    const { token } = await acquire.json<{ token: number }>();
    const dryPut = (fencingToken: number) =>
      call(`/kv/${key}`, {
        method: "PUT",
        headers: {
          "x-stratadb-dry-run": "true",
          "x-stratadb-fence": `${lease}=${fencingToken}`,
        },
        body: "x",
      });
    const stale = await dryPut(token + 1);
    expect(stale.status).toBe(409);
    expect((await stale.json<ErrorBody>()).error).toBe("lease_lost");
    const live = await dryPut(token);
    expect(live.status).toBe(200);
    expect(await live.json()).toMatchObject({ dryRun: true });
    const read = await call(`/kv/${key}`);
    expect(read.status).toBe(404);
    await read.body?.cancel();
    for (const path of [
      `/leases/${lease}/acquire`,
      `/queues/${encodeURIComponent(`${tag}:jobs`)}/items`,
    ]) {
      const refused = await callJson(
        "POST",
        path,
        { holder: "b", ttlMs: 10_000, value: 1 },
        { "x-stratadb-dry-run": "true" },
      );
      expect(refused.status, path).toBe(400);
      await refused.body?.cancel();
    }
  });

  it("refuses a malformed fence header before any write", async () => {
    const key = unique("{route-fence}:data");
    const response = await call(`/kv/${encodeURIComponent(key)}`, {
      method: "PUT",
      headers: { "x-stratadb-fence": "no-token" },
      body: "x",
    });
    expect(response.status).toBe(400);
    expect((await response.json<ErrorBody>()).error).toBe("invalid_request");
  });

  it("refuses a fenced commit across slots", async () => {
    const lease = unique("{route-a}:lock");
    const acquired = await callJson(
      "POST",
      `/leases/${encodeURIComponent(lease)}/acquire`,
      { holder: "a", ttlMs: 10_000 },
    );
    const { token } = await acquired.json<{ token: number }>();
    const response = await callJson(
      "POST",
      "/transactions/commit",
      {
        writes: [
          { key: unique("{route-a}:x"), value: "1" },
          { key: unique("{route-b}:y"), value: "2" },
        ],
      },
      {
        "idempotency-key": unique("commit"),
        "x-stratadb-fence": `${encodeURIComponent(lease)}=${token}`,
      },
    );
    expect(response.status, await response.clone().text()).toBe(422);
    expect((await response.json<ErrorBody>()).error).toBe("keys_not_colocated");
  });

  it("answers an unknown item or a malformed id", async () => {
    const queue = encodeURIComponent(unique("{route-q}:jobs"));
    const unknown = await callJson("POST", `/queues/${queue}/items/99/ack`, {
      claimToken: 1,
    });
    expect(unknown.status).toBe(409);
    expect((await unknown.json<ErrorBody>()).error).toBe("claim_lost");
    const malformed = await callJson("POST", `/queues/${queue}/items/x/ack`, {
      claimToken: 1,
    });
    expect(malformed.status).toBe(400);
    await malformed.body?.cancel();
  });
});

async function scopedToken(scope: unknown): Promise<string> {
  const name = unique("coord").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", { name, scope });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json<{ token: string }>()).token;
}

function callWith(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return callAnonymous(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body === undefined || method === "GET"
      ? {}
      : { body: JSON.stringify(body) }),
  });
}

describe("lease and queue scope", () => {
  it("keeps a client to its key prefixes, and a read-only one to reads", async () => {
    const tag = unique("scoped");
    const mine = encodeURIComponent(`{${tag}}:lock`);
    const queue = encodeURIComponent(`{${tag}}:jobs`);
    const theirs = encodeURIComponent(`{other-${tag}}:lock`);
    const token = await scopedToken({ keys: [`{${tag}}:`], ledger: "none" });
    const inScope = await callWith(token, "POST", `/leases/${mine}/acquire`, {
      holder: "a",
      ttlMs: 10_000,
    });
    expect(inScope.status).toBe(200);
    const { token: fencingToken } = await inScope.json<{ token: number }>();
    for (const path of [
      `/leases/${theirs}`,
      `/queues/${theirs}`,
      `/leases/${theirs}/acquire`,
      `/queues/${theirs}/items`,
    ]) {
      const response = await callWith(
        token,
        path.endsWith("acquire") || path.endsWith("items") ? "POST" : "GET",
        path,
        { holder: "a", ttlMs: 10_000, value: 1 },
      );
      expect(response.status, path).toBe(403);
      await response.body?.cancel();
    }
    // A fence naming a lease outside the scope is refused too.
    const fenced = await callAnonymous(
      `/kv/${encodeURIComponent(`{other-${tag}}:data`)}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "x-stratadb-fence": `${theirs}=${fencingToken}`,
        },
        body: "x",
      },
    );
    expect(fenced.status).toBe(403);
    await fenced.body?.cancel();

    const reader = await scopedToken({
      keys: [`{${tag}}:`],
      ledger: "none",
      readOnly: true,
    });
    for (const [method, path] of [
      ["POST", `/leases/${mine}/acquire`],
      ["POST", `/leases/${mine}/release`],
      ["POST", `/queues/${queue}/items`],
      ["POST", `/queues/${queue}/claim`],
      ["POST", `/queues/${queue}/items/1/ack`],
      ["POST", `/queues/${queue}/dead/1/requeue`],
      ["DELETE", `/queues/${queue}/dead/1`],
    ] as const) {
      const response = await callWith(reader, method, path, {
        holder: "a",
        ttlMs: 10_000,
        token: fencingToken,
        value: 1,
        claimToken: 1,
      });
      expect(response.status, path).toBe(403);
      await response.body?.cancel();
    }
    const lease = await callWith(reader, "GET", `/leases/${mine}`);
    expect(await lease.json()).toMatchObject({
      held: true,
      token: fencingToken,
    });
    const stats = await callWith(reader, "GET", `/queues/${queue}`);
    expect(stats.status).toBe(200);
    await stats.body?.cancel();
  });
});
