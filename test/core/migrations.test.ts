import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Coordinator } from "../../src/coordinator/coordinator";
import {
  KV_COMMITTED_MIGRATION,
  KV_COMMITTED_WITHOUT_ROWID_MIGRATION,
} from "../../src/coordinator/kv-commits";
import { runMigrations, type Migration } from "../../src/core/migrations";
import { SHARD_MIGRATIONS } from "../../src/shard/schema";
import type { Shard } from "../../src/shard/shard";
import { freshShard, unique } from "../support/helpers";

function appliedVersions(storage: DurableObjectStorage): number[] {
  return storage.sql
    .exec<{ version: number }>(
      "SELECT version FROM schema_version ORDER BY version",
    )
    .toArray()
    .map((row) => row.version);
}

function tableExists(storage: DurableObjectStorage, name: string): boolean {
  return (
    storage.sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        name,
      )
      .toArray().length > 0
  );
}

const NEXT_VERSION = SHARD_MIGRATIONS.length + 1;

describe("runMigrations", () => {
  it("has applied every shard migration by the time a request runs", async () => {
    await runInDurableObject(await freshShard(), (_instance: Shard, state) => {
      expect(appliedVersions(state.storage)).toEqual(
        SHARD_MIGRATIONS.map((migration) => migration.version),
      );
    });
  });

  it("is a no-op when run again", async () => {
    await runInDurableObject(await freshShard(), (_instance: Shard, state) => {
      const before = appliedVersions(state.storage);
      expect(runMigrations(state.storage, SHARD_MIGRATIONS)).toBe(
        SHARD_MIGRATIONS.length,
      );
      expect(appliedVersions(state.storage)).toEqual(before);
    });
  });

  it("applies only the migrations that are new", async () => {
    await runInDurableObject(await freshShard(), (_instance: Shard, state) => {
      const extended: Migration[] = [
        ...SHARD_MIGRATIONS,
        {
          version: NEXT_VERSION,
          name: "test table",
          statements: ["CREATE TABLE added_later (id INTEGER PRIMARY KEY)"],
        },
      ];
      expect(runMigrations(state.storage, extended)).toBe(NEXT_VERSION);
      expect(tableExists(state.storage, "added_later")).toBe(true);
      expect(appliedVersions(state.storage).at(-1)).toBe(NEXT_VERSION);
    });
  });

  it("rolls back a migration that fails part-way and records nothing", async () => {
    await runInDurableObject(await freshShard(), (_instance: Shard, state) => {
      const broken: Migration[] = [
        ...SHARD_MIGRATIONS,
        {
          version: NEXT_VERSION,
          name: "broken",
          statements: [
            "CREATE TABLE half_done (id INTEGER PRIMARY KEY)",
            "THIS IS NOT SQL",
          ],
        },
      ];
      expect(() => runMigrations(state.storage, broken)).toThrow();
      // The first statement was undone together with the failed one.
      expect(tableExists(state.storage, "half_done")).toBe(false);
      expect(appliedVersions(state.storage)).toHaveLength(
        SHARD_MIGRATIONS.length,
      );
    });
  });

  it("tolerates a schema newer than the code (rollback of a deploy)", async () => {
    await runInDurableObject(await freshShard(), (_instance: Shard, state) => {
      const newer: Migration[] = [
        ...SHARD_MIGRATIONS,
        { version: NEXT_VERSION, name: "from the future", statements: [] },
      ];
      runMigrations(state.storage, newer);
      // Old code, with the shorter list, starts against the newer schema.
      expect(runMigrations(state.storage, SHARD_MIGRATIONS)).toBe(NEXT_VERSION);
    });
  });

  it("rejects a migration list with a gap or wrong order", async () => {
    await runInDurableObject(await freshShard(), (_instance: Shard, state) => {
      const gap: Migration[] = [
        ...SHARD_MIGRATIONS,
        { version: NEXT_VERSION + 1, name: "skips one", statements: [] },
      ];
      expect(() => runMigrations(state.storage, gap)).toThrow(/expected/);
    });
  });
});

describe("coordinator migration 7", () => {
  it("rebuilds kv_committed without a rowid, keeping its rows", async () => {
    // The table as migration 6 made it (its first statement alters kv_txns, made by migration 4).
    const stub = env.COORDINATOR.getByName(unique("migration-7"));
    await runInDurableObject(stub, (_instance: Coordinator, state) => {
      const sql = state.storage.sql;
      // The coordinator migrated on construction: back to before it.
      for (const { name } of sql
        .exec<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table'
             AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`,
        )
        .toArray()) {
        sql.exec(`DROP TABLE "${name}"`);
      }
      sql.exec("CREATE TABLE kv_txns (txn_id TEXT PRIMARY KEY)");
      for (const statement of KV_COMMITTED_MIGRATION) sql.exec(statement);
      sql.exec(
        `INSERT INTO kv_committed (txn_id, attempt, fingerprint, slots, forget_at)
         VALUES ('a', 3, 'fa', '[1, 2]', 100), ('b', 4, 'fb', '[3]', 50)`,
      );
      for (const statement of KV_COMMITTED_WITHOUT_ROWID_MIGRATION) {
        sql.exec(statement);
      }
      expect(
        sql.exec("SELECT * FROM kv_committed ORDER BY txn_id").toArray(),
      ).toEqual([
        {
          txn_id: "a",
          attempt: 3,
          fingerprint: "fa",
          slots: "[1, 2]",
          forget_at: 100,
        },
        {
          txn_id: "b",
          attempt: 4,
          fingerprint: "fb",
          slots: "[3]",
          forget_at: 50,
        },
      ]);
      const objects = sql
        .exec<{ name: string; sql: string }>(
          "SELECT name, sql FROM sqlite_master WHERE tbl_name = 'kv_committed' ORDER BY name",
        )
        .toArray();
      expect(objects.map((object) => object.name)).toEqual([
        "kv_committed",
        "kv_committed_by_forget",
      ]);
      expect(objects[0]?.sql).toContain("WITHOUT ROWID");
    });
  });
});
