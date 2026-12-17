import { beforeEach, describe, expect, it } from "vitest";
import type { Move, MoveState } from "../../src/directory/directory";
import { slotOf } from "../../src/slots/partition";
import type { Shard } from "../../src/shard/shard";
import { INITIAL_SHARD_COUNT, ownerOfSlot } from "../../src/cluster/shard-map";
import { runInDurableObject } from "cloudflare:test";
import {
  auditAll,
  directory,
  finishRebalance,
  ownerCounts,
  planRebalance,
  resetCluster,
  shardStub,
  status,
} from "../support/cluster";
import { call } from "../support/helpers";

beforeEach(resetCluster);

/** A key that lives in `slot`. */
function keyInSlot(slot: number): string {
  for (let index = 0; ; index++) {
    if (slotOf(`abort-${index}`) === slot) {
      return `abort-${index}`;
    }
  }
}

async function put(key: string, value: string): Promise<number> {
  const response = await call(`/kv/${key}`, { method: "PUT", body: value });
  await response.body?.cancel();
  return response.status;
}

async function read(key: string): Promise<string | null> {
  const response = await call(`/kv/${key}`);
  if (response.status !== 200) {
    await response.body?.cancel();
    return null;
  }
  return response.text();
}

async function firstMove(): Promise<Move> {
  const [move] = (await status()).moves;
  if (move === undefined) {
    throw new Error("expected a move");
  }
  return move;
}

/** Steps until the first move reaches `state` (or later, for 'live'). */
async function stepUntil(state: MoveState): Promise<Move> {
  for (let step = 0; step < 1_000; step++) {
    const move = await firstMove();
    if (move.state === state) {
      return move;
    }
    await directory().stepMoves();
  }
  throw new Error(`first move never reached ${state}`);
}

/** Rows the shard holds in `slot`, over every table that travels with it. */
function rowsInSlot(name: string, slot: number): Promise<number> {
  return runInDurableObject(shardStub(name), (_instance: Shard, state) => {
    let rows = 0;
    for (const table of ["kv_versions", "kv_slots", "accounts", "entries"]) {
      rows +=
        state.storage.sql
          .exec<{ n: number }>(
            `SELECT COUNT(*) AS n FROM ${table} WHERE slot = ?`,
            slot,
          )
          .toArray()[0]?.n ?? 0;
    }
    return rows;
  });
}

async function slotState(name: string, slot: number): Promise<string> {
  const record = (await shardStub(name).listSlots()).find(
    (candidate) => candidate.slot === slot,
  );
  return record?.state ?? "none";
}

async function expectSingleOwners(): Promise<void> {
  for (const [slot, owners] of await ownerCounts()) {
    expect(owners, `slot ${slot}`).toBe(1);
  }
}

describe("aborting a rebalance", () => {
  for (const stage of ["live", "freezing", "frozen"] as const) {
    it(`undoes a move stopped in state ${stage}`, async () => {
      const before = await status();
      await planRebalance(INITIAL_SHARD_COUNT + 1);
      const { slot } = await firstMove();
      const key = keyInSlot(slot);
      expect(await put(key, "before")).toBe(201);

      const move = await stepUntil(stage);
      if (stage === "live") {
        // Copy one page so the target holds something to drop.
        await directory().stepMoves();
      }

      const report = await directory().abortMoves();
      expect(report.newlyAborted).toBe(51);
      expect(report.finishing).toBe(0);
      await finishRebalance();

      const after = await status();
      expect(after.moves).toEqual([]);
      expect(after.map).toEqual(before.map);
      expect(await slotState(move.from, slot)).toBe("owned");
      expect(["none", "released"]).toContain(await slotState(move.to, slot));
      expect(await rowsInSlot(move.to, slot)).toBe(0);
      expect(await read(key)).toBe("before");
      expect(await put(key, "after")).toBe(200);
      expect(await read(key)).toBe("after");
      await expectSingleOwners();
      expect((await auditAll()).every((audit) => audit.consistent)).toBe(true);
    });
  }

  it("lets committed moves finish and undoes the rest", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const committed = await stepUntil("committed");
    const report = await directory().abortMoves();
    expect(report).toEqual({ newlyAborted: 50, aborting: 50, finishing: 1 });
    await finishRebalance();

    const { map, moves } = await status();
    expect(moves).toEqual([]);
    expect(ownerOfSlot(map, committed.slot)).toBe(committed.to);
    expect(map.slots.filter((owner) => owner === committed.to)).toHaveLength(1);
    await expectSingleOwners();
  });

  it("refuses a late activation of an aborted import", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const move = await stepUntil("frozen");
    await directory().abortMoves();
    await finishRebalance();
    const late = await shardStub(move.to).activateSlot(move.slot, 99, move.id);
    expect(late.ok).toBe(false);
    await expectSingleOwners();
  });

  it("is idempotent, and a new rebalance can then run to the end", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    await stepUntil("frozen");
    await directory().abortMoves();
    expect((await directory().abortMoves()).newlyAborted).toBe(0);
    await finishRebalance();
    expect(await directory().abortMoves()).toEqual({
      newlyAborted: 0,
      aborting: 0,
      finishing: 0,
    });

    const plan = await planRebalance(INITIAL_SHARD_COUNT + 1);
    expect(plan).toEqual({ ok: true, value: { version: 1, plannedMoves: 51 } });
    await finishRebalance();
    expect((await status()).map.version).toBe(52);
    await expectSingleOwners();
  });

  it("is reachable as DELETE /admin/rebalance", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    await stepUntil("live");
    const response = await call("/admin/rebalance", { method: "DELETE" });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ newlyAborted: 51 });
    await finishRebalance();
    expect((await status()).moves).toEqual([]);
  });
});
