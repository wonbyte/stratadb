/**
 * Forward-only schema migrations for a SQLite-backed Durable Object.
 *
 * Why this runs synchronously in the constructor: the constructor finishes
 * before the object handles its first request, and synchronous SQL cannot be
 * interleaved with other events (the input gate stays closed while
 * synchronous code runs). So every request handler can rely on the schema
 * being current without awaiting anything.
 *
 * Rules:
 *  - Migrations are numbered 1, 2, 3, ... with no gaps.
 *  - A shipped migration is never edited. Fix mistakes with a new migration.
 *  - Each migration must be backward compatible with the previous code
 *    version (expand first, contract in a later deploy), because during a
 *    rollback the old code runs against the new schema.
 */

/** One numbered, immutable schema change. */
export interface Migration {
  /** Position in the sequence, starting at 1. */
  readonly version: number;
  /** Short description, stored for humans inspecting the object. */
  readonly name: string;
  /** SQL statements, run in order inside one transaction. */
  readonly statements: readonly string[];
}

const CREATE_SCHEMA_VERSION_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`;

/** Fails fast on a programming error in the migration list. */
function assertContiguous(migrations: readonly Migration[]): void {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(
        `migration at position ${index} has version ${migration.version}, expected ${index + 1}`,
      );
    }
  });
}

/** Returns the highest applied version, or 0 for a brand-new object. */
function currentVersion(sql: SqlStorage): number {
  const row = sql
    .exec<{
      version: number;
    }>("SELECT COALESCE(MAX(version), 0) AS version FROM schema_version")
    .one();
  return row.version;
}

/**
 * Applies every migration newer than the stored schema version.
 *
 * Each migration and the row recording it commit in one `transactionSync`,
 * so a crash can never leave a half-applied migration or an applied but
 * unrecorded one. Running this again is a no-op, which is what makes it safe
 * to call on every construction (that is, after every eviction).
 *
 * A stored version HIGHER than the newest known migration is accepted
 * silently: that is the rollback case, where old code meets a schema written
 * by newer code, and the expand-then-contract rule guarantees it still works.
 *
 * @returns the schema version after the run.
 */
export function runMigrations(
  storage: DurableObjectStorage,
  migrations: readonly Migration[],
): number {
  assertContiguous(migrations);
  const sql = storage.sql;
  sql.exec(CREATE_SCHEMA_VERSION_TABLE);

  const appliedVersion = currentVersion(sql);
  for (const migration of migrations) {
    if (migration.version <= appliedVersion) {
      continue;
    }
    storage.transactionSync(() => {
      for (const statement of migration.statements) {
        // semguard: -sql-text-from-constants -- a migration's statements are module constants
        sql.exec(statement);
      }
      sql.exec(
        "INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)",
        migration.version,
        migration.name,
        Date.now(),
      );
    });
  }
  return Math.max(appliedVersion, migrations.length);
}
