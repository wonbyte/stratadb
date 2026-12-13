// Examples for .semguard/rules/env-never-whole.dl: a function named
// bad... is caught, one named good... is not.

import { log } from "./log";

interface Ctx {
  env: Record<string, string>;
  request: Request;
  requestId: string;
}

// Found in review: the environment logged or handed on whole.
export function badWhole(env: Record<string, string>, ctx: Ctx) {
  log("info", "env", { all: JSON.stringify(ctx.env) });
  const values = Object.values(ctx.env);
  log("info", "context", { ctx });
  log("info", "request", ctx.request);
  const copy = { ...env };
  const headers = { ...ctx.request.headers };
  const entries = Object.entries(ctx.request.headers);
  return [values, copy, headers, entries, Object.keys(env)];
}
export function goodFields(ctx: Ctx) {
  log("info", "request", { requestId: ctx.requestId });
  return [
    JSON.stringify({ id: ctx.requestId }),
    Object.keys({ a: 1 }),
    ctx.request.headers.get("if-match"),
  ];
}
