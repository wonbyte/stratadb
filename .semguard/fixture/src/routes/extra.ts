// More examples for .semguard/rules/data-routes-reach-objects-via-router.dl
// (found in review): a data route the first list did not name, a stub
// taken outside the modules that own the objects, and `env` read by a
// computed name. A function named bad... is caught, one named good... is
// not.

interface Env {
  SHARD: { getByName(name: string): object; idFromName(name: string): object };
}
declare function callOwner(env: Env, keys: string[]): Promise<object>;

export function badNewRoute(env: Env, name: string) {
  return env.SHARD.idFromName(name);
}
export function badComputed(env: Env, binding: string) {
  return (env as unknown as Record<string, unknown>)[binding];
}
export function goodNewRoute(env: Env, key: string) {
  return callOwner(env, [key]);
}
// Ways around it (found in review): a binding destructured out of env,
// and env read with Reflect.get through a local.
export function badDestructured(ctx: { env: Env }) {
  const { SHARD: s } = ctx.env;
  return s;
}
export function badReflect(ctx: { env: Env }) {
  const e = ctx.env;
  return Reflect.get(e, "SH" + "ARD");
}
// A stub from the residency helpers, in a data route: still a way around
// the router.
declare function shardStub(env: Env, name: string): object;
export function badHelperInRoute(env: Env, name: string) {
  return shardStub(env, name);
}
// For .semguard/rules/mcp-reaches-data-routes-only.dl: the data routing
// called from another route module, around the guards' order.
import { handleData } from "./data";
export function badDataElsewhere(ctx: object) {
  return handleData(ctx);
}

// admin-token-routes: a route module new to the project is a data route
// (caught), like any but admin.ts and backup.ts.
declare const directory: { promote(name: string): Promise<void> };
export async function badOperatorCall(name: string) {
  return directory.promote(name);
}
