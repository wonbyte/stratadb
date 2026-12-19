// Examples for .semguard/rules/branch-tables-confined.dl (and, at the end,
// branch-keys-record-base-seq.dl): a function named bad... is caught, one
// named good... is not. This file stands for
// src/kv/branches.ts, the one module that writes the branch tables.

declare const sql: { exec(query: string, ...values: unknown[]): unknown };

export function goodBranchWrites(id: string, key: string) {
  sql.exec("SELECT value FROM kv_versions WHERE key = ?", key);
  sql.exec(
    `INSERT INTO kv_branch_keys (branch, key, value, base_seq) VALUES (?, ?, ?, 0)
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

// Examples for .semguard/rules/branch-keys-record-base-seq.dl, too.
export function goodBranchKeyRowWithSeq(id: string, key: string) {
  sql.exec(
    `INSERT INTO kv_branch_keys (branch, key, value, base_version, base_seq)
     VALUES (?, ?, ?, NULL, 7)`,
    id,
    key,
    "v",
  );
}

// A row whose absent key would be checked only from the freeze on.
export function badBranchKeyRowWithoutSeq(id: string, key: string) {
  sql.exec(
    "INSERT INTO kv_branch_keys (branch, key, value) VALUES (?, ?, ?)",
    id,
    key,
    "v",
  );
  sql.exec(
    'INSERT OR REPLACE INTO "kv_branch_keys" (branch, key) VALUES (?, ?)',
    id,
    key,
  );
}
