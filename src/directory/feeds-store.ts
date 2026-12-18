/**
 * The Directory's tables of the feed settings (src/backup/feeds.ts): the
 * authoritative copy, and the version each shard was last given. Kept in
 * a file of their own so that store.ts, which runs the migrations, and
 * feeds.ts, which uses them, do not import each other.
 */

/**
 * Expand-only. Code from before them ignores them: it hands no settings
 * to shards, which keep the ones they had.
 */
export const FEEDS_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE feeds (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     config TEXT NOT NULL
   )`,
  `INSERT INTO feeds (id, config)
   VALUES (1, '{"version":0,"search":[],"push":[]}')`,
  `CREATE TABLE feed_synced (
     shard TEXT PRIMARY KEY,
     version INTEGER NOT NULL
   )`,
];
