/**
 * Late calls of slot moves: a call that a crashed or evicted Directory step
 * left in flight lands after the calls of the steps that followed. The
 * tests send such a call by hand, with the move id and fence the lost step
 * had, at the moment specs/slot-moves.spock found harmful, and check that
 * the shard refuses it (each is one of the `late_*` models). And an abort
 * whose target is gone for good lets the source serve again
 * (`target_down`).
 */

import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Directory } from "../../src/directory/directory";
import { ABORT_TARGET_MAX_FAILURES } from "../../src/directory/moves";
import type { Move, MoveState } from "../../src/directory/store";
import { unwrap } from "../../src/core/errors";
import { slotOf } from "../../src/slots/partition";
import { INITIAL_SHARD_COUNT, ownerOfSlot } from "../../src/cluster/shard-map";
import {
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
    if (slotOf(`fence-${index}`) === slot) {
      return `fence-${index}`;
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

/** Steps until the first move reaches `state`, and returns it then. */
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

/**
 * Makes `name` unreachable from the Directory: every call to it fails as a
 * call to a shard that is gone does, until `reachAgain`. Replaces the
 * Directory's own way of calling a shard (callShard), in memory only.
 */
function cutOff(name: string): Promise<void> {
  return runInDurableObject(directory(), (instance: Directory) => {
    const callShard: unknown = Reflect.get(instance, "callShard");
    if (typeof callShard !== "function") {
      throw new Error("the Directory has no callShard");
    }
    Reflect.set(instance, "callShard", (shard: string, call: unknown) =>
      shard === name
        ? Promise.reject(new Error(`${name} is unreachable`))
        : Reflect.apply(callShard, instance, [shard, call]),
    );
  });
}

function reachAgain(): Promise<void> {
  return runInDurableObject(directory(), (instance: Directory) => {
    Reflect.deleteProperty(instance, "callShard");
  });
}

describe("late calls of a slot move", () => {
  for (const reached of [true, false]) {
    it(`refuses a late beginSlotImport of an aborted move (import ${reached ? "opened" : "never arrived"})`, async () => {
      await planRebalance(INITIAL_SHARD_COUNT + 1);
      // The pending step, as it read the move before it crashed.
      const pending = await firstMove();
      if (reached) {
        // A retry of the step opened the import.
        await directory().stepMoves();
        expect(await slotState(pending.to, pending.slot)).toBe("importing");
      }
      await directory().abortMoves();
      await finishRebalance();

      const late = await shardStub(pending.to).beginSlotImport(
        pending.slot,
        pending.id,
        pending.fence,
      );
      expect(late.ok).toBe(false);
      expect(["none", "released"]).toContain(
        await slotState(pending.to, pending.slot),
      );

      // The slot can still move to that shard.
      await planRebalance(INITIAL_SHARD_COUNT + 1);
      await finishRebalance();
      expect(ownerOfSlot((await status()).map, pending.slot)).toBe(pending.to);
      await expectSingleOwners();
    });
  }

  it("refuses a late beginSlotExport of an aborted move", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const { slot } = await firstMove();
    const key = keyInSlot(slot);
    expect(await put(key, "before")).toBe(201);
    const freezing = await stepUntil("freezing");
    await directory().abortMoves();
    await finishRebalance();

    const late = await shardStub(freezing.from).beginSlotExport(
      slot,
      freezing.id,
      freezing.fence,
    );
    expect(late.ok).toBe(false);
    expect(await slotState(freezing.from, slot)).toBe("owned");
    expect(await put(key, "after")).toBe(200);
    expect(await read(key)).toBe("after");
  });

  it("refuses a live page that arrives after the frozen pass", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const { slot } = await firstMove();
    const key = keyInSlot(slot);
    expect(await put(key, "old")).toBe(201);
    const live = await stepUntil("live");
    // The live step read its first page, then crashed before importing it.
    const page = unwrap(
      await shardStub(live.from).exportSlotPage(
        slot,
        live.cursor,
        live.id,
        live.fence,
      ),
    );
    // An acknowledged write after the page was read: tracked, so the
    // frozen pass brings it.
    expect(await put(key, "new")).toBe(200);
    await stepUntil("committed");

    const late = await shardStub(live.to).importSlotPage(
      slot,
      page,
      live.id,
      live.fence,
    );
    expect(late.ok).toBe(false);
    await finishRebalance();
    expect(ownerOfSlot((await status()).map, slot)).toBe(live.to);
    expect(await read(key)).toBe("new");
  });

  it("refuses a late import and activation on a shard that released the slot", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const pending = await firstMove();
    const committed = await stepUntil("committed");
    await finishRebalance();
    // Shrinking moves the slot away from the new shard again.
    await planRebalance(INITIAL_SHARD_COUNT);
    await finishRebalance();
    expect(await slotState(pending.to, pending.slot)).toBe("released");

    const lateImport = await shardStub(pending.to).beginSlotImport(
      pending.slot,
      pending.id,
      pending.fence,
    );
    const lateActivate = await shardStub(pending.to).activateSlot(
      pending.slot,
      committed.commitVersion ?? 0,
      committed.id,
      committed.fence,
    );
    expect(lateImport.ok).toBe(false);
    expect(lateActivate.ok).toBe(false);
    expect(await slotState(pending.to, pending.slot)).toBe("released");
    await expectSingleOwners();
  });
});

describe("aborting a move whose target is gone", () => {
  it("lets the source serve again without the target", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const { slot } = await firstMove();
    const key = keyInSlot(slot);
    expect(await put(key, "before")).toBe(201);
    const frozen = await stepUntil("frozen");
    expect(await put(key, "frozen")).toBe(503);

    await cutOff(frozen.to);
    try {
      // Without its alarm, which would take some of the steps counted here.
      await runInDurableObject(
        directory(),
        async (instance: Directory, state) => {
          await instance.abortMoves();
          await state.storage.deleteAlarm();
        },
      );
      for (let attempt = 0; attempt < ABORT_TARGET_MAX_FAILURES; attempt++) {
        // In the object, so that the failure does not cross RPC.
        const failure = await runInDurableObject(
          directory(),
          (instance: Directory) =>
            instance.stepMoves().then(
              () => null,
              (error: unknown) => String(error),
            ),
        );
        expect(failure).toContain("is unreachable");
        expect(await slotState(frozen.from, slot)).toBe("exporting");
      }
      expect(await directory().stepMoves()).toBe("advanced");
    } finally {
      await reachAgain();
    }
    expect(await slotState(frozen.from, slot)).toBe("owned");
    expect((await status()).moves.map((move) => move.slot)).not.toContain(slot);
    // The target never heard of the abort: its import stays open, and
    // never serves.
    expect(await slotState(frozen.to, slot)).toBe("importing");
    expect(await put(key, "after")).toBe(200);
    await finishRebalance();
    await expectSingleOwners();

    // When the slot moves there again, the new import replaces the old.
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    await finishRebalance();
    expect(ownerOfSlot((await status()).map, slot)).toBe(frozen.to);
    expect(await read(key)).toBe("after");
    await expectSingleOwners();
  });
});

describe("aborting a move whose target refuses", () => {
  it("keeps the source frozen however often the target refuses", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const { slot } = await firstMove();
    const frozen = await stepUntil("frozen");
    // The target holds the slot as its own, with no record of the move
    // (as after adoptSlots): it refuses to drop it, and answers so.
    await runInDurableObject(shardStub(frozen.to), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM slot_moves WHERE slot = ?", slot);
      state.storage.sql.exec(
        "UPDATE slots SET state = 'owned' WHERE slot = ?",
        slot,
      );
    });
    await directory().abortMoves();
    let refusals = 0;
    for (let step = 0; step < 500; step++) {
      const failure = await runInDurableObject(
        directory(),
        (instance: Directory) => {
          // Every move is due: retry ours as often as the bound allows.
          Reflect.set(instance, "moveBackoffs", new Map());
          return instance.stepMoves().then(
            () => null,
            (error: unknown) => String(error),
          );
        },
      );
      if (failure !== null) {
        expect(failure).toContain("cannot abort the import");
        refusals++;
      }
      if (
        refusals > ABORT_TARGET_MAX_FAILURES ||
        (await slotState(frozen.from, slot)) !== "exporting"
      ) {
        break;
      }
    }
    // Unfreezing the source now would give the slot two owners.
    expect(await slotState(frozen.from, slot)).toBe("exporting");
    expect((await status()).moves.map((move) => move.slot)).toContain(slot);
  });
});

describe("a move whose shard is unreachable", () => {
  it("does not hold up the alarm's other moves", async () => {
    await planRebalance(INITIAL_SHARD_COUNT + 1);
    const first = await firstMove();
    // The source of the first move in line is gone; its other moves stall,
    // the rest must not.
    await cutOff(first.from);
    try {
      for (let run = 0; run < 40; run++) {
        await runInDurableObject(directory(), async (instance: Directory) => {
          await instance.alarm();
          // The alarm fires after the delay it set: by then every move
          // backed off so far is due again, the stalled one included.
          const backoffs: unknown = Reflect.get(instance, "moveBackoffs");
          if (!(backoffs instanceof Map)) {
            throw new Error("the Directory has no moveBackoffs");
          }
          for (const backoff of backoffs.values()) {
            backoff.retryAfter = 0;
          }
        });
      }
      const left = (await status()).moves;
      expect(left.length).toBeGreaterThan(0);
      expect(left.filter((move) => move.from !== first.from)).toEqual([]);
    } finally {
      await reachAgain();
      await runInDurableObject(directory(), (_instance, state) =>
        state.storage.deleteAlarm(),
      );
    }
    await finishRebalance();
    await expectSingleOwners();
  });
});
