// Examples for .semguard/rules/sql-text-from-constants.dl: a function
// named bad... is caught, one named good... is not.

declare const sql: { exec(query: string, ...values: unknown[]): unknown };
declare function placeholders(n: number): string;

const COLUMNS = "key, value";
const spec = { name: "kv", columns: ["key", "value"], primaryKey: ["key"] };

export function goodSql(key: string, after: string | null) {
  const where = after === null ? "" : "WHERE key > ?";
  sql.exec("SELECT value FROM kv WHERE key = ?", key);
  sql.exec(`SELECT ${COLUMNS} FROM kv ${where}`, ...(after ? [after] : []));
  sql.exec(
    `INSERT INTO ${spec.name} (${spec.columns.join(", ")}) VALUES (${placeholders(2)})`,
    key,
    "v",
  );
  sql.exec(
    `DELETE FROM ${spec.name} WHERE ${spec.primaryKey.map((c) => `${c} = ?`).join(" AND ")}`,
    key,
  );
}
// SQL text from what a caller passed.
export function badSql(table: string, request: { order: string }, key: string) {
  sql.exec(`SELECT * FROM ${table}`);
  sql.exec(`SELECT * FROM kv ORDER BY ${request.order}`);
  sql.exec("SELECT * FROM kv WHERE key = '" + key + "'");
  let clause = "1 = 1";
  clause = key;
  sql.exec(`SELECT * FROM kv WHERE ${clause}`);
  sql.exec(table);
  sql.exec(`SELECT * FROM kv WHERE key IN (${[key].join(", ")})`);
}
