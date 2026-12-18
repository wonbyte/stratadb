/**
 * The Directory's tables of the clients' suspensions
 * (src/directory/suspensions.ts): the newest version of each client's it
 * was handed, numbered in the order they came (`gen`), and the newest
 * `gen` each shard was given. In a file of their own so that store.ts,
 * which runs the migrations, and suspensions.ts, which uses them, do not
 * import each other.
 */

/**
 * Expand-only. Code from before them ignores them: it hands nothing to
 * shards, which keep what they had (and the Worker's gate stands).
 */
export const SUSPENSIONS_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE client_suspensions (
     client TEXT PRIMARY KEY,
     version INTEGER NOT NULL,
     since INTEGER,
     until INTEGER,
     scope TEXT CHECK (scope IS NULL OR scope IN ('all', 'writes')),
     gen INTEGER NOT NULL
   ) WITHOUT ROWID`,
  "CREATE INDEX client_suspensions_gen ON client_suspensions (gen)",
  `CREATE TABLE suspension_synced (
     shard TEXT PRIMARY KEY,
     gen INTEGER NOT NULL
   ) WITHOUT ROWID`,
];
