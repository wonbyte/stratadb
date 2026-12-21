/**
 * What a slot's pages carry (src/shard/slot-data.ts): every column of
 * every table that travels, and who holds a lease or a claim with it. A
 * column added later and left out of the pages fails here.
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Shard } from "../../src/shard/shard";
import type { SlotPage } from "../../src/shard/slot-data";
import { TRACKED_TABLES } from "../../src/shard/slot-moves";
import { slotOf } from "../../src/slots/partition";
import { unwrap } from "../../src/core/errors";
import { runtimeNow } from "../support/clock";
import {
  autoKey,
  copySlot,
  freshShard,
  moveSlot,
  TEST_MOVE,
  unassignedShard,
  unique,
} from "../support/helpers";

type ShardStub = DurableObjectStub<Shard>;
type Row = Record<string, SqlStorageValue>;

const TAG = "{columns}";
const SLOT = slotOf(TAG);

/** A branch and its keys travel too, on pages of their own. */
const TABLES = [...TRACKED_TABLES, "kv_branches", "kv_branch_keys"];

/** Values some columns must have; any other gets one of its type. */
const FIXED: Row = {
  slot: SLOT,
  key: `${TAG}:k`,
  name: `${TAG}:k`,
  queue: `${TAG}:k`,
  prefix: `${TAG}:`,
  account_id: `${TAG}:k`,
  kind: "system",
  id: 7,
  // Copied only while they stand.
  expires_at: 9_000_000_000_000,
  branch: "br_000000000000000000000001",
  state: "proposing",
  client_id: `c${"0".repeat(32)}`,
};

/** One row of `table` with every column set, none of them null. */
function fullRow(sql: SqlStorage, table: string): Row {
  const columns = sql
    .exec<{ name: string; type: string }>(
      "SELECT name, type FROM pragma_table_info(?)",
      table,
    )
    .toArray();
  expect(columns.length, table).toBeGreaterThan(0);
  const row = Object.fromEntries(
    columns.map(({ name, type }, index): [string, SqlStorageValue] => [
      name,
      FIXED[name] ?? (type === "INTEGER" ? 100 + index : `${name}-value`),
    ]),
  );
  return table === "kv_branches"
    ? { ...row, id: FIXED["branch"] ?? null }
    : row;
}

function rowsOf(shard: ShardStub, table: string): Promise<Row[]> {
  return runInDurableObject(shard, (_instance: Shard, state) =>
    state.storage.sql.exec<Row>(`SELECT * FROM ${table}`).toArray(),
  );
}

/** A shard ready to receive the slot. */
async function importer(): Promise<ShardStub> {
  const shard = unassignedShard();
  unwrap(await shard.beginSlotImport(SLOT, TEST_MOVE));
  return shard;
}

describe("a slot's pages", () => {
  it("carry every column of every table that travels", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const rows = new Map<string, Row>();
    await runInDurableObject(source, (_instance: Shard, state) => {
      const { sql } = state.storage;
      // The rows are there before the move, so the live pass sends them.
      for (const table of TABLES) {
        const row = fullRow(sql, table);
        rows.set(table, row);
        const names = Object.keys(row);
        sql.exec(
          `INSERT INTO ${table} (${names.join(", ")})
           VALUES (${names.map(() => "?").join(", ")})`,
          ...Object.values(row),
        );
      }
    });
    await moveSlot(source, target, SLOT, 2);
    for (const table of TABLES) {
      expect(await rowsOf(target, table), table).toEqual([rows.get(table)]);
    }
  });

  it("keep a lease and a claim their owner's", async () => {
    const source = await freshShard();
    const target = unassignedShard();
    const tag = unique("{own}");
    const [name, queue] = [`${tag}:lock`, `${tag}:jobs`];
    const grant = unwrap(
      await source.acquireLease(
        { name, holder: "a", ttlMs: 60_000 },
        autoKey(),
        "alice",
      ),
    );
    unwrap(
      await source.enqueueItem(
        { queue, value: "1", delayMs: 0, maxAttempts: 5 },
        autoKey(),
        "alice",
      ),
    );
    const [item] = unwrap(
      await source.claimItems(
        { queue, visibilityMs: 60_000, max: 1 },
        autoKey(),
        "alice",
      ),
    );
    const attempts = async (shard: ShardStub, by: string) =>
      [
        await shard.releaseLease(
          { name, fencingToken: grant.token },
          autoKey(),
          by,
        ),
        await shard.ackItem(
          { queue, id: item?.id ?? -1, claimToken: item?.claimToken ?? -1 },
          autoKey(),
          by,
        ),
      ].map((result) => (result.ok ? "ok" : result.error.code));
    expect(await attempts(source, "bob")).toEqual(["forbidden", "forbidden"]);
    await moveSlot(source, target, slotOf(name), 2);
    expect(await attempts(target, "bob")).toEqual(["forbidden", "forbidden"]);
    expect(await attempts(target, "alice")).toEqual(["ok", "ok"]);
  });

  it("are taken from an older source, which names no owner", async () => {
    const source = await freshShard();
    const target = await importer();
    const name = `${TAG}:lock`;
    unwrap(
      await source.acquireLease(
        { name, holder: "a", ttlMs: 60_000 },
        autoKey(),
        "alice",
      ),
    );
    unwrap(await source.beginSlotTracking(SLOT, TEST_MOVE));
    const pages = await copySlot(source, await importer(), SLOT);
    const old: SlotPage = {
      kv: [],
      accounts: [],
      entries: [],
      holds: [],
      commits: [],
      meta: null,
      next: null,
      leases: pages.flatMap(
        (page) =>
          page.leases?.map(({ acquiredBy: _dropped, ...lease }) => lease) ?? [],
      ),
      queueItems: [
        {
          queue: name,
          id: 1,
          value: "v",
          attempts: 1,
          maxAttempts: 5,
          visibleAt: runtimeNow(),
          claimToken: 3,
          dead: 0,
          enqueuedAt: 1,
        },
      ],
    };
    expect(old.leases).toHaveLength(1);
    unwrap(await target.importSlotPage(SLOT, old, TEST_MOVE));
    expect((await rowsOf(target, "leases"))[0]?.["acquired_by"]).toBeNull();
    expect((await rowsOf(target, "queue_items"))[0]?.["claimed_by"]).toBeNull();
  });
});
