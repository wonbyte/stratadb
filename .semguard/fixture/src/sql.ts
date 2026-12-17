// Examples for .semguard/rules/sql-text-from-constants.dl: a function
// named bad... is caught, one named good... is not.

declare const sql: { exec(query: string, ...values: unknown[]): unknown };
import { placeholders } from "./backup/changelog";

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
// Ways around it (found in review): an UPPER_CASE name set from data, a
// spec made from what a caller passed, another name for the storage, and
// `exec` taken off its receiver.
export function badSqlNames(
  table: string,
  input: string,
  db: { sql: SqlStorage },
  storage: SqlStorage,
) {
  const WHERE = input;
  sql.exec(`SELECT * FROM kv WHERE ${WHERE}`);
  const spec = { name: table, columns: [input], primaryKey: [input] };
  sql.exec(`SELECT * FROM ${spec.name}`);
  const s = db.sql;
  s.exec(`SELECT ${input}`);
  storage.exec(`SELECT ${input}`);
  const exec = sql.exec.bind(sql);
  return exec(`SELECT ${input}`);
}
const WHERE_KEY = "WHERE key = ?";
export function goodSqlNames(db: { sql: SqlStorage }, key: string) {
  const s = db.sql;
  s.exec(`SELECT value FROM kv ${WHERE_KEY}`, key);
}
interface SqlStorage {
  exec(query: string, ...values: unknown[]): unknown;
}
// Ways around placeholders (found in review): one of another module, or
// of something that is not a count.
function placeholdersOf(text: string): string {
  return text;
}
export function badReceiver(s: { exec(q: string): unknown }, v: string) {
  s.exec(`SELECT * FROM t WHERE k = '${v}'`);
}
export function badPlaceholders(values: string[], text: string) {
  sql.exec(`SELECT * FROM kv WHERE key IN (${placeholders(Number(text))})`);
  sql.exec(`SELECT * FROM kv WHERE key IN (${placeholdersOf(text)})`);
}
export function goodPlaceholders(values: string[], count: number) {
  sql.exec(`SELECT * FROM kv WHERE key IN (${placeholders(values.length)})`);
  sql.exec(`SELECT * FROM kv WHERE key IN (${placeholders(count)})`);
}
// More ways around it (found in review): a spec handed in as a
// parameter, a `.map` callback that returns data or is not written in
// place, an `exec` on a receiver of any other name, and `exec`
// destructured off its receiver.
const KEY_PATTERN = /^k(\d+)$/;
export function badSqlMore(
  spec: { name: string },
  input: string,
  anything: { exec(q: string): unknown },
) {
  sql.exec(`SELECT * FROM ${spec.name}`);
  anything.exec(`SELECT ${input}`);
  const { exec } = sql;
  const { exec: run } = sql;
  return [exec, run];
}
export function badSqlMap(input: string, format: (c: string) => string) {
  sql.exec(`SELECT ${spec.columns.map(() => input).join(", ")} FROM kv`);
  sql.exec(`SELECT ${spec.columns.map(format).join(", ")} FROM kv`);
}
export function goodSqlMore(input: string) {
  const pattern = new RegExp("^k");
  return [KEY_PATTERN.exec(input), pattern.exec(input), /k/.exec(input)];
}
