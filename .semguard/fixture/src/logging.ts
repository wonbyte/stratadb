// Examples for .semguard/rules/no-logged-secrets.dl: a function named
// bad... is caught, one named good... is not. Every `console` call here
// is caught by console-only-in-log, which allows it only in src/log.ts.

import { log } from "./log";

const BLOB_KEY_PREFIX = "blobs/";

export function bad(request: Request, token: string, key: string) {
  log("info", "signin", { token });
  log("info", "kv read", { requestId: "r", parts: [key] });
  log("warn", "auth", { header: request.headers.get("authorization") });
  const client = request.headers.get("cf-connecting-ip");
  log("warn", "rate limited", { from: client });
  console.error(JSON.stringify({ url: request.url }));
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
    outcome: result.value,
  });
  console.error(JSON.stringify({ message: "x", client: "default" }));
  log("info", "sweep", { prefix: BLOB_KEY_PREFIX, path: "/admin/config" });
}
export function goodException(path: string) {
  // semguard: -no-logged-secrets -- an operator's path, as src/index.ts logs it
  log("info", "admin request", { path });
}
