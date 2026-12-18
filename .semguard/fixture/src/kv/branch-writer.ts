// Examples for .semguard/rules/branch-tables-confined.dl: a function
// named bad... is caught, one named good... is not.

declare const sql: { exec(query: string, ...values: unknown[]): unknown };

export function goodBranchRead(id: string) {
  sql.exec("SELECT key, value FROM kv_branch_keys WHERE branch = ?", id);
}

// A module other than src/kv/branches.ts writing a branch's rows.
export function badBranchWriter(id: string) {
  sql.exec("INSERT INTO kv_branch_keys (branch, key) VALUES (?, 'k')", id);
  sql.exec("UPDATE kv_branches SET state = 'open' WHERE id = ?", id);
  sql.exec("DELETE FROM kv_branches WHERE id = ?", id);
}
