import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  coordinatorFor,
  type Coordinator,
} from "../../src/coordinator/coordinator";
import type { ClusterRestoreReport } from "../../src/operator/cluster-restore";
import type { KvTxnRequest } from "../../src/coordinator/kv-commits";
import {
  CLIENT_KEY_RETENTION_MS,
  collectGarbage,
  readKeys,
} from "../../src/kv/kv";
import { commitKvPart, isContention, prepareKvPart } from "../../src/kv/txn";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import { directory, resetCluster, shardStub } from "../support/cluster";
import {
  call,
  callJson,
  freshShard,
  initialOwner,
  unique,
  type ErrorBody,
} from "../support/helpers";
import { alarmRunByHand, runtimeNow, instantBetween } from "../support/clock";

beforeEach(async () => {
  await resetCluster();
  await directory().getMap();
});

/** `count` keys with distinct tags, on `count` distinct initial shards. */
function keysOnDistinctShards(count: number, prefix: string): string[] {
  const keys: string[] = [];
  const shards = new Set<string>();
  for (let index = 0; keys.length < count; index++) {
    const key = `{${prefix}-${index}}:k`;
    const owner = initialOwner(key);
    if (!shards.has(owner)) {
      shards.add(owner);
      keys.push(key);
    }
  }
  return keys;
}

function commit(body: unknown, id = unique("mtx")): Promise<Response> {
  return callJson("POST", "/transactions/commit", body, {
    "idempotency-key": id,
  });
}

async function read(key: string): Promise<{ value: string; version: number }> {
  const response = await call(`/kv/${key}`);
  expect(response.status, key).toBe(200);
  return {
    value: await response.text(),
    version: Number(response.headers.get("etag")?.replaceAll('"', "")),
  };
}

async function put(key: string, value: string): Promise<number> {
  const response = await call(`/kv/${key}`, { method: "PUT", body: value });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
  return Number(response.headers.get("etag")?.replaceAll('"', ""));
}

/** A request the coordinator can be driven with step by step. */
function request(txnId: string, keys: readonly string[]): KvTxnRequest {
  return {
    txnId,
    fingerprint: `fp-${txnId}`,
    parts: keys
      .map((key) => ({
        slot: slotOf(key),
        reads: [],
        writes: [{ key, value: `${txnId}:${key}` }],
      }))
      .sort((a, b) => a.slot - b.slot),
  };
}

function coordinator(txnId: string): DurableObjectStub<Coordinator> {
  return coordinatorFor(env, txnId);
}

describe("multi-slot key-value transactions", () => {
  it("commits keys on different shards atomically, and replays", async () => {
    const [a, b, c] = keysOnDistinctShards(3, "atom") as [
      string,
      string,
      string,
    ];
    const versionB = await put(b, "b0");
    const id = unique("atom");
    const body = {
      reads: [{ key: b, version: versionB }],
      writes: [
        { key: a, value: "a1" },
        { key: b, value: "b1" },
        { key: c, delete: true },
      ],
    };
    const first = await commit(body, id);
    expect(first.status, await first.clone().text()).toBe(200);
    const result = await first.json<{
      snapshots: Record<string, number>;
      versions: Record<string, number>;
    }>();
    expect(Object.keys(result.snapshots)).toHaveLength(3);
    expect((await read(a)).value).toBe("a1");
    const afterB = await read(b);
    expect(afterB.value).toBe("b1");
    expect(afterB.version).toBe(result.versions[b]);
    const gone = await call(`/kv/${c}`);
    expect(gone.status).toBe(404);
    await gone.body?.cancel();

    const again = await commit(body, id);
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(await again.json()).toEqual(result);

    // The same key for a different transaction is refused.
    const reused = await commit(
      {
        writes: [
          { key: a, value: "x" },
          { key: c, value: "y" },
        ],
      },
      id,
    );
    expect(reused.status).toBe(409);
    expect((await reused.json<ErrorBody>()).error).toBe("idempotency_conflict");
  });

  it("writes nothing when one part's read is outdated", async () => {
    const [a, b] = keysOnDistinctShards(2, "stale") as [string, string];
    const old = await put(a, "a0");
    await put(a, "a-newer");
    await put(b, "b0");
    const response = await commit({
      reads: [{ key: a, version: old }],
      writes: [
        { key: a, value: "a1" },
        { key: b, value: "b1" },
      ],
    });
    expect(response.status).toBe(409);
    expect((await response.json<ErrorBody>()).error).toBe(
      "transaction_conflict",
    );
    expect((await read(a)).value).toBe("a-newer");
    expect((await read(b)).value).toBe("b0");
    // Nothing stays locked: both keys take writes at once.
    await put(a, "free");
    await put(b, "free");
  });

  it("locks the keys of a prepared transaction until it is decided", async () => {
    const [a, b] = keysOnDistinctShards(2, "lock") as [string, string];
    const txnId = unique("lock");
    const stub = coordinator(txnId);
    await stub.beginKv(request(txnId, [a, b]), "r");
    // One phase: both parts prepared, decision "commit", not yet delivered.
    expect(await stub.advanceKv(txnId)).toBe("committing");

    // A single-slot write to a locked key is refused (the Worker waits and
    // retries this; called directly, the refusal shows).
    const blocked = await shardStub(initialOwner(a)).commitKeys(
      {
        reads: [],
        writes: [{ key: a, value: "intruder" }],
        idempotencyKey: unique("w"),
        fingerprint: "f",
      },
      "r",
    );
    expect(blocked.ok ? "ok" : blocked.error.code).toBe("key_locked");

    // An overlapping multi-slot transaction is refused outright.
    const [other] = keysOnDistinctShards(1, "lock-other");
    const overlapping = await commit({
      writes: [
        { key: b, value: "overlap" },
        { key: other, value: "x" },
      ],
    });
    expect(overlapping.status).toBe(409);
    const refusal = await overlapping.json<ErrorBody>();
    expect(refusal.error).toBe("transaction_conflict");
    // Marked as a lock's refusal, not a changed version: a change set or
    // a saga step tries it again instead of ending on it.
    expect(isContention({ code: refusal.error, reason: refusal.reason })).toBe(
      true,
    );
    expect(
      isContention({ code: "transaction_conflict", reason: "key k changed" }),
    ).toBe(false);

    // The slot cannot freeze for a move meanwhile.
    const freeze = await shardStub(initialOwner(a)).beginSlotExport(
      slotOf(a),
      "move-x",
    );
    expect(freeze.ok ? "ok" : freeze.error.code).toBe("slot_state_conflict");

    expect(await stub.advanceKv(txnId)).toBe("committed");
    expect((await read(a)).value).toBe(`${txnId}:${a}`);
    expect((await read(b)).value).toBe(`${txnId}:${b}`);
    await put(a, "after");
    expect((await read(a)).value).toBe("after");
  });

  it("refuses a single-slot write that reuses a prepared transaction's idempotency key", async () => {
    const [a, b] = keysOnDistinctShards(2, "reuse") as [string, string];
    // Another key in a's slot (same hash tag), not locked by the transaction.
    const neighbour = a.replace(":k", ":n");
    expect(slotOf(neighbour)).toBe(slotOf(a));
    const txnId = unique("reuse");
    const stub = coordinator(txnId);
    await stub.beginKv(request(txnId, [a, b]), "r");
    expect(await stub.advanceKv(txnId)).toBe("committing");

    const reused = await shardStub(initialOwner(a)).commitKeys(
      {
        reads: [],
        writes: [{ key: neighbour, value: "intruder" }],
        idempotencyKey: txnId,
        fingerprint: "other",
      },
      "r",
    );
    expect(reused.ok ? "ok" : reused.error.code).toBe("idempotency_conflict");

    // The transaction still applies its writes in that slot.
    expect(await stub.advanceKv(txnId)).toBe("committed");
    expect((await read(a)).value).toBe(`${txnId}:${a}`);
    expect((await read(b)).value).toBe(`${txnId}:${b}`);
  });

  it("is finished by the coordinator's alarm when the caller goes away", async () => {
    const [a, b] = keysOnDistinctShards(2, "alarm") as [string, string];
    const txnId = unique("alarm");
    const stub = coordinator(txnId);
    await stub.beginKv(request(txnId, [a, b]), "r");
    await runInDurableObject(stub, async (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE kv_txns SET due_at = 1 WHERE txn_id = ?",
        txnId,
      );
      await state.storage.setAlarm(alarmRunByHand());
    });
    await runDurableObjectAlarm(stub);
    expect((await stub.kvStatus(txnId))?.state).toBe("committed");
    expect((await read(a)).value).toBe(`${txnId}:${a}`);
    expect((await read(b)).value).toBe(`${txnId}:${b}`);
  });

  it("lets a shard settle a part it was never told about", async () => {
    const [a, b] = keysOnDistinctShards(2, "doubt") as [string, string];
    const txnId = unique("doubt");
    const stub = coordinator(txnId);
    await stub.beginKv(request(txnId, [a, b]), "r");
    expect(await stub.advanceKv(txnId)).toBe("committing");
    // The coordinator stops here. a's shard asks about its part.
    const owner = shardStub(initialOwner(a));
    await runInDurableObject(owner, (_instance: Shard, state) => {
      state.storage.sql.exec("UPDATE kv_parts SET check_at = 0");
    });
    await runDurableObjectAlarm(owner);
    expect((await read(a)).value).toBe(`${txnId}:${a}`);
    // b's part is still locked until the coordinator delivers the commit.
    expect(await stub.advanceKv(txnId)).toBe("committed");
    expect((await read(b)).value).toBe(`${txnId}:${b}`);
  });

  it("is settled by a cluster restore that cuts through it", async () => {
    const [a, b] = keysOnDistinctShards(2, "cut") as [string, string];
    await put(a, "a0");
    await put(b, "b0");
    const txnId = unique("cut");
    const stub = coordinator(txnId);
    await stub.beginKv(request(txnId, [a, b]), "r");
    expect(await stub.advanceKv(txnId)).toBe("committing");
    // Committed on a's shard only, when the restore point falls.
    const parts = request(txnId, [a, b]).parts;
    const partA = parts.find((part) => part.slot === slotOf(a));
    const attempt = (await stub.kvStatus(txnId))?.attempt ?? 0;
    const committedA = await shardStub(initialOwner(a)).commitKvPart(
      { txnId, attempt, slot: partA?.slot ?? -1 },
      "r",
    );
    expect(committedA.ok).toBe(true);
    for (const name of ["shard-0", "shard-1", "shard-2", "shard-3"]) {
      await shardStub(name).flushLog();
    }
    const time = await instantBetween();

    const response = await callJson("POST", "/admin/cluster-restore", {
      suffix: "kv",
      time,
    });
    const report = await response.json<ClusterRestoreReport>();
    expect(response.status, JSON.stringify(report)).toBe(200);
    expect(report.kvParts).toEqual({ committed: 1, aborted: 0 });
    expect(report.consistent).toBe(true);
    // The live cluster still has b's part prepared: promotion would strand
    // it, so it waits (503, resumable) until the transaction is decided.
    const early = await callJson("POST", "/admin/cluster-restore/promote", {
      suffix: "kv",
    });
    expect(early.status, await early.clone().text()).toBe(503);
    await early.body?.cancel();
    expect(await stub.advanceKv(txnId)).toBe("committed");
    const promoted = await callJson("POST", "/admin/cluster-restore/promote", {
      suffix: "kv",
    });
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    expect((await read(a)).value).toBe(`${txnId}:${a}`);
    expect((await read(b)).value).toBe(`${txnId}:${b}`);
  });
});

describe("a decision routed to a shard that does not own the slot", () => {
  it("answers stale_map, so the coordinator reroutes instead of calling the part gone", async () => {
    const key = unique("{not-owner}k");
    const owner = initialOwner(key);
    const other = ["shard-1", "shard-2", "shard-3"].find((s) => s !== owner);
    const ref = { txnId: unique("not-owner"), attempt: 1, slot: slotOf(key) };
    const committed = await shardStub(other ?? "").commitKvPart(ref, "r");
    expect(committed.ok).toBe(false);
    if (!committed.ok) expect(committed.error.code).toBe("stale_map");
    const aborted = await shardStub(other ?? "").abortKvPart(ref, "r");
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.error.code).toBe("stale_map");
  });
});

describe("commit records that expire part by part", () => {
  it("finishes a committing transaction whose committed part's record expired meanwhile", async () => {
    const [a = "", b = ""] = keysOnDistinctShards(2, "expired-part");
    const txnId = unique("expired-part");
    const request: KvTxnRequest = {
      txnId,
      fingerprint: `fp-${txnId}`,
      parts: [a, b]
        .map((key) => ({
          slot: slotOf(key),
          reads: [],
          writes: [{ key, value: `v-${key}` }],
        }))
        .sort((x, y) => x.slot - y.slot),
    };
    const coordinator = coordinatorFor(env, txnId);
    await coordinator.beginKv(request, "r");
    expect(await coordinator.advanceKv(txnId)).toBe("committing");
    const attempt = (await coordinator.kvStatus(txnId))?.attempt ?? 0;
    // Part a commits (its shard asked, say); b's shard stays away for longer
    // than a commit record is kept.
    const shardA = shardStub(initialOwner(a));
    const committed = await shardA.commitKvPart(
      { txnId, attempt, slot: slotOf(a) },
      "r",
    );
    expect(committed.ok).toBe(true);
    await runInDurableObject(shardA, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE kv_commits SET expires_at = 1 WHERE idempotency_key = ?",
        txnId,
      );
    });
    // The next write in a's slot collects the expired record.
    await put(a.replace(":k", ":n"), "x");
    // b is back: the coordinator finishes instead of failing for ever.
    expect(await coordinator.advanceKv(txnId)).toBe("committed");
    expect((await read(a)).value).toBe(`v-${a}`);
    expect((await read(b)).value).toBe(`v-${b}`);
    // Its answer says so: a's sequence is unknown, and why (review: it
    // was an answer like any other, so a change set ended applied with
    // a null version and no failure).
    const answer = await coordinator.runKv(request, "r2");
    expect(answer.ok).toBe(true);
    if (answer.ok) {
      expect(answer.value.sequences[slotOf(a)]).toBeUndefined();
      expect(answer.value.sequences[slotOf(b)]).toBeTypeOf("number");
      expect(answer.value.incomplete?.code).toBe("transaction_not_prepared");
    }
  });

  it("re-runs a forgotten transaction whole, not in the slots whose records were collected", async () => {
    const shard = await freshShard();
    const a = unique("{stale-a}k");
    const b = unique("{stale-b}k");
    expect(slotOf(a)).not.toBe(slotOf(b));
    await runInDurableObject(shard, (_instance: Shard, state) => {
      const sql = state.storage.sql;
      const t0 = 1_000_000_000_000;
      const part = (
        txnId: string,
        slot: number,
        key: string,
        value: string,
        attempt: number,
      ) => ({
        txnId,
        attempt,
        slot,
        reads: [],
        writes: [{ key, value }],
        fingerprint: `fp-${txnId}`,
        peers: [slotOf(a), slotOf(b)],
      });
      const run = <T>(apply: () => T): T =>
        state.storage.transactionSync(apply);
      const both = (
        txnId: string,
        value: string,
        attempt: number,
        at: number,
      ) => {
        const votes = [a, b].map((key) =>
          run(() =>
            prepareKvPart(
              sql,
              part(txnId, slotOf(key), key, value, attempt),
              at,
              at,
            ),
          ),
        );
        for (const key of [a, b]) {
          run(() =>
            commitKvPart(sql, { txnId, attempt, slot: slotOf(key) }, at),
          );
        }
        return votes;
      };
      const values = (at: number) =>
        [a, b].map(
          (key) =>
            readKeys(sql, [key], null, { now: at, waitForCommits: true })
              .items[0]?.value,
        );
      // Day 0: X commits in both slots, then Y overwrites both keys.
      // (An attempt's number is the time it began: nextAttempt.)
      expect(both("X", "x", t0, t0)).toEqual(["prepared", "prepared"]);
      both("Y", "y", t0 + 60_000, t0 + 60_000);
      // A day later a write in a's slot collects X's record there; b's
      // slot is quiet, so X's expired record is still stored.
      const t1 = t0 + CLIENT_KEY_RETENTION_MS + 3_600_000;
      run(() => collectGarbage(sql, slotOf(a), t1));
      // The coordinator forgot X too; the client sends X again. Both parts
      // are new, so X applies whole (or, within the retention, not at all).
      expect(both("X", "x", t1, t1)).toEqual(["prepared", "prepared"]);
      expect(values(t1)).toEqual(["x", "x"]);
    });
  });
});

describe("a prepare that arrives late", () => {
  it("is refused once its attempt is older than a commit record lives", async () => {
    const shard = await freshShard();
    const key = unique("{late-prepare}k");
    await runInDurableObject(shard, (_instance: Shard, state) => {
      const sql = state.storage.sql;
      const t0 = 1_000_000_000_000;
      const run = <T>(apply: () => T): T =>
        state.storage.transactionSync(apply);
      const part = {
        txnId: "late-prepare",
        attempt: t0,
        slot: slotOf(key),
        reads: [],
        writes: [{ key, value: "v1" }],
        fingerprint: "fp-late-prepare",
      };
      run(() => prepareKvPart(sql, part, t0, t0));
      run(() =>
        commitKvPart(
          sql,
          { txnId: part.txnId, attempt: t0, slot: part.slot },
          t0,
        ),
      );
      // Overwritten later; then the commit record expires and is
      // collected by a later write's garbage collection.
      const t1 = t0 + CLIENT_KEY_RETENTION_MS + 3_600_000;
      run(() => collectGarbage(sql, slotOf(key), t1));
      // A copy of the attempt's prepare, delayed all this time, must not
      // make a fresh part: its in-doubt check would be told the attempt
      // committed and apply it again.
      expect(() => run(() => prepareKvPart(sql, part, t1, t1))).toThrow(
        "too old to prepare",
      );
      expect(
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM kv_parts WHERE txn_id = 'late-prepare'",
          )
          .one().n,
      ).toBe(0);
      // Within the horizon, and with its record live, it answers as before.
      expect(
        run(() =>
          prepareKvPart(
            sql,
            { ...part, txnId: "late-prepare-2", attempt: t1 - 60_000 },
            t1,
            t1,
          ),
        ),
      ).toBe("prepared");
    });
  });
});

describe("an adopted part", () => {
  it("takes the adopting attempt's expiry, counted from its own request", async () => {
    const shard = await freshShard();
    const key = unique("{adopt-ttl}k");
    await runInDurableObject(shard, (_instance: Shard, state) => {
      const sql = state.storage.sql;
      const t0 = 1_000_000_000_000;
      const ttl = 60_000;
      const part = (attempt: number, requestedAt: number) => ({
        txnId: "adopt-ttl",
        attempt,
        slot: slotOf(key),
        reads: [],
        writes: [{ key, value: "v", expiresAt: requestedAt + ttl }],
        fingerprint: "fp-adopt-ttl",
      });
      const run = <T>(apply: () => T): T =>
        state.storage.transactionSync(apply);
      // An attempt's number is the time it began (nextAttempt).
      run(() => prepareKvPart(sql, part(t0, t0), t0, t0));
      // That attempt was aborted, its abort not delivered here yet; the
      // client sent the transaction again an hour later.
      const later = t0 + 3_600_000;
      expect(
        run(() => prepareKvPart(sql, part(later, later), later, later)),
      ).toBe("prepared");
      expect(
        sql
          .exec<{ expires_at: number | null }>(
            "SELECT expires_at FROM kv_locks WHERE txn_id = 'adopt-ttl'",
          )
          .one().expires_at,
      ).toBe(later + ttl);
      run(() =>
        commitKvPart(
          sql,
          { txnId: "adopt-ttl", attempt: later, slot: slotOf(key) },
          later,
        ),
      );
      // The key expires when this attempt's time-to-live says.
      expect(
        sql
          .exec<{ expires_at: number | null }>(
            "SELECT expires_at FROM kv_versions WHERE key = ?",
            key,
          )
          .one().expires_at,
      ).toBe(later + ttl);
    });
  });
});

describe("a promoted copy's prepared parts", () => {
  /** Runs `owner`'s in-doubt check now. */
  async function settleParts(owner: DurableObjectStub<Shard>): Promise<void> {
    await runInDurableObject(owner, (_instance: Shard, state) => {
      state.storage.sql.exec("UPDATE kv_parts SET check_at = 0");
    });
    await runDurableObjectAlarm(owner);
  }

  async function partsOn(owner: DurableObjectStub<Shard>): Promise<number> {
    return runInDurableObject(
      owner,
      (_instance: Shard, state) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM kv_parts")
          .one().n,
    );
  }

  it("commits a part an earlier attempt of the same transaction prepared", async () => {
    const [a, b] = keysOnDistinctShards(2, "older-part") as [string, string];
    const txnId = unique("older-part");
    const stub = coordinator(txnId);
    await stub.beginKv(request(txnId, [a, b]), "r");
    expect(await stub.advanceKv(txnId)).toBe("committing");
    // a's shard is a promoted copy restored to when it held the previous
    // attempt's part of the same transaction.
    const owner = shardStub(initialOwner(a));
    await runInDurableObject(owner, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE kv_parts SET attempt = attempt - 1 WHERE txn_id = ?",
        txnId,
      );
    });
    // The coordinator's commit applies it as that attempt's part...
    expect(await stub.advanceKv(txnId)).toBe("committed");
    expect((await read(a)).value).toBe(`${txnId}:${a}`);
    expect((await read(b)).value).toBe(`${txnId}:${b}`);
    expect(await partsOn(owner)).toBe(0);
  });

  it("tells a part of an earlier attempt of the same transaction the current decision", async () => {
    const [a, b] = keysOnDistinctShards(2, "older-doubt") as [string, string];
    const txnId = unique("older-doubt");
    const stub = coordinator(txnId);
    await stub.beginKv(request(txnId, [a, b]), "r");
    const attempt = (await stub.kvStatus(txnId))?.attempt ?? 0;
    const older = {
      txnId,
      attempt: attempt - 1,
      slot: slotOf(a),
      fingerprint: `fp-${txnId}`,
    };
    expect(await stub.resolveKv(older)).toBe("pending");
    expect(await stub.advanceKv(txnId)).toBe("committing");
    expect(await stub.resolveKv(older)).toBe("commit");
    // Not one of a different transaction under the id, nor without a
    // fingerprint (an older shard), nor of a slot it does not have.
    expect(
      await stub.resolveKv({ ...older, fingerprint: "something else" }),
    ).toBe("abort");
    expect(
      await stub.resolveKv({ txnId, attempt: attempt - 1, slot: slotOf(a) }),
    ).toBe("abort");
    expect(
      await stub.resolveKv({
        ...older,
        slot:
          [0, 1, 2].find((slot) => slot !== slotOf(a) && slot !== slotOf(b)) ??
          0,
      }),
    ).toBe("abort");
    // The shard, asking with the part it holds, commits it.
    const owner = shardStub(initialOwner(a));
    await runInDurableObject(owner, (_instance: Shard, state) => {
      state.storage.sql.exec(
        "UPDATE kv_parts SET attempt = attempt - 1 WHERE txn_id = ?",
        txnId,
      );
    });
    await settleParts(owner);
    expect((await read(a)).value).toBe(`${txnId}:${a}`);
    expect(await stub.advanceKv(txnId)).toBe("committed");
  });

  it("commits a part of a transaction that committed and was purged", async () => {
    const [a, b] = keysOnDistinctShards(2, "purged-part") as [string, string];
    const txnId = unique("purged-part");
    const stub = coordinator(txnId);
    await stub.beginKv(request(txnId, [a, b]), "r");
    expect(await stub.advanceKv(txnId)).toBe("committing");
    const attempt = (await stub.kvStatus(txnId))?.attempt ?? 0;
    // b commits; a's shard is a copy restored to before its part committed.
    const shardB = shardStub(initialOwner(b));
    expect(
      (await shardB.commitKvPart({ txnId, attempt, slot: slotOf(b) }, "r")).ok,
    ).toBe(true);
    await runInDurableObject(stub, async (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE kv_txns SET state = 'committed', purge_at = 1, due_at = 1 WHERE txn_id = ?",
        txnId,
      );
      await state.storage.setAlarm(alarmRunByHand());
    });
    // The record is purged; what is left of it still answers.
    await runDurableObjectAlarm(stub);
    expect(await stub.kvStatus(txnId)).toBeNull();
    expect(await stub.resolveKv({ txnId, attempt, slot: slotOf(a) })).toBe(
      "commit",
    );
    expect(
      await stub.resolveKv({ txnId, attempt: attempt + 1, slot: slotOf(a) }),
    ).toBe("unknown");
    const owner = shardStub(initialOwner(a));
    await settleParts(owner);
    expect((await read(a)).value).toBe(`${txnId}:${a}`);
    expect((await read(b)).value).toBe(`${txnId}:${b}`);
    // A month later it is forgotten.
    await runInDurableObject(stub, async (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE kv_committed SET forget_at = 1 WHERE txn_id = ?",
        txnId,
      );
      await state.storage.setAlarm(alarmRunByHand());
    });
    await runDurableObjectAlarm(stub);
    expect(await stub.resolveKv({ txnId, attempt, slot: slotOf(a) })).toBe(
      "unknown",
    );
  });

  it("sets its alarm to forget a committed transaction's tombstone when nothing else is left", async () => {
    // A coordinator of its own: its only row is one tombstone.
    const stub = env.COORDINATOR.getByName(unique("idle-coordinator"));
    const forgetAt = runtimeNow() + 60_000;
    const alarm = await runInDurableObject(
      stub,
      async (instance: Coordinator, state) => {
        expect(instance.kvStatus("none")).toBeNull(); // creates the schema
        state.storage.sql.exec(
          `INSERT INTO kv_committed (txn_id, attempt, fingerprint, slots, forget_at)
           VALUES ('t', 1, 'f', '[1]', ?)`,
          forgetAt,
        );
        await state.storage.deleteAlarm();
        await instance.alarm();
        return state.storage.getAlarm();
      },
    );
    expect(alarm).toBe(forgetAt);
    // Due, the alarm forgets it and has nothing left to wake up for.
    const after = await runInDurableObject(
      stub,
      async (instance: Coordinator, state) => {
        state.storage.sql.exec("UPDATE kv_committed SET forget_at = 1");
        await instance.alarm();
        return {
          rows: state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM kv_committed")
            .one().n,
          lean: state.storage.sql
            .exec<{ sql: string }>(
              "SELECT sql FROM sqlite_master WHERE name = 'kv_committed'",
            )
            .one()
            .sql.includes("WITHOUT ROWID"),
        };
      },
    );
    expect(after).toEqual({ rows: 0, lean: true });
  });

  it("keeps a committed transaction whole when it is sent again after a purge and that attempt is given up", async () => {
    const [a, b] = keysOnDistinctShards(2, "resent-part") as [string, string];
    const txnId = unique("resent-part");
    const stub = coordinator(txnId);
    await stub.beginKv(request(txnId, [a, b]), "r");
    expect(await stub.advanceKv(txnId)).toBe("committing");
    const attempt = (await stub.kvStatus(txnId))?.attempt ?? 0;
    // b commits; a's shard is a copy restored to before its part committed;
    // the record is purged.
    const shardB = shardStub(initialOwner(b));
    expect(
      (await shardB.commitKvPart({ txnId, attempt, slot: slotOf(b) }, "r")).ok,
    ).toBe(true);
    await runInDurableObject(stub, async (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE kv_txns SET state = 'committed', purge_at = 1, due_at = 1 WHERE txn_id = ?",
        txnId,
      );
      await state.storage.setAlarm(alarmRunByHand());
    });
    await runDurableObjectAlarm(stub);
    expect(await stub.kvStatus(txnId)).toBeNull();
    // The client sends it again. Its prepare adopts a's part...
    await stub.beginKv(request(txnId, [a, b]), "r2");
    const resent = (await stub.kvStatus(txnId))?.attempt ?? 0;
    expect(resent).toBeGreaterThan(attempt);
    const owner = shardStub(initialOwner(a));
    const part = {
      txnId,
      attempt: resent,
      slot: slotOf(a),
      fingerprint: `fp-${txnId}`,
      reads: [],
      writes: [{ key: a, value: `${txnId}:${a}` }],
    };
    expect(
      await runInDurableObject(owner, (_instance: Shard, state) =>
        prepareKvPart(
          state.storage.sql,
          part,
          runtimeNow() + 60_000,
          runtimeNow(),
        ),
      ),
    ).toBe("prepared");
    // ...and the attempt is given up: its abort gives the part back to the
    // attempt that committed, which the in-doubt check then commits.
    await runInDurableObject(stub, (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE kv_txns SET state = 'aborted' WHERE txn_id = ?",
        txnId,
      );
    });
    expect(
      (
        await owner.abortKvPart(
          { txnId, attempt: resent, slot: slotOf(a) },
          "r",
        )
      ).ok,
    ).toBe(true);
    expect(await partsOn(owner)).toBe(1);
    // Given back, it stays marked: an abort message of the attempt it went
    // back to leaves it to the in-doubt check, which asks about the
    // transaction as it is.
    expect(
      (await owner.abortKvPart({ txnId, attempt, slot: slotOf(a) }, "r")).ok,
    ).toBe(true);
    expect(await partsOn(owner)).toBe(1);
    await settleParts(owner);
    expect(await partsOn(owner)).toBe(0);
    expect((await read(a)).value).toBe(`${txnId}:${a}`);
    expect((await read(b)).value).toBe(`${txnId}:${b}`);
  });

  it("never aborts, from a run of a superseded attempt, a part of that attempt", async () => {
    const [a, b] = keysOnDistinctShards(2, "superseded-run") as [
      string,
      string,
    ];
    const txnId = unique("superseded-run");
    const stub = coordinator(txnId);
    type Engine = {
      kv: {
        require(txnId: string): unknown;
        prepare(record: unknown): Promise<void>;
      };
    };
    await stub.beginKv(request(txnId, [a, b]), "r");
    // The record as a run of attempt 1's prepare read it, still preparing.
    const first = await runInDurableObject(stub, (instance: Coordinator) =>
      (instance as unknown as Engine).kv.require(txnId),
    );
    expect(await stub.advanceKv(txnId)).toBe("committing");
    const attempt = (await stub.kvStatus(txnId))?.attempt ?? 0;
    // Attempt 1 commits b; a's shard is a copy restored to when it held
    // attempt 1's part. The record is purged.
    const shardB = shardStub(initialOwner(b));
    expect(
      (await shardB.commitKvPart({ txnId, attempt, slot: slotOf(b) }, "r")).ok,
    ).toBe(true);
    await runInDurableObject(stub, async (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE kv_txns SET state = 'committed', purge_at = 1, due_at = 1 WHERE txn_id = ?",
        txnId,
      );
      await state.storage.setAlarm(alarmRunByHand());
    });
    await runDurableObjectAlarm(stub);
    expect(await stub.kvStatus(txnId)).toBeNull();
    // The client sends it again, and that attempt ends aborted before it
    // prepared anything.
    await stub.beginKv(request(txnId, [a, b]), "r2");
    await runInDurableObject(stub, (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE kv_txns SET state = 'aborted' WHERE txn_id = ?",
        txnId,
      );
    });
    // The late run of attempt 1's prepare finishes now: a votes
    // "prepared", b "applied". Attempt 1 committed; the run, finding its
    // attempt superseded, must not abort its parts.
    await runInDurableObject(stub, async (instance: Coordinator) => {
      await (instance as unknown as Engine).kv.prepare(first);
    });
    const owner = shardStub(initialOwner(a));
    expect(await partsOn(owner)).toBe(1);
    // a's in-doubt check is told attempt 1 committed, and applies it.
    await settleParts(owner);
    expect(await partsOn(owner)).toBe(0);
    expect((await read(a)).value).toBe(`${txnId}:${a}`);
    expect((await read(b)).value).toBe(`${txnId}:${b}`);
  });

  it("never commits a forgotten transaction's part that the record did not commit", async () => {
    const [a, b] = keysOnDistinctShards(2, "purged-abort") as [string, string];
    const txnId = unique("purged-abort");
    const stub = coordinator(txnId);
    await stub.beginKv(request(txnId, [a, b]), "r");
    const attempt = (await stub.kvStatus(txnId))?.attempt ?? 0;
    await runInDurableObject(stub, async (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE kv_txns SET state = 'aborted', purge_at = 1, due_at = 1 WHERE txn_id = ?",
        txnId,
      );
      await state.storage.setAlarm(alarmRunByHand());
    });
    await runDurableObjectAlarm(stub);
    expect(await stub.resolveKv({ txnId, attempt, slot: slotOf(a) })).toBe(
      "unknown",
    );
  });
});
