import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Directory } from "../../src/directory/directory";
import { isMissingMethod } from "../../src/core/errors";
import type { Promotion } from "../../src/directory/store";
import { PROMOTION_FENCE_DEADLINE_MS } from "../../src/directory/promotions";
import {
  coordinatorFor,
  type Coordinator,
} from "../../src/coordinator/coordinator";
import type { Result } from "../../src/core/errors";
import type { KvTxnRequest } from "../../src/coordinator/kv-commits";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import {
  directory,
  finishRebalance,
  planRebalance,
  resetCluster,
  shardStub,
  status,
} from "../support/cluster";
import {
  call,
  callJson,
  initialOwner,
  keysInSlot,
  unique,
  type ErrorBody,
} from "../support/helpers";
import { runtimeNow } from "../support/clock";

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.reason}`);
  }
  return result.value;
}

const SOURCE = "shard-1";
const COPY = "shard-1-restored";

/** Keys that the initial map places on SOURCE. */
const KEYS = Array.from({ length: 200 }, (_, index) => `promo-${index}`)
  .filter((key) => initialOwner(key) === SOURCE)
  .slice(0, 6);
const KEY = KEYS[0] as string;

async function putKey(key: string, value: string): Promise<number> {
  const response = await call(`/kv/${key}`, { method: "PUT", body: value });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
  return Number(response.headers.get("etag")?.replaceAll('"', ""));
}

async function getKey(
  key: string,
): Promise<{ status: number; value: string; version: number }> {
  const response = await call(`/kv/${key}`);
  return {
    status: response.status,
    value: await response.text(),
    version: Number(response.headers.get("etag")?.replaceAll('"', "")),
  };
}

function promote(copy: string): Promise<Response> {
  return call(`/admin/shards/${copy}/promote`, { method: "POST" });
}

/**
 * Writes a first round to every key, notes the restore point, writes a
 * second round, and restores SOURCE as of the restore point into COPY.
 * @returns the version KEY had reached on SOURCE.
 */
async function restoreBeforeSecondRound(): Promise<number> {
  for (const key of KEYS) {
    await putKey(key, `${key}-first`);
  }
  const source = shardStub(SOURCE);
  const { currentLsn } = await source.flushLog();
  let latest = 0;
  for (const key of KEYS) {
    latest = await putKey(key, `${key}-second`);
    latest = await putKey(KEY, `${KEY}-again`);
  }
  await source.flushLog();
  valueOf(await shardStub(COPY).restoreFrom(SOURCE, { lsn: currentLsn }));
  return latest;
}

beforeEach(async () => {
  await resetCluster();
  await directory().getMap();
});

describe("promoting a restored copy", () => {
  it("answers how many live branches the source's purge dropped", async () => {
    const prefixes = Array.from({ length: 200 }, (_, n) => `{promo-br${n}}:`)
      .filter((prefix) => initialOwner(prefix) === SOURCE)
      .slice(0, 2);
    await restoreBeforeSecondRound();
    // Made after the restore point: the copy never had them.
    for (const prefix of prefixes) {
      const made = await call("/branches", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prefix }),
      });
      expect(made.status, await made.clone().text()).toBe(201);
      await made.body?.cancel();
    }
    const response = await promote(COPY);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ branchesDropped: 2 });
  });

  it("serves the restored data in place of the source", async () => {
    const before = await status();
    const sourceSlots = before.map.slots.filter((s) => s === SOURCE).length;
    const latestOnSource = await restoreBeforeSecondRound();

    const response = await promote(COPY);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      copy: COPY,
      source: SOURCE,
      slots: sourceSlots,
      mapVersion: before.map.version + 1,
      branchesDropped: 0,
    });

    const after = await status();
    expect(after.promotion).toBeNull();
    expect(after.map.version).toBe(before.map.version + 1);
    expect(after.map.slots.filter((s) => s === COPY)).toHaveLength(sourceSlots);
    expect(after.map.slots).not.toContain(SOURCE);

    // The data is as of the restore point.
    for (const key of KEYS) {
      const read = await getKey(key);
      expect(read.status).toBe(200);
      expect(read.value).toBe(`${key}-first`);
    }

    // No version the source handed out is ever issued again.
    const next = await putKey(KEY, "after promotion");
    expect(next).toBeGreaterThan(latestOnSource);
    expect((await getKey(KEY)).value).toBe("after promotion");

    // The source owns nothing and holds no rows.
    const source = shardStub(SOURCE);
    expect(
      (await source.listSlots()).every((slot) => slot.state === "released"),
    ).toBe(true);
    const { tables } = await source.digest();
    for (const table of ["kv_versions", "kv_slots", "accounts", "entries"]) {
      expect(tables[table]?.rows, table).toBe(0);
    }

    // The copy is a live shard now, with a backup of its own.
    const copy = shardStub(COPY);
    const backup = await copy.backupStatus();
    expect(backup.restoredFrom).toBeNull();
    expect(backup.snapshotLsn).toBeGreaterThan(0);
    await copy.flushLog();
    const rebuilt = shardStub("shard-1-rebuilt-again");
    valueOf(await rebuilt.restoreFrom(COPY, {}));
    expect(await rebuilt.digest()).toEqual(await copy.digest());

    const audit = await call("/admin/audit");
    expect(await audit.json()).toMatchObject({
      consistent: true,
      misplacedSlots: [],
      doublyOwnedSlots: [],
    });
  }, 30_000);

  it("refuses a snapshot read from the source's history", async () => {
    const latestOnSource = await restoreBeforeSecondRound();
    expect((await promote(COPY)).status).toBe(200);
    const read = await call(`/kv/${KEY}?snapshot=${latestOnSource - 1}`);
    expect(read.status).toBe(410);
    await read.body?.cancel();
  });

  it("is refused for a shard that is not a restored copy", async () => {
    for (const name of ["never-restored", SOURCE]) {
      const response = await promote(name);
      expect(response.status, name).toBe(409);
      expect((await response.json<ErrorBody>()).error).toBe(
        "promotion_refused",
      );
    }
  });

  it("is refused, touching nothing, when the copy lacks some of the slots", async () => {
    await putKey(KEY, "value");
    await shardStub(SOURCE).flushLog();
    // As of LSN 0 the copy holds nothing, not even slot records.
    valueOf(await shardStub(COPY).restoreFrom(SOURCE, { lsn: 0 }));
    const response = await promote(COPY);
    expect(response.status).toBe(409);
    expect((await response.json<ErrorBody>()).reason).toContain(
      "restore to a later point",
    );
    expect((await status()).promotion).toBeNull();
    expect((await getKey(KEY)).value).toBe("value");
  });

  it("is refused while slots are moving, and blocks rebalancing while it runs", async () => {
    await restoreBeforeSecondRound();
    valueOf(await planRebalance(5));
    const response = await promote(COPY);
    expect(response.status).toBe(409);
    expect((await response.json<ErrorBody>()).error).toBe(
      "rebalance_in_progress",
    );
    await finishRebalance();
  });

  it("refuses a change of placements while it runs, and ends with its copy in the map", async () => {
    // Review: a placement made or removed during a promotion took the
    // map version the promotion had planned for its own commit, which
    // then passed for done: the source purged, the copy outside the map,
    // every key of its slots unavailable.
    const made = await callJson("POST", "/admin/placements", {
      prefix: "before/",
      shards: 1,
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const before = await made.json<{ id: number }>();
    await restoreBeforeSecondRound();
    // Held in fencing by a transaction's part being decided.
    const part = unique("stuck-txn");
    await runInDurableObject(shardStub(SOURCE), async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO kv_parts (txn_id, slot, attempt, fingerprint, check_at)
         VALUES (?, ?, 1, 'stuck', ?)`,
        part,
        slotOf(KEY),
        Number.MAX_SAFE_INTEGER,
      );
    });
    const held = await promote(COPY);
    expect(held.status).toBe(503);
    await held.body?.cancel();
    expect((await status()).promotion?.state).toBe("fencing");
    const version = (await status()).map.version;
    for (const change of [
      callJson("POST", "/admin/placements", { prefix: "acme/", shards: 1 }),
      call(`/admin/placements/${before.id}`, { method: "DELETE" }),
    ]) {
      // semguard: -typescript/no-await-in-loop -- one request after another
      const refused = await change;
      expect(refused.status).toBe(409);
      // semguard: -typescript/no-await-in-loop -- as above
      expect((await refused.json<ErrorBody>()).error).toBe(
        "rebalance_in_progress",
      );
    }
    expect((await status()).map.version).toBe(version);
    await runInDurableObject(shardStub(SOURCE), async (_instance, state) => {
      state.storage.sql.exec("DELETE FROM kv_parts WHERE txn_id = ?", part);
    });
    const done = await promote(COPY);
    expect(done.status, await done.clone().text()).toBe(200);
    await done.body?.cancel();
    const after = await status();
    expect(after.promotion).toBeNull();
    expect(after.map.slots).toContain(COPY);
    expect(after.map.slots).not.toContain(SOURCE);
    expect((await getKey(KEY)).value).toBe(`${KEY}-first`);
  });

  it("hands a move's target the suspensions and feed settings again when its name was a discarded copy's", async () => {
    // Review: the Directory noted what it had handed the copy; discarded,
    // the shard held nothing, and as a later rebalance's target it served
    // without them.
    const client = unique("sus");
    await directory().setClientSuspension({
      client,
      version: 1,
      since: 1,
      until: null,
      scope: "all",
    });
    const feed = await callJson("PUT", "/admin/search/docs%2F", { text: true });
    expect(feed.status, await feed.clone().text()).toBeLessThan(300);
    await feed.body?.cancel();
    for (const key of KEYS.slice(0, 20)) {
      // semguard: -typescript/no-await-in-loop -- one write after another
      await putKey(key, `${key}-first`);
    }
    const target = "shard-4";
    const { currentLsn } = await shardStub(SOURCE).flushLog();
    valueOf(await shardStub(target).restoreFrom(SOURCE, { lsn: currentLsn }));
    const part = unique("stuck-txn");
    await runInDurableObject(shardStub(SOURCE), async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO kv_parts (txn_id, slot, attempt, fingerprint, check_at)
         VALUES (?, ?, 1, 'stuck', ?)`,
        part,
        slotOf(KEY),
        Number.MAX_SAFE_INTEGER,
      );
    });
    // Planned, its copy handed the settings; then abandoned at the deadline.
    await (await promote(target)).body?.cancel();
    await runInDurableObject(directory(), async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE promotion SET fencing_since = ?",
        runtimeNow() - PROMOTION_FENCE_DEADLINE_MS - 1,
      );
    });
    const abandoned = await promote(target);
    expect(abandoned.status).toBe(409);
    await abandoned.body?.cancel();
    valueOf(await shardStub(target).discardCopy());
    await runInDurableObject(shardStub(SOURCE), async (_instance, state) => {
      state.storage.sql.exec("DELETE FROM kv_parts WHERE txn_id = ?", part);
    });
    expect(valueOf(await shardStub(target).feedStatus()).version).toBe(0);

    valueOf(await planRebalance(5));
    await finishRebalance();
    const map = await directory().getMap();
    const [key = ""] = keysInSlot(map.slots.indexOf(target), 1, unique("k"));
    expect(valueOf(await shardStub(target).feedStatus()).version).toBe(
      valueOf(await shardStub(SOURCE).feedStatus()).version,
    );
    const write = await shardStub(target).putValue(
      key,
      "v",
      { kind: "any" },
      unique("idem"),
      { by: client },
    );
    expect(write.ok ? "ok" : write.error.code).toBe("client_suspended");
  });

  it("never lets two shards serve a key, step by step", async () => {
    await restoreBeforeSecondRound();
    // Plan without running, then take one step at a time.
    await runInDurableObject(
      directory(),
      async (instance: Directory, state) => {
        const backup = await shardStub(COPY).backupStatus();
        const records = await shardStub(COPY).listSlots();
        state.storage.transactionSync(() =>
          (
            instance as unknown as {
              planPromotion: (...args: unknown[]) => unknown;
            }
          ).planPromotion(COPY, backup, records),
        );
      },
    );
    expect((await status()).promotion?.state).toBe("fencing");
    const blocked = await callJson("POST", "/admin/rebalance", {
      shardCount: 5,
    });
    expect(blocked.status).toBe(409);
    await blocked.body?.cancel();

    await directory().stepMoves(); // fence the source
    expect((await status()).promotion?.state).toBe("activating");
    // The source is fenced; the copy is still out of the map, so the
    // Worker cannot reach the slot at all until the map is committed.
    expect((await shardStub(SOURCE).getValue(KEY, null)).ok).toBe(false);
    expect((await getKey(KEY)).status).toBe(503);
    // Repeating the fence (as after a lost reply) is harmless.
    const promotion = (await status()).promotion;
    expect(promotion).not.toBeNull();
    valueOf(
      await shardStub(SOURCE).fenceForPromotion(
        promotion?.slots ?? [],
        promotion?.version ?? 0,
      ),
    );
    await directory().stepMoves(); // the copy takes over
    expect((await status()).promotion?.state).toBe("committing");
    expect((await shardStub(SOURCE).getValue(KEY, null)).ok).toBe(false);
    expect(valueOf(await shardStub(COPY).getValue(KEY, null)).value).toBe(
      `${KEY}-first`,
    );
    // Asking again for the same copy resumes the promotion; another copy
    // has to wait.
    const other = await promote("some-other-copy");
    expect(other.status).toBe(409);
    await other.body?.cancel();
    const resumed = await promote(COPY);
    expect(resumed.status).toBe(200);
    await resumed.body?.cancel();
    expect((await status()).promotion).toBeNull();
    expect((await getKey(KEY)).value).toBe(`${KEY}-first`);
  });

  it("lets a later rebalance move the slots back under a regular name", async () => {
    await restoreBeforeSecondRound();
    expect((await promote(COPY)).status).toBe(200);
    const written = await putKey(KEY, "moved later");
    valueOf(await planRebalance(4));
    await finishRebalance();
    const { map } = await status();
    expect(map.slots).not.toContain(COPY);
    const read = await getKey(KEY);
    expect(read.value).toBe("moved later");
    expect(read.version).toBe(written);
    expect(await putKey(KEY, "and again")).toBeGreaterThan(written);
    const audit = await call("/admin/audit");
    expect(await audit.json()).toMatchObject({ consistent: true });
  }, 30_000);
});

describe("a promotion whose Directory is reset while it runs", () => {
  // Found by the cluster simulation: the request's own run was all that
  // drove the promotion, so once that instance was gone nothing finished
  // it, and the source's slots stayed fenced.
  it("is finished by the Directory's alarm", async () => {
    await restoreBeforeSecondRound();
    await runInDurableObject(directory(), async (instance: Directory) => {
      // The run stops at its first step, as an instance reset there would.
      let reached: () => void = () => undefined;
      const atStep = new Promise<void>((resolve) => {
        reached = resolve;
      });
      Reflect.set(instance, "advancePromotion", () => {
        reached();
        return new Promise(() => undefined);
      });
      void instance.promote(COPY);
      await atStep;
    });
    expect((await status()).promotion).not.toBeNull();
    try {
      await runInDurableObject(directory(), (_instance, state) => {
        state.abort("a reset mid-promotion");
      });
    } catch {
      // The abort rejects the call that made it.
    }
    // A new instance: only the alarm can carry on.
    expect(await runDurableObjectAlarm(directory())).toBe(true);
    const after = await status();
    expect(after.promotion).toBeNull();
    expect(after.map.slots).toContain(COPY);
    expect(after.map.slots).not.toContain(SOURCE);
    expect((await getKey(KEY)).value).toBe(`${KEY}-first`);
  });
});

describe("a promotion whose copy goes away", () => {
  /** Plans the promotion of COPY from these facts, without running it. */
  async function plan(backup: unknown, records: unknown): Promise<void> {
    await runInDurableObject(directory(), (instance: Directory, state) => {
      // Private: called as the Directory's promote does, with these facts.
      const planPromotion: unknown = Reflect.get(instance, "planPromotion");
      expect(typeof planPromotion).toBe("function");
      if (typeof planPromotion === "function") {
        state.storage.transactionSync(() =>
          planPromotion.call(instance, COPY, backup, records),
        );
      }
    });
  }

  it("keeps the copy from being discarded while the promotion names it", async () => {
    await restoreBeforeSecondRound();
    const copy = shardStub(COPY);
    await plan(await copy.backupStatus(), await copy.listSlots());
    const discarded = await copy.discardCopy();
    expect(discarded.ok).toBe(false);
    const response = await call(`/admin/shards/${COPY}/restore`, {
      method: "DELETE",
    });
    expect(response.status).toBe(400);
    await response.body?.cancel();
    // The promotion goes on to the end.
    const resumed = await promote(COPY);
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    await resumed.body?.cancel();
    expect((await getKey(KEY)).value).toBe(`${KEY}-first`);
    // Over: now a promoted copy is a live shard, never discarded.
    expect((await copy.discardCopy()).ok).toBe(false);
  });

  it("is abandoned, the source serving again, when the copy was discarded before it took over", async () => {
    await restoreBeforeSecondRound();
    const copy = shardStub(COPY);
    // The Directory read the copy's facts, then the copy was discarded
    // before the plan was stored.
    const backup = await copy.backupStatus();
    const records = await copy.listSlots();
    valueOf(await copy.discardCopy());
    await plan(backup, records);
    await directory().stepMoves(); // fences the source
    expect((await getKey(KEY)).status).toBe(503);
    await directory().stepMoves(); // the copy refuses; abandoned
    expect((await status()).promotion).toBeNull();
    expect((await status()).map.version).toBe(1);
    const read = await getKey(KEY);
    expect(read.status).toBe(200);
    expect(read.value).toBe(`${KEY}-again`);
    // And a new promotion can be planned later.
    expect(await putKey(KEY, "after")).toBeGreaterThan(0);
  });

  it("answers the caller that the promotion was abandoned", async () => {
    await restoreBeforeSecondRound();
    const copy = shardStub(COPY);
    const backup = await copy.backupStatus();
    const records = await copy.listSlots();
    valueOf(await copy.discardCopy());
    await plan(backup, records);
    const response = await promote(COPY);
    expect(response.status).toBe(409);
    const body = await response.json<ErrorBody>();
    expect(body.error).toBe("promotion_refused");
    expect((await status()).promotion).toBeNull();
    expect((await getKey(KEY)).status).toBe(200);
  });
});

describe("late and repeated steps of an abandoned promotion", () => {
  /** Plans the promotion of COPY from these facts, without running it. */
  async function plan(backup: unknown, records: unknown): Promise<Promotion> {
    return runInDurableObject(directory(), (instance: Directory, state) => {
      // Private: called as the Directory's promote does, with these facts.
      const planPromotion = Reflect.get(instance, "planPromotion") as (
        ...args: unknown[]
      ) => Promotion;
      return state.storage.transactionSync(() =>
        planPromotion.call(instance, COPY, backup, records),
      );
    });
  }

  /** Runs one step of `promotion` as a Directory run that read it holds it. */
  async function staleStep(promotion: Promotion): Promise<void> {
    await runInDurableObject(directory(), async (instance: Directory) => {
      const advance = Reflect.get(instance, "advancePromotion") as (
        promotion: Promotion,
      ) => Promise<void>;
      await advance.call(instance, promotion);
    });
  }

  /** Restores COPY, plans its promotion, discards COPY, abandons. */
  async function abandoned(): Promise<Promotion> {
    await restoreBeforeSecondRound();
    const copy = shardStub(COPY);
    const backup = await copy.backupStatus();
    const records = await copy.listSlots();
    valueOf(await copy.discardCopy());
    const promotion = await plan(backup, records);
    await directory().stepMoves(); // fences the source
    await directory().stepMoves(); // the copy is gone: abandoned
    expect((await status()).promotion).toBeNull();
    expect((await getKey(KEY)).status).toBe(200);
    return promotion;
  }

  it("ignores a run that read the promotion before it was abandoned", async () => {
    const stale = await abandoned();
    // That run still holds the promotion in state `fencing`.
    await staleStep(stale);
    expect((await status()).promotion).toBeNull();
    expect(await directory().stepMoves()).toBe("idle");
    expect((await getKey(KEY)).status).toBe(200);
  });

  it("refuses a fence of it that arrives after the abandonment", async () => {
    const stale = await abandoned();
    const source = stale.sources[0];
    expect(source).toBeDefined();
    // The fence message of a retry, delayed in the network, lands now.
    const late = await shardStub(SOURCE).fenceForPromotion(
      source?.slots ?? [],
      stale.version,
      [COPY],
      stale.id,
    );
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe("promotion_refused");
    expect((await getKey(KEY)).status).toBe(200);
    expect(
      (await shardStub(SOURCE).listSlots()).filter(
        (record) => record.state === "released",
      ),
    ).toEqual([]);
  });

  it("does nothing for a repeated unfence of it once a later promotion took the slots", async () => {
    const stale = await abandoned();
    const source = stale.sources[0];
    // Promote a fresh copy for real.
    const { currentLsn } = await shardStub(SOURCE).flushLog();
    valueOf(await shardStub(COPY).restoreFrom(SOURCE, { lsn: currentLsn }));
    const promoted = await promote(COPY);
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    // The abandoned promotion's unfence, repeated by a retry, lands now.
    valueOf(
      await shardStub(SOURCE).unfenceAfterPromotion(
        source?.slots ?? [],
        stale.version,
        [COPY],
        stale.id,
      ),
    );
    expect(
      (await shardStub(SOURCE).listSlots()).filter(
        (record) => record.state === "owned",
      ),
    ).toEqual([]);
    expect((await getKey(KEY)).value).toBe(`${KEY}-again`);
  });

  it("refuses a fence of a finished promotion", async () => {
    await restoreBeforeSecondRound();
    const copy = shardStub(COPY);
    const promotion = await plan(
      await copy.backupStatus(),
      await copy.listSlots(),
    );
    const done = await promote(COPY);
    expect(done.status).toBe(200);
    await done.body?.cancel();
    const late = await shardStub(SOURCE).fenceForPromotion(
      promotion.slots,
      promotion.version,
      [COPY],
      promotion.id,
    );
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe("promotion_refused");
  });

  it("keeps a copy from taking over once the promotion is being abandoned", async () => {
    await restoreBeforeSecondRound();
    const copy = shardStub(COPY);
    const promotion = await plan(
      await copy.backupStatus(),
      await copy.listSlots(),
    );
    await directory().stepMoves(); // fences the source
    // The Directory starts abandoning it (marks it, then tells the copy),
    // while a takeover that asked earlier is still on its way.
    await runInDurableObject(directory(), (_instance: Directory, state) => {
      state.storage.sql.exec("UPDATE promotion SET abandoning = 1");
    });
    expect(await copy.endPromotion(promotion.id)).toBe(false);
    const late = await copy.promoteCopy({
      promotionId: promotion.id,
      slots: promotion.slots,
      sequences: {},
      mapVersion: promotion.version,
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe("promotion_refused");
    expect(await copy.hasPromotion(promotion.id)).toBe(false);
    // The Directory finishes abandoning it.
    await directory().stepMoves();
    expect((await status()).promotion).toBeNull();
    expect((await getKey(KEY)).value).toBe(`${KEY}-again`);
  });

  it("ignores a late end of an abandonment that was called off", async () => {
    await restoreBeforeSecondRound();
    const copy = shardStub(COPY);
    const promotion = await plan(
      await copy.backupStatus(),
      await copy.listSlots(),
    );
    const ended = (): Promise<number> =>
      runInDurableObject(
        copy,
        (_instance: Shard, state) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM ended_promotions WHERE promotion_id = ?",
              promotion.id,
            )
            .one().n,
      );
    // Round 1 of abandoning it ends it here; another copy took over, so
    // the Directory reopens it. A retry of round 1's end that also landed
    // arrives after that, and changes nothing.
    expect(await copy.endPromotion(promotion.id, 1)).toBe(false);
    expect(await ended()).toBe(1);
    await copy.reopenPromotion(promotion.id, 1);
    expect(await ended()).toBe(0);
    expect(await copy.endPromotion(promotion.id, 1)).toBe(false);
    expect(await ended()).toBe(0);
    // A later round, or a Directory from before rounds, still ends it.
    expect(await copy.endPromotion(promotion.id, 2)).toBe(false);
    expect(await ended()).toBe(1);
    await copy.reopenPromotion(promotion.id, 2);
    expect(await copy.endPromotion(promotion.id)).toBe(false);
    expect(await ended()).toBe(1);
    // A shard that is no restored copy (one discarded) records nothing: a
    // late end there would outlive its restore as planned.
    const empty = shardStub(unique("discarded"));
    expect(await empty.endPromotion(promotion.id, 1)).toBe(false);
    const recorded = await runInDurableObject(
      empty,
      (_instance: Shard, state) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ended_promotions")
          .one().n,
    );
    expect(recorded).toBe(0);
  });

  it("is abandoned when its copy was restored again from another point", async () => {
    await restoreBeforeSecondRound();
    const copy = shardStub(COPY);
    const backup = await copy.backupStatus();
    const records = await copy.listSlots();
    // Discarded and restored again, to the latest point, between the
    // Directory reading the facts and storing the plan.
    valueOf(await copy.discardCopy());
    const { currentLsn } = await shardStub(SOURCE).flushLog();
    expect(currentLsn).not.toBe(backup.restoredLsn);
    valueOf(await copy.restoreFrom(SOURCE, { lsn: currentLsn }));
    await plan(backup, records);
    await directory().stepMoves(); // fences the source
    await directory().stepMoves(); // the copy is not the planned restore
    expect((await status()).promotion).toBeNull();
    expect((await status()).map.version).toBe(1);
    expect((await getKey(KEY)).value).toBe(`${KEY}-again`);
    // The copy did not take over.
    expect((await copy.backupStatus()).restoredFrom).toBe(SOURCE);
  });

  it("does not let a late promoteCopy of it take over a copy restored again", async () => {
    const stale = await abandoned();
    const copy = shardStub(COPY);
    const lsn = (await copy.backupStatus()).restoredLsn;
    expect(lsn).toBeNull(); // discarded
    // Restored again, as an operator would before trying once more.
    const { currentLsn } = await shardStub(SOURCE).flushLog();
    valueOf(await copy.restoreFrom(SOURCE, { lsn: currentLsn }));
    const late = await copy.promoteCopy({
      promotionId: stale.id,
      slots: stale.slots,
      sequences: {},
      mapVersion: stale.version,
      restoredFrom: SOURCE,
      restoredLsn: currentLsn,
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.error.code).toBe("promotion_refused");
    expect((await copy.backupStatus()).restoredFrom).toBe(SOURCE);
    expect(await copy.hasPromotion(stale.id)).toBe(false);
  });
});

describe("a cluster promotion whose later copy goes away", () => {
  it("is abandoned before any copy takes over", async () => {
    for (const key of KEYS) {
      await putKey(key, `${key}-first`);
    }
    const sources = ["shard-0", "shard-1", "shard-2", "shard-3"];
    const copies = sources.map((source) => `${source}-cluster`);
    const facts: unknown[] = [];
    for (const [index, source] of sources.entries()) {
      const { currentLsn } = await shardStub(source).flushLog();
      const copy = shardStub(copies[index] ?? "");
      valueOf(await copy.restoreFrom(source, { lsn: currentLsn }));
      facts.push({
        copy: copies[index],
        backup: await copy.backupStatus(),
        records: await copy.listSlots(),
        pendingHolds: 0,
      });
    }
    // The last copy is discarded before the plan is stored.
    valueOf(await shardStub(copies[3] ?? "").discardCopy());
    await runInDurableObject(directory(), (instance: Directory, state) => {
      const planCluster = Reflect.get(instance, "planClusterPromotion") as (
        facts: unknown,
      ) => unknown;
      state.storage.transactionSync(() => planCluster.call(instance, facts));
    });
    await directory().stepMoves(); // fences every source
    await directory().stepMoves(); // a copy is gone: abandoned
    expect((await status()).promotion).toBeNull();
    expect((await status()).map.version).toBe(1);
    expect(await shardStub(copies[0] ?? "").backupStatus()).toMatchObject({
      restoredFrom: "shard-0",
    });
    expect((await getKey(KEY)).value).toBe(`${KEY}-first`);
  });
});

describe("a cluster promotion one of whose copies takes over while it is being abandoned", () => {
  it("carries on, and every copy takes over once the missing one is restored as planned", async () => {
    for (const key of KEYS) {
      await putKey(key, `${key}-first`);
    }
    const sources = ["shard-0", "shard-1", "shard-2", "shard-3"];
    const copies = sources.map((source) => `${source}-race`);
    const facts: unknown[] = [];
    const lsns: number[] = [];
    for (const [index, source] of sources.entries()) {
      const { currentLsn } = await shardStub(source).flushLog();
      lsns.push(currentLsn);
      const copy = shardStub(copies[index] ?? "");
      valueOf(await copy.restoreFrom(source, { lsn: currentLsn }));
      facts.push({
        copy: copies[index],
        backup: await copy.backupStatus(),
        records: await copy.listSlots(),
        pendingHolds: 0,
      });
    }
    valueOf(await shardStub(copies[3] ?? "").discardCopy());
    await runInDurableObject(directory(), (instance: Directory, state) => {
      const planCluster = Reflect.get(instance, "planClusterPromotion") as (
        facts: unknown,
      ) => unknown;
      state.storage.transactionSync(() => planCluster.call(instance, facts));
    });
    await directory().stepMoves(); // fences every source
    const promotion = (await status()).promotion;
    if (promotion === null) {
      throw new Error("the promotion is planned");
    }
    expect(promotion.state).toBe("activating");
    // A run decides to abandon it (the last copy is gone and none took
    // over), but a takeover of the first copy already in flight lands
    // before that run tells the copies.
    const first = promotion.copies[0];
    if (first === undefined) throw new Error("no copies");
    valueOf(
      await shardStub(first.shard).promoteCopy({
        promotionId: promotion.id,
        slots: first.slots,
        sequences: promotion.sequences ?? {},
        mapVersion: promotion.version,
        ...(first.restoredFrom === undefined
          ? {}
          : { restoredFrom: first.restoredFrom }),
        ...(first.restoredLsn === undefined
          ? {}
          : { restoredLsn: first.restoredLsn }),
      }),
    );
    await runInDurableObject(directory(), async (instance: Directory) => {
      const abandon = Reflect.get(instance, "abandonPromotion") as (
        promotion: Promotion,
      ) => Promise<void>;
      await abandon.call(instance, promotion);
    });
    expect((await status()).promotion?.abandoning).toBe(false);
    // The operator restores the missing copy exactly as planned.
    valueOf(
      await shardStub(copies[3] ?? "").restoreFrom(sources[3] ?? "", {
        lsn: lsns[3] ?? 0,
      }),
    );
    for (let step = 0; step < 6 && (await status()).promotion; step++) {
      await directory().stepMoves();
    }
    expect((await status()).promotion).toBeNull();
    for (const copy of copies) {
      expect(await shardStub(copy).hasPromotion(promotion.id)).toBe(true);
    }
    expect((await getKey(KEY)).value).toBe(`${KEY}-first`);
  });
});

describe("a promoted copy's in-doubt holds", () => {
  let counter = 0;
  /** A fresh account id that the initial map places on `shard`. */
  function accountOn(prefix: string, shard: string): string {
    for (;;) {
      const id = `${prefix}-${runtimeNow()}-${++counter}`;
      if (initialOwner(id) === shard) return id;
    }
  }

  async function open(id: string, kind = "user"): Promise<void> {
    const response = await callJson("PUT", `/ledger/accounts/${id}`, { kind });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    await response.body?.cancel();
  }

  async function transfer(
    transferId: string,
    fromAccount: string,
    toAccount: string,
    amount: number,
  ): Promise<void> {
    const response = await callJson(
      "POST",
      "/ledger/transfers",
      { fromAccount, toAccount, amount },
      { "idempotency-key": transferId },
    );
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    await response.body?.cancel();
  }

  async function balance(id: string): Promise<number> {
    const response = await call(`/ledger/accounts/${id}`);
    return (await response.json<{ balance: number }>()).balance;
  }

  it("commits a hold of an earlier attempt whose transfer then committed", async () => {
    const bank = accountOn("bank", "shard-3");
    const alice = accountOn("alice", SOURCE);
    const bob = accountOn("bob", "shard-2");
    await open(bank, "system");
    await open(alice);
    await open(bob);
    await transfer(accountOn("fund", "shard-3"), bank, alice, 100);
    const transferId = accountOn("t", "shard-3");
    // Attempt 1 prepares alice's debit; the restore point is taken; then
    // attempt 1 is aborted.
    const earlier = {
      transferId,
      accountId: alice,
      counterparty: bob,
      amount: -40,
      attempt: 1,
    };
    valueOf(await shardStub(SOURCE).prepareTransfer(earlier, "r"));
    const { currentLsn } = await shardStub(SOURCE).flushLog();
    valueOf(await shardStub(SOURCE).abortTransfer(earlier, "r"));
    // The client sends the transfer again: a new attempt commits it.
    await transfer(transferId, alice, bob, 40);
    expect(await balance(alice)).toBe(60);
    expect(await balance(bob)).toBe(40);
    await shardStub(SOURCE).flushLog();
    // alice's shard is restored to the restore point and promoted: it
    // holds attempt 1's debit, and not the committed entry.
    valueOf(await shardStub(COPY).restoreFrom(SOURCE, { lsn: currentLsn }));
    const promoted = await promote(COPY);
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    await runInDurableObject(shardStub(COPY), (_instance, state) => {
      state.storage.sql.exec("UPDATE holds SET check_at = 0");
    });
    await runDurableObjectAlarm(shardStub(COPY));
    const holds = await runInDurableObject(
      shardStub(COPY),
      (_instance, state) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM holds")
          .one().n,
    );
    expect(holds).toBe(0);
    // The transfer is on both legs, as it was before the restore.
    expect(await balance(alice)).toBe(60);
    expect(await balance(bob)).toBe(40);
  });

  it("leaves a restored hold to the in-doubt check when a late abort of its attempt arrives", async () => {
    const bank = accountOn("bank", "shard-3");
    const alice = accountOn("alice", SOURCE);
    const bob = accountOn("bob", "shard-2");
    await open(bank, "system");
    await open(alice);
    await open(bob);
    await transfer(accountOn("fund", "shard-3"), bank, alice, 100);
    const transferId = accountOn("t", "shard-3");
    // Attempt 1 prepares alice's debit; the restore point is taken; then
    // attempt 1 is aborted, and a copy of its abort is delayed.
    const earlier = {
      transferId,
      accountId: alice,
      counterparty: bob,
      amount: -40,
      attempt: 1,
    };
    valueOf(await shardStub(SOURCE).prepareTransfer(earlier, "r"));
    const { currentLsn } = await shardStub(SOURCE).flushLog();
    valueOf(await shardStub(SOURCE).abortTransfer(earlier, "r"));
    // A new attempt commits the transfer.
    await transfer(transferId, alice, bob, 40);
    await shardStub(SOURCE).flushLog();
    valueOf(await shardStub(COPY).restoreFrom(SOURCE, { lsn: currentLsn }));
    const promoted = await promote(COPY);
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    // The delayed abort of attempt 1 reaches the copy, which holds attempt
    // 1's debit. Dropping it would leave bob's credit unpaired.
    valueOf(await shardStub(COPY).abortTransfer(earlier, "r"));
    const pending = await runInDurableObject(
      shardStub(COPY),
      (_instance, state) =>
        state.storage.sql
          .exec<{ check_at: number }>("SELECT check_at FROM holds")
          .toArray(),
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]?.check_at).toBeLessThanOrEqual(runtimeNow());
    await runInDurableObject(shardStub(COPY), (_instance, state) => {
      state.storage.sql.exec("UPDATE holds SET check_at = 0");
    });
    await runDurableObjectAlarm(shardStub(COPY));
    const holds = await runInDurableObject(
      shardStub(COPY),
      (_instance, state) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM holds")
          .one().n,
    );
    expect(holds).toBe(0);
    expect(await balance(alice)).toBe(60);
    expect(await balance(bob)).toBe(40);
  });
});

describe("a promoted copy's prepared key-value parts", () => {
  let counter = 0;
  /** A fresh key that the initial map places on `shard`. */
  function keyOn(prefix: string, shard: string): string {
    for (;;) {
      const key = `{${prefix}-${runtimeNow()}-${++counter}}:k`;
      if (initialOwner(key) === shard) return key;
    }
  }

  async function partsOn(
    shard: string,
  ): Promise<
    { attempt: number; adopted_from: number | null; check_at: number }[]
  > {
    return runInDurableObject(shardStub(shard), (_instance, state) =>
      state.storage.sql
        .exec<{
          attempt: number;
          adopted_from: number | null;
          check_at: number;
        }>("SELECT attempt, adopted_from, check_at FROM kv_parts")
        .toArray(),
    );
  }

  it("leaves a restored part to the in-doubt check when a late abort of its attempt arrives", async () => {
    const a = keyOn("late-abort-a", SOURCE);
    const b = keyOn("late-abort-b", "shard-2");
    const txnId = unique("late-abort");
    const stub = coordinatorFor(env, txnId);
    const request: KvTxnRequest = {
      txnId,
      fingerprint: `fp-${txnId}`,
      parts: [a, b]
        .map((key) => ({
          slot: slotOf(key),
          reads: [],
          writes: [{ key, value: `${txnId}:${key}` }],
        }))
        .sort((x, y) => x.slot - y.slot),
    };
    // Attempt 1 prepares a's part; the restore point is taken; then
    // attempt 1 is given up and aborted, and a copy of its abort to a is
    // delayed.
    await stub.beginKv(request, "r");
    const first = (await stub.kvStatus(txnId))?.attempt ?? 0;
    const earlier = { txnId, attempt: first, slot: slotOf(a) };
    valueOf(
      await shardStub(SOURCE).prepareKvPart(
        {
          ...earlier,
          reads: [],
          writes: [{ key: a, value: `${txnId}:${a}` }],
          fingerprint: request.fingerprint,
          peers: request.parts.map((part) => part.slot),
        },
        "r",
      ),
    );
    const { currentLsn } = await shardStub(SOURCE).flushLog();
    await runInDurableObject(stub, (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        "UPDATE kv_txns SET state = 'aborted' WHERE txn_id = ?",
        txnId,
      );
    });
    valueOf(await shardStub(SOURCE).abortKvPart(earlier, "r"));
    // The client sends it again: attempt 2 prepares both parts afresh and
    // commits them.
    await stub.beginKv(request, "r2");
    expect((await stub.kvStatus(txnId))?.attempt).toBeGreaterThan(first);
    expect(await stub.advanceKv(txnId)).toBe("committing");
    expect(await stub.advanceKv(txnId)).toBe("committed");
    await shardStub(SOURCE).flushLog();
    // a's shard is restored to the restore point and promoted: it holds
    // attempt 1's part, marked as restored, and not attempt 2's writes.
    valueOf(await shardStub(COPY).restoreFrom(SOURCE, { lsn: currentLsn }));
    const promoted = await promote(COPY);
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    expect(await partsOn(COPY)).toMatchObject([
      { attempt: first, adopted_from: first },
    ]);
    // The delayed abort of attempt 1 reaches the copy. Dropping the part
    // would leave the transaction in b only.
    valueOf(await shardStub(COPY).abortKvPart(earlier, "r"));
    const pending = await partsOn(COPY);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.check_at).toBeLessThanOrEqual(runtimeNow());
    // The in-doubt check asks about the transaction as it is: attempt 2
    // committed, so the part, with the same writes, is applied.
    await runInDurableObject(shardStub(COPY), (_instance, state) => {
      state.storage.sql.exec("UPDATE kv_parts SET check_at = 0");
    });
    await runDurableObjectAlarm(shardStub(COPY));
    expect(await partsOn(COPY)).toHaveLength(0);
    expect((await getKey(a)).value).toBe(`${txnId}:${a}`);
    expect((await getKey(b)).value).toBe(`${txnId}:${b}`);
  });

  it("keeps a restored part of a committed transaction from a reused key's other transaction", async () => {
    const a = keyOn("reuse-a", SOURCE);
    const b = keyOn("reuse-b", "shard-2");
    const txnId = unique("reuse");
    const stub = coordinatorFor(env, txnId);
    const requestOf = (fingerprint: string, tag: string): KvTxnRequest => ({
      txnId,
      fingerprint,
      parts: [a, b]
        .map((key) => ({
          slot: slotOf(key),
          reads: [],
          writes: [{ key, value: `${tag}:${key}` }],
        }))
        .sort((x, y) => x.slot - y.slot),
    });
    const request = requestOf(`one-${txnId}`, "one");
    await stub.beginKv(request, "r");
    const first = (await stub.kvStatus(txnId))?.attempt ?? 0;
    // a's part is prepared before the restore point, then the
    // transaction commits in both slots.
    valueOf(
      await shardStub(SOURCE).prepareKvPart(
        {
          txnId,
          attempt: first,
          slot: slotOf(a),
          reads: [],
          writes: [{ key: a, value: `one:${a}` }],
          fingerprint: request.fingerprint,
          peers: request.parts.map((part) => part.slot),
        },
        "r",
      ),
    );
    const { currentLsn } = await shardStub(SOURCE).flushLog();
    expect(await stub.advanceKv(txnId)).toBe("committing");
    expect(await stub.advanceKv(txnId)).toBe("committed");
    await shardStub(SOURCE).flushLog();
    valueOf(await shardStub(COPY).restoreFrom(SOURCE, { lsn: currentLsn }));
    const promoted = await promote(COPY);
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    await promoted.body?.cancel();
    expect(await partsOn(COPY)).toMatchObject([
      { attempt: first, adopted_from: first },
    ]);
    // The record is purged, the commit remembered (kv_committed).
    await runInDurableObject(stub, (_instance: Coordinator, state) => {
      state.storage.sql.exec(
        `INSERT OR REPLACE INTO kv_committed
           (txn_id, attempt, fingerprint, slots, forget_at)
         SELECT txn_id, attempt, fingerprint, ?, ? FROM kv_txns
         WHERE txn_id = ?`,
        JSON.stringify(request.parts.map((part) => part.slot)),
        runtimeNow() + 1e9,
        txnId,
      );
      state.storage.sql.exec("DELETE FROM kv_txns WHERE txn_id = ?", txnId);
    });
    // Before the in-doubt check, the client reuses the key for another
    // transaction. Its prepare must not drop the restored part.
    await stub.beginKv(requestOf(`two-${txnId}`, "two"), "r2");
    expect((await stub.kvStatus(txnId))?.attempt).toBeGreaterThan(first);
    expect(await stub.advanceKv(txnId)).toBe("aborting");
    expect(await stub.advanceKv(txnId)).toBe("aborted");
    expect(await partsOn(COPY)).toMatchObject([
      { attempt: first, adopted_from: first },
    ]);
    // The in-doubt check learns the first transaction committed.
    await runInDurableObject(shardStub(COPY), (_instance, state) => {
      state.storage.sql.exec("UPDATE kv_parts SET check_at = 0");
    });
    await runDurableObjectAlarm(shardStub(COPY));
    expect(await partsOn(COPY)).toHaveLength(0);
    expect((await getKey(a)).value).toBe(`one:${a}`);
    expect((await getKey(b)).value).toBe(`one:${b}`);
  });
});

describe("a promotion step during a rolling deploy", () => {
  it("recognises a shard that does not have the step's method yet", async () => {
    const stub = shardStub("shard-0");
    const method: unknown = Reflect.get(stub, "notYetDeployed");
    if (typeof method !== "function") {
      throw new Error("a stub has every method name");
    }
    const error: unknown = await Promise.resolve()
      .then(() => Reflect.apply(method, stub, []))
      .then(
        () => null,
        (thrown: unknown) => thrown,
      );
    expect(isMissingMethod(error)).toBe(true);
    expect(isMissingMethod(new Error("network connection lost"))).toBe(false);
  });
});

/**
 * One Directory step, refused by the source's fence: run inside the
 * Directory, so that the refusal is caught there and does not cross RPC.
 */
async function stepRefused(): Promise<void> {
  await runInDurableObject(directory(), async (instance: Directory) => {
    await expect(instance.stepMoves()).rejects.toThrow("being decided");
  });
}

describe("a promotion whose sources cannot all be fenced", () => {
  // A multi-slot transaction's part being decided on a slot refuses the
  // fence (requireNoParts); without a deadline the promotion retried for
  // ever, and in a cluster promotion the sources already fenced stayed
  // unavailable meanwhile.
  it("is abandoned at its deadline, the source serving again", async () => {
    await restoreBeforeSecondRound();
    const slot = slotOf(KEY);
    const part = unique("stuck-txn");
    await runInDurableObject(shardStub(SOURCE), async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO kv_parts (txn_id, slot, attempt, fingerprint, check_at)
         VALUES (?, ?, 1, 'stuck', ?)`,
        part,
        slot,
        Number.MAX_SAFE_INTEGER,
      );
    });
    const refused = await promote(COPY);
    expect(refused.status).toBe(503);
    await refused.body?.cancel();
    const planned = (await status()).promotion;
    expect(planned?.state).toBe("fencing");

    // Before the deadline the step only tries again.
    await stepRefused();
    expect((await status()).promotion?.id).toBe(planned?.id);

    await runInDurableObject(directory(), async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE promotion SET fencing_since = ?",
        runtimeNow() - PROMOTION_FENCE_DEADLINE_MS - 1,
      );
    });
    const timedOut = await promote(COPY);
    expect(timedOut.status).toBe(409);
    const body = await timedOut.json<ErrorBody>();
    expect(body.error).toBe("promotion_refused");
    expect(body.reason).toContain("could not all be fenced");
    expect((await status()).promotion).toBeNull();
    // The source serves its slots again, with what it took in after the
    // restore point; a fence of the abandoned promotion arriving late is
    // refused there.
    expect((await getKey(KEY)).value).toBe(`${KEY}-again`);
    const late = await shardStub(SOURCE).fenceForPromotion(
      planned?.slots ?? [],
      planned?.version ?? 0,
      [COPY],
      planned?.id,
    );
    expect(late.ok).toBe(false);
    expect((await getKey(KEY)).status).toBe(200);

    // Once the transaction is decided, the promotion may be sent again.
    await runInDurableObject(shardStub(SOURCE), async (_instance, state) => {
      state.storage.sql.exec("DELETE FROM kv_parts WHERE txn_id = ?", part);
    });
    const again = await promote(COPY);
    expect(again.status, await again.clone().text()).toBe(200);
    await again.body?.cancel();
    expect((await getKey(KEY)).value).toBe(`${KEY}-first`);
  });

  it("gives a promotion stored without a start its deadline from now", async () => {
    await restoreBeforeSecondRound();
    await runInDurableObject(shardStub(SOURCE), async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO kv_parts (txn_id, slot, attempt, fingerprint, check_at)
         VALUES (?, ?, 1, 'stuck', ?)`,
        unique("stuck-txn"),
        slotOf(KEY),
        Number.MAX_SAFE_INTEGER,
      );
    });
    const refused = await promote(COPY);
    expect(refused.status).toBe(503);
    await refused.body?.cancel();
    await runInDurableObject(directory(), async (_instance, state) => {
      state.storage.sql.exec("UPDATE promotion SET fencing_since = NULL");
    });
    const before = runtimeNow();
    await stepRefused();
    const since = await runInDurableObject(
      directory(),
      async (_instance, state) =>
        state.storage.sql
          .exec<{ fencing_since: number | null }>(
            "SELECT fencing_since FROM promotion",
          )
          .toArray()[0]?.fencing_since,
    );
    expect(since).toBeGreaterThanOrEqual(before);
    expect((await status()).promotion?.state).toBe("fencing");
  });
});
