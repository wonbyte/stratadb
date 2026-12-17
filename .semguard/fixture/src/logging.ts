// Examples for .semguard/rules/no-logged-secrets.dl: a function named
// bad... is caught, one named good... is not. Every `console` call here
// is caught by console-only-in-log, which allows it only in src/core/log.ts.

import { log, logRef, logRefs } from "./core/log";

const BLOB_KEY_PREFIX = "blobs/";

export function bad(request: Request, token: string, key: string) {
  log("info", "signin", { token });
  log("info", "kv read", { requestId: "r", parts: [key] });
  log("warn", "auth", { header: request.headers.get("authorization") });
  const client = request.headers.get("cf-connecting-ip");
  log("warn", "rate limited", { from: client });
  console.error(JSON.stringify({ url: request.url }));
}
// A header named by a template without substitutions (found in review).
export function badTemplateHeader(request: Request) {
  log("warn", "auth", { sent: request.headers.get(`authorization`) });
}
export function badPaths(path: string, prefix: string, cursor: string) {
  log("info", "admin request", { path });
  log("info", "list", { prefix, after: cursor });
}
export function good(request: Request, result: { value: string }) {
  const client = request.headers.get("cf-connecting-ip");
  log("warn", "rate limited", {
    requestId: "r",
    ...(client === null ? { caller: "svc" } : {}),
    outcome: result.value === "" ? "empty" : "some",
  });
  console.error(JSON.stringify({ message: "x", client: "default" }));
  log("info", "sweep", { prefix: BLOB_KEY_PREFIX, path: "/admin/config" });
}
export function goodException(path: string) {
  // semguard: -no-logged-secrets -- an operator's path, as src/index.ts logs it
  log("info", "admin request", { path });
}
export function badCarried(url: URL, request: Request, key: string) {
  const where = url.pathname;
  log("info", "read", { where });
  const data = { key };
  log("info", "read", data);
  const header = "authorization";
  log("warn", "auth", { sent: request.headers.get(header) });
  const message = `read ${key}`;
  log("info", message);
  log("info", `read ${key}`);
}
export function goodCarried(url: URL, key: string) {
  const ctx = { url, requestId: "r" };
  const requestId: string = ctx.requestId;
  log("info", "read", { requestId });
  const found = key.length > 0;
  log("info", "read", { found });
}
export function badAccountIds(
  transfer: { transferId: string; fromAccount: string },
  transferId: string,
  lost: { accountId: string }[],
) {
  log("info", "transfer finished", { transferId });
  log("info", "transfer decided", { transferId: transfer.transferId });
  log("error", "leg lost", { lostLegs: lost.map((leg) => leg.accountId) });
  log("info", "transfer", { id: transfer.fromAccount });
  log("info", "transfer", { ids: [transferId] });
}
export function goodAccountIds(
  transfer: { transferId: string },
  lost: { accountId: string }[],
) {
  log("info", "transfer decided", {
    transferRef: logRef(transfer.transferId),
    lostLegs: logRefs(lost.map((leg) => leg.accountId)),
  });
}
export function badTxnIds(part: { txnId: string }, txnId: string) {
  log("info", "transaction part prepared", { txnId: part.txnId });
  log("warn", "transaction recovery attempt failed", { txnId });
}
export function goodTxnIds(part: { txnId: string }) {
  log("info", "transaction part prepared", { txnRef: logRef(part.txnId) });
}
// Found in review: a move's cursor, a slot-move row key and an
// idempotency key, logged raw.
export function badCursors(
  move: { cursor: string; pk: string },
  commit: { idempotencyKey: string },
  transactionId: string,
) {
  log("info", "move", { at: move.cursor, row: move.pk });
  log("info", "kv commit", { transactionId });
  log("info", "kv commit", { idempotencyKey: commit.idempotencyKey });
}
export function goodIdempotencyKeys(commit: { idempotencyKey: string }) {
  log("info", "kv commit", { txnRef: logRef(commit.idempotencyKey) });
}
