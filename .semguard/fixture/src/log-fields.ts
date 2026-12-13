// Examples for .semguard/rules/log-fields-flat.dl: a function named
// bad... is caught, one named good... is not.

import { log, logRef } from "./log";
import * as L from "./log";

declare function errorFields(error: unknown): object;
declare function errorNameFields(error: unknown): object;

interface Move {
  slot: number;
  id: string;
  cursor: { key: string; pk: string | null };
}
interface LogMark {
  table: string;
  id: string;
  of: string;
}
type TxnState = "preparing" | "committed";
type Failure = { code: string; reason: string };
type Outcome = { ok: false; error: Failure } | { ok: true; value: number };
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
// Ways around the list of names (found in review): a name on the list
// set to anything at all, a destructured id, an error object.
export function badListed(
  mark: LogMark,
  item: { name: string; state: string },
  result: Outcome,
) {
  log("info", "x", { id: mark.id, table: mark.table });
  log("info", "x", { source: mark.of, state: item.name });
  const { id } = mark;
  log("info", "x", { id });
  if (!result.ok) {
    log("warn", "x", { failure: result.error, outcome: result.error });
    const f = result.error;
    log("warn", "x", { state: f });
  }
  const n: number = mark.id as unknown as number;
  log("info", "x", { n });
}
// The message and errorFields' argument carry data; log taken as a value.
export function badCalls(v: string) {
  log("info", `read ${v}`, {});
  log("warn", "x", errorFields(v));
  log("warn", "x", { ...errorFields(new Error(`missing ${v}`)) });
  log("warn", "x", errorNameFields(v));
  const l = log;
  l("info", "x", { data: v });
  log.call(null, "info", "x", { data: v });
  const args = ["info", "x", { data: v }] as const;
  log(...args);
  L.log("info", "x", { data: v });
  Reflect.apply(log, null, ["info", "x", { data: v }]);
}
export function goodCalls(
  phase: "prepare" | "commit",
  state: TxnState,
  failure: Failure,
  requestId: string,
  shards: number[],
) {
  log("info", `transfer ${phase}`, {
    requestId,
    decision: state,
    failure: failure.code,
    slots: shards,
  });
  try {
    log("info", "x");
  } catch (caughtError) {
    log("warn", "x", errorFields(caughtError));
    log("warn", "x", errorNameFields(caughtError));
  }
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
    moveId: move.id,
    version: 2,
  });
  log("info", "kv commit", { txnRef: logRef(commit.idempotencyKey) });
  const keyPrefixes: number = created.scope.keys?.length ?? 0;
  const client: string = created.name;
  const ledger: "read" | "write" =
    created.scope.ledger === "read" ? "read" : "write";
  log("info", "api client created", {
    client,
    ledger,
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
