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
// Ways around it (found in review): an alias, a literal holding it, and
// other ways to enumerate or copy it.
export function badIndirect(env: Record<string, string>, ctx: Ctx) {
  const e = env;
  log("info", "env", { e });
  const serialized = JSON.stringify([ctx.env]);
  log("info", "nested", { outer: { inner: { env } } });
  const names = Reflect.ownKeys(env);
  const clone = structuredClone(ctx.env);
  const own = Object.getOwnPropertyNames(e);
  return [serialized, names, clone, own];
}
export function goodIndirect(ctx: Ctx) {
  const id = ctx.requestId;
  log("info", "request", { outer: { id } });
  return JSON.stringify([id, { at: 1 }]);
}
// Ways around the names (found in review): any name declared an Env, a
// Request or Headers, and enumerated with for...in or for...of.
export function badTyped(environment: Env, r: Request) {
  const all = JSON.stringify(environment);
  const fromHeaders = Object.fromEntries(r.headers);
  const names: string[] = [];
  for (const name in environment) {
    names.push(name);
  }
  for (const [name] of r.headers) {
    names.push(name);
  }
  return [all, fromHeaders, names];
}
export function goodTyped(environment: Env, r: Request) {
  return [environment.REGION, r.headers.get("if-match"), r.method];
}
interface Env {
  REGION: string;
}
