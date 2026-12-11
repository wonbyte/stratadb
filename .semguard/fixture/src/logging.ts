// Examples for .semguard/rules/no-logged-secrets.dl: a function named
// bad... is caught, one named good... is not.

import { log } from "./log";

export function bad(request: Request, token: string, key: string) {
  log("info", "signin", { token });
  log("info", "kv read", { requestId: "r", parts: [key] });
  log("warn", "auth", { header: request.headers.get("authorization") });
  const client = request.headers.get("cf-connecting-ip");
  log("warn", "rate limited", { from: client });
  console.error(JSON.stringify({ url: request.url }));
}
export function good(request: Request, result: { value: string }) {
  const client = request.headers.get("cf-connecting-ip");
  log("warn", "rate limited", {
    requestId: "r",
    ...(client === null ? { caller: "svc" } : {}),
    outcome: result.value,
  });
  console.error(JSON.stringify({ message: "x", client: "default" }));
}
