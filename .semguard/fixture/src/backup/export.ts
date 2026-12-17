// Examples for .semguard/rules/export-sink-confined.dl (the sink's send)
// and export-cursor-writers.dl: a function named bad... is caught, one
// named good... (or exportBatch, the one sender) is not.

export interface ExportSink {
  send(records: string[]): Promise<void>;
}

declare const sql: { exec(query: string, ...args: unknown[]): unknown };

export async function exportBatch(
  sink: ExportSink,
  records: string[],
  commit: (step: () => void) => void = (step) => step(),
): Promise<void> {
  await sink.send(records);
  commit(() =>
    sql.exec("UPDATE export_state SET exported_lsn = MAX(exported_lsn, ?)", 1),
  );
  // Caught (no-await-in-transactionSync): `commit` runs its step in one
  // transaction, and this one waits in it. Found in review.
  commit(async () => {
    await Promise.resolve();
  });
}
export async function badSend(sink: ExportSink): Promise<void> {
  await sink.send(["record"]);
}
export function badSendTaken(sink: ExportSink) {
  return sink.send.bind(sink);
}
export function badSendDestructured(sink: ExportSink) {
  const { send } = sink;
  return send;
}
export function goodCursorWrites(): void {
  sql.exec(
    `CREATE TABLE export_state (
       id INTEGER PRIMARY KEY, exported_lsn INTEGER NOT NULL)`,
  );
  sql.exec("INSERT INTO export_state (id, exported_lsn) VALUES (1, 0)");
  sql.exec("DELETE FROM export_state");
  sql.exec("CREATE TABLE export_imports (from_lsn INTEGER PRIMARY KEY)");
  sql.exec("UPDATE export_imports SET to_lsn = ? WHERE to_lsn = ?", 2, 1);
}
