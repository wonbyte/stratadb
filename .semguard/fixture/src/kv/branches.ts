// Examples for .semguard/rules/branch-tables-confined.dl: a function
// named bad... is caught, one named good... is not. This file stands for
// src/kv/branches.ts, the one module that writes the branch tables.

declare const sql: { exec(query: string, ...values: unknown[]): unknown };

export function goodBranchWrites(id: string, key: string) {
  sql.exec("SELECT value FROM kv_versions WHERE key = ?", key);
  sql.exec(
    `INSERT INTO kv_branch_keys (branch, key, value) VALUES (?, ?, ?)
     ON CONFLICT (branch, key) DO UPDATE SET value = excluded.value`,
    id,
    key,
    "v",
  );
  sql.exec("UPDATE kv_branches SET seq = seq + 1 WHERE id = ?", id);
  sql.exec("DELETE FROM kv_branch_keys WHERE branch = ?", id);
}

// The branch module writing the base.
export function badBranchLeaks(key: string) {
  sql.exec("INSERT INTO kv_versions (key, seq, value) VALUES (?, 1, 'v')", key);
  sql.exec("UPDATE kv_slots SET seq = seq + 1 WHERE slot = 1");
  sql.exec("DELETE FROM kv_commits WHERE slot = 1");
}

// The branch module writing the base, by a quoted name.
export function badQuotedLeak(key: string) {
  sql.exec('DELETE FROM "kv_versions" WHERE key = ?', key);
}
