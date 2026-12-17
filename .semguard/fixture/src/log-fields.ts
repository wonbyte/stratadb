// Examples for .semguard/rules/log-fields-flat.dl: a function named
// bad... is caught, one named good... is not.

import { errorFields, errorNameFields, log, logRef } from "./core/log";
import * as L from "./core/log";
import { log as emit } from "./core/log";

const SAFE_LABEL = "label";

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
  try {
    log("info", "x");
  } catch (caughtError) {
    log("warn", "failed", { requestId: "r", ...errorFields(caughtError) });
  }
  void Promise.reject(error).catch((failure: unknown) =>
    log("warn", "failed", errorFields(failure)),
  );
}
export function goodException(report: { rows: number; lsn: number }) {
  log("info", "restored", {
    // semguard: -log-fields-flat -- a report of counts, as src/shard/shard.ts logs one
    ...report,
  });
}

interface TxnRecord {
  state: TxnState;
  requestId: string;
  transfer: { fromAccount: string; transferId: string };
}
// Ways around it (found in review): log renamed on import, a record's
// member that is not one of its identifiers, an UPPER_CASE name that is
// not a module's literal, a flat type over `any`, a `let`, errorFields of
// a parameter that was never caught.
export function badBypasses(
  v: string,
  record: TxnRecord,
  text: string,
  error: unknown,
) {
  emit("info", "x", { data: v });
  log("info", "x", { outcome: record.transfer });
  const LOCAL_DATA = v;
  log("info", "x", { data: LOCAL_DATA });
  const parsed: number = JSON.parse(text);
  log("info", "x", { parsed });
  let later: number = 1;
  later = parsed;
  log("info", "x", { later });
  log("warn", "x", errorFields(error));
}
export function goodBypasses(record: TxnRecord) {
  log("info", "x", {
    state: record.state,
    requestId: record.requestId,
    label: SAFE_LABEL,
  });
}
