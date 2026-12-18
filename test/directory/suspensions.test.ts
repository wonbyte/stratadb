/**
 * The clients' suspensions in the Directory (src/directory/
 * suspensions.ts, THREAT-MODEL.md I63): nothing called until a client is
 * suspended; then handed to every shard, to a move's target before it
 * serves, and tried again from the alarm for a shard that missed it,
 * which then refuses the client's writes too.
 */
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { unwrap, type Result } from "../../src/core/errors";
import { INITIAL_SHARD_COUNT, shardNames } from "../../src/cluster/shard-map";
import type { Directory } from "../../src/directory/directory";
import {
  directory,
  finishRebalance,
  planRebalance,
  resetCluster,
  shardStub,
} from "../support/cluster";
import { keysInSlot, unique } from "../support/helpers";

beforeEach(resetCluster);

function codeOf<T>(result: Result<T>): string | null {
  return result.ok ? null : result.error.code;
}

const suspension = (client: string, version = 1) => ({
  client,
  version,
  since: 1,
  until: null,
  scope: "all" as const,
});

/** Whether `shard` refuses a write of `client` (on a key it owns now). */
async function refuses(shard: string, client: string): Promise<boolean> {
  const map = await directory().getMap();
  const slot = map.slots.indexOf(shard);
  expect(slot, shard).toBeGreaterThanOrEqual(0);
  const [key = ""] = keysInSlot(slot, 1, unique("dsus"));
  const result = await shardStub(shard).putValue(
    key,
    "v",
    { kind: "any" },
    unique("idem"),
    { by: client },
  );
  return codeOf(result) === "client_suspended";
}

describe("client suspensions in the directory", () => {
  it("call no shard until a client is suspended", async () => {
    await directory().getMap();
    const sync = await runInDurableObject(
      directory(),
      async (instance: Directory) => {
        const refuse = (): never => {
          throw new Error("not while nobody is suspended");
        };
        instance["callShard"] = refuse;
        instance["shard"] = refuse;
        instance["readMap"] = refuse;
        instance["readMoves"] = refuse;
        await instance["requireSuspensionsAt"](["shard-1"]);
        return instance.syncSuspensions(true);
      },
    );
    expect(sync).toEqual({ shards: 0, reached: 0, pending: 0, inDoubt: 0 });
  });

  it("reach every shard, and a move's target before it serves", async () => {
    await directory().getMap();
    const client = unique("dsus");
    const fanout = await directory().setClientSuspension(suspension(client));
    expect(fanout).toEqual({
      shards: INITIAL_SHARD_COUNT,
      reached: INITIAL_SHARD_COUNT,
      pending: 0,
      inDoubt: 0,
    });
    for (const name of shardNames(INITIAL_SHARD_COUNT)) {
      expect(await refuses(name, client), name).toBe(true);
    }
    // A shard added by a rebalance refuses the client's writes from its
    // first slot.
    unwrap(await planRebalance(INITIAL_SHARD_COUNT + 1));
    await finishRebalance();
    const added = shardNames(INITIAL_SHARD_COUNT + 1).at(-1) ?? "";
    expect(await refuses(added, client)).toBe(true);
    // Nothing left to hand on.
    expect((await directory().syncSuspensions()).pending).toBe(0);
    expect(await directory().clientSuspensions()).toEqual([suspension(client)]);
  });

  it("try a shard that missed it again from the alarm, until it refuses too", async () => {
    await directory().getMap();
    const client = unique("dsus");
    const down = "shard-2";
    const outcome = await runInDurableObject(
      directory(),
      async (instance: Directory, state) => {
        const real = instance["callShard"].bind(instance);
        instance["callShard"] = ((name, call) =>
          name === down
            ? Promise.reject(new Error("unreachable"))
            : real(name, call)) as typeof real;
        await state.storage.deleteAlarm();
        const fanout = await instance.setClientSuspension(suspension(client));
        const alarm = await state.storage.getAlarm();
        const required = await instance["requireSuspensionsAt"]([down]).then(
          () => "ok",
          () => "refused",
        );
        instance["callShard"] = real;
        return { fanout, alarm, required };
      },
    );
    expect(outcome.fanout).toMatchObject({
      shards: INITIAL_SHARD_COUNT,
      reached: INITIAL_SHARD_COUNT - 1,
      pending: 1,
    });
    expect(outcome.alarm).not.toBeNull();
    // A move to it would wait: a step that makes it serve needs them.
    expect(outcome.required).toBe("refused");
    // Until it has them, its writes are the Worker's gate's to stop.
    expect(await refuses(down, client)).toBe(false);
    // The alarm's try hands them on.
    await runInDurableObject(directory(), (instance: Directory) =>
      instance.alarm(),
    );
    expect(await refuses(down, client)).toBe(true);
  });

  it("hand a lifting on, and a shard that lost its copy gets it all back", async () => {
    await directory().getMap();
    const client = unique("dsus");
    await directory().setClientSuspension(suspension(client, 1));
    await directory().setClientSuspension({
      client,
      version: 2,
      since: null,
      until: null,
      scope: null,
    });
    for (const name of shardNames(INITIAL_SHARD_COUNT)) {
      expect(await refuses(name, client), name).toBe(false);
    }
    // An older version, handed late, is kept by no one.
    await directory().setClientSuspension(suspension(client, 1));
    expect(await refuses("shard-0", client)).toBe(false);
    // A shard the Directory takes for behind (a copy that starts empty)
    // is handed every row.
    const other = unique("dsus");
    await directory().setClientSuspension(suspension(other, 7));
    await runInDurableObject(directory(), (instance: Directory) => {
      instance["sql"].exec(
        "DELETE FROM suspension_synced WHERE shard = ?",
        "shard-1",
      );
    });
    expect(await directory().syncSuspensions()).toMatchObject({
      reached: INITIAL_SHARD_COUNT,
      pending: 0,
    });
    expect(await refuses("shard-1", other)).toBe(true);
    expect(await refuses("shard-1", client)).toBe(false);
  });

  it("hand a shard whose storage was wiped every row again, though it was noted as having them", async () => {
    await directory().getMap();
    const client = unique("dsus");
    await directory().setClientSuspension(suspension(client));
    expect(await refuses("shard-2", client)).toBe(true);
    // Its storage lost the rows (as a discarded copy's): the Directory
    // still notes it as up to date.
    await runInDurableObject(shardStub("shard-2"), (instance, state) => {
      state.storage.sql.exec("DELETE FROM client_suspensions");
      state.storage.sql.exec("DELETE FROM suspension_held");
      Reflect.get(instance, "forgetWriters").call(instance);
    });
    expect(await refuses("shard-2", client)).toBe(false);
    // The next operator's call asks every shard, which says what it holds.
    await directory().setClientSuspension(suspension(unique("dsus")));
    expect(await refuses("shard-2", client)).toBe(true);
  });

  it("reach a copy discarded and restored again before it is promoted", async () => {
    await directory().getMap();
    const client = unique("dsus");
    await directory().setClientSuspension(suspension(client));
    const source = "shard-1";
    const copy = `${source}-promoted-sus`;
    const restore = async (): Promise<void> => {
      const { currentLsn } = await shardStub(source).flushLog();
      unwrap(await shardStub(copy).restoreFrom(source, { lsn: currentLsn }));
    };
    const held = (): Promise<number> =>
      runInDurableObject(
        shardStub(copy),
        (_instance, state) =>
          state.storage.sql
            .exec(
              "SELECT COUNT(*) AS n FROM client_suspensions WHERE client = ?",
              client,
            )
            .one()["n"] as number,
      );
    await restore();
    // Handed the rows as a promotion's copy would be, then discarded.
    await runInDurableObject(directory(), (instance: Directory) =>
      instance["requireSuspensionsAt"]([copy]),
    );
    expect(await held()).toBe(1);
    unwrap(await shardStub(copy).discardCopy());
    await restore();
    expect(await held()).toBe(0);
    await runInDurableObject(directory(), (_instance, state) =>
      state.storage.deleteAlarm(),
    );
    unwrap(await directory().promote(copy));
    expect(await held()).toBe(1);
  });

  it("answer the operator without waiting out a shard that does not answer", async () => {
    await directory().getMap();
    const client = unique("dsus");
    const fanout = await runInDurableObject(
      directory(),
      async (instance: Directory) => {
        // The call stops waiting once every other shard has answered:
        // no clock decides who is late.
        let answered = 0;
        let allAnswered: () => void = () => undefined;
        const others = new Promise<void>((resolve) => {
          allAnswered = resolve;
        });
        instance["suspensionHandGiveUp"] = () => others;
        const real = instance["callShard"];
        instance["callShard"] = ((shard: string, ...rest: unknown[]) =>
          shard === "shard-3"
            ? new Promise<never>(() => undefined)
            : Reflect.apply(real, instance, [shard, ...rest])) as typeof real;
        const hand = instance["handSuspensions"];
        instance["handSuspensions"] = ((...args: unknown[]) =>
          (Reflect.apply(hand, instance, args) as ReturnType<typeof hand>).then(
            (answer) => {
              answered += 1;
              if (answered === INITIAL_SHARD_COUNT - 1) {
                // A turn later: the last answer reaches the call first.
                queueMicrotask(allAnswered);
              }
              return answer;
            },
          )) as typeof hand;
        try {
          return await instance.setClientSuspension(suspension(client));
        } finally {
          instance["callShard"] = real;
          instance["handSuspensions"] = hand;
        }
      },
    );
    expect(fanout).toMatchObject({
      shards: INITIAL_SHARD_COUNT,
      reached: INITIAL_SHARD_COUNT - 1,
      pending: 1,
    });
    expect(await refuses("shard-0", client)).toBe(true);
  });

  it("ask a copy what it holds just before it takes over", async () => {
    await directory().getMap();
    await directory().setClientSuspension(suspension(unique("dsus")));
    const source = "shard-2";
    const copy = `${source}-asked-${unique("c")}`;
    const { currentLsn } = await shardStub(source).flushLog();
    unwrap(await shardStub(copy).restoreFrom(source, { lsn: currentLsn }));
    await runInDurableObject(directory(), (_instance, state) =>
      state.storage.deleteAlarm(),
    );
    // What the promotion asks of the copy, in order. A copy can be
    // discarded and restored as planned while a promotion runs (before
    // any copy took over): only an ask at the takeover is sure to see it.
    const seen = await runInDurableObject(
      directory(),
      async (instance: Directory) => {
        const events: string[] = [];
        const require = instance["requireSuspensionsAt"];
        const shard = instance["shard"];
        instance["requireSuspensionsAt"] = ((
          shards: readonly string[],
          ask?: boolean,
        ) => {
          if (shards.includes(copy)) {
            events.push(ask === true ? "ask" : "noted");
          }
          return Reflect.apply(require, instance, [shards, ask]);
        }) as typeof require;
        instance["shard"] = ((name: string) => {
          const stub = Reflect.apply(shard, instance, [name]) as ReturnType<
            typeof shard
          >;
          if (name !== copy) {
            return stub;
          }
          return new Proxy(stub, {
            get(target, property) {
              if (property === "promoteCopy") {
                events.push("takeover");
              }
              return Reflect.get(target, property) as unknown;
            },
          });
        }) as typeof shard;
        try {
          unwrap(await instance.promote(copy));
        } finally {
          instance["requireSuspensionsAt"] = require;
          instance["shard"] = shard;
        }
        return events;
      },
    );
    const takeover = seen.indexOf("takeover");
    expect(takeover).toBeGreaterThan(0);
    expect(seen[takeover - 1]).toBe("ask");
  });
});
