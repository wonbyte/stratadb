import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runMigrations, type Migration } from "../src/migrations";
import { SHARD_MIGRATIONS, type Shard } from "../src/shard";
import { freshShard } from "./helpers";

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
