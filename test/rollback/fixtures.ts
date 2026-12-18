/**
 * Migrations of a pretend next release, played on a snapshot's shards
 * (snapshot.ts `Mutation`): one that only expands, which the release
 * before must serve, and three that contract in the same release, which
 * it cannot. test/rollback/contract.test.ts checks that the check tells
 * them apart; `scripts/rollback-check.mjs --self-test` plays one across
 * two runs, as the check across releases does.
 */
import type { Mutation } from "./snapshot";

/** A migration of the next release, on every shard. */
function onShards(statements: readonly string[]): Mutation {
  return (dump) =>
    dump.binding === "SHARD"
      ? [
          ...statements,
          "INSERT INTO schema_version (version, name, applied_at) SELECT MAX(version) + 1, 'next release', 0 FROM schema_version",
        ]
      : [];
}

export const EXPANDS: Mutation = onShards([
  "ALTER TABLE kv_versions ADD COLUMN note TEXT",
  "CREATE TABLE next_feature (id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
  "CREATE INDEX kv_versions_by_note ON kv_versions (note)",
]);

/** Contract violations: each breaks the release before. */
export const CONTRACTS: Readonly<Record<string, Mutation>> = {
  "rename-column": onShards([
    "ALTER TABLE kv_versions RENAME COLUMN value TO body",
  ]),
  "drop-column": onShards([
    "ALTER TABLE backup_state DROP COLUMN snapshot_lsn",
  ]),
  "drop-table": onShards(["DROP TABLE kv_commits"]),
};
