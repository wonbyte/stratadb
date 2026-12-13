// Examples for .semguard/rules/log-fields-flat.dl: a function named
// bad... is caught, one named good... is not.

import { log, logRef } from "./log";

declare function errorFields(error: unknown): object;

interface Move {
  slot: number;
  id: string;
  cursor: { key: string; pk: string | null };
}
interface Scope {
  keys: string[] | null;
  ledger: string;
}

// Found in review: an object spread or logged whole, an idempotency key
// under another name, a scope's prefixes.
export function badFields(
  move: Move,
  commit: { idempotencyKey: string },
  created: { name: string; scope: Scope },
  error: unknown,
) {
  log("info", "slot move committed", { ...move, version: 2 });
  log("info", "kv commit", { transaction: commit.idempotencyKey });
  log("info", "api client created", { client: "c", scope: created.scope });
  log("info", "move", move);
  log("warn", "failed", { error: String(error) });
}
// Ways around it (found in review): a renamed key, a whole record, a
// destructured id, the values of a record.
export function badRenamed(
  k: string,
  t: { fromAccount: string; amount: number },
) {
  log("info", "read", { name: k });
  log("info", "transfer", { transfer: t });
  const { fromAccount: who } = t;
  log("info", "transfer", { who });
  log("info", "transfer", { ids: Object.values(t) });
}
export function goodFields(
  move: Move,
  commit: { idempotencyKey: string },
  created: { name: string; scope: Scope },
  error: unknown,
  count: number,
) {
  log("info", "slot move committed", {
    slot: move.slot,
    id: move.id,
    version: 2,
  });
  log("info", "kv commit", { txnRef: logRef(commit.idempotencyKey) });
  const keyPrefixes: number = created.scope.keys?.length ?? 0;
  log("info", "api client created", {
    client: created.name,
    ledger: created.scope.ledger,
    keyPrefixes,
    rows: count,
    found: count > 0,
    outcome: count > 0 ? "some" : "none",
  });
  log("warn", "failed", { requestId: "r", ...errorFields(error) });
  log("warn", "failed", errorFields(error));
}
export function goodException(report: { rows: number; lsn: number }) {
  log("info", "restored", {
    // semguard: -log-fields-flat -- a report of counts, as src/shard.ts logs one
    ...report,
  });
}
