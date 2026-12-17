// For .semguard/rules/sql-text-from-constants.dl: the one `placeholders`
// whose text is SQL, as src/backup/changelog.ts has it.

export function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

// For .semguard/rules/export-cursor-writers.dl: the log reads the export's
// cursor, which is allowed; it never writes it.
declare const sql: { exec(query: string, ...args: unknown[]): unknown };
export function goodCursorRead(): void {
  sql.exec(
    `DELETE FROM changelog WHERE lsn <= (SELECT exported_lsn FROM export_state)`,
  );
}
export function badCursorWrites(): void {
  sql.exec("UPDATE export_state SET exported_lsn = 0");
  sql.exec(`insert or replace into "export_state" (id) values (1)`);
  sql.exec("DELETE FROM export_state WHERE id = 1");
  sql.exec("DROP TABLE IF EXISTS export_state");
  sql.exec("DELETE FROM export_imports WHERE to_lsn <= 0");
  sql.exec("INSERT INTO export_imports (from_lsn, to_lsn) VALUES (1, 9)");
}
export function badSinkRead(env: Record<string, unknown>): unknown {
  return env["EXPORT"];
}
