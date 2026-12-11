// Examples for .semguard/rules/authenticated-routes.dl, kv-writers.dl
// and worker-holds-no-storage.dl: a function named bad... is caught, one
// named good... is not.

import { handleKv } from "./routes-kv";

declare const env: {
  CONFIG: { put(k: string, v: string): Promise<void> };
  SHARD_MAP: { delete(k: string): Promise<void> };
};
export function badHandler(request: Request) {
  return handleKv(request, "k");
}
export async function badConfigWrite(name: string) {
  await env.CONFIG.put(`client:${name}`, "{}");
  await env.SHARD_MAP.delete("map");
}
export function goodStorage(ctx: { storage: { sql: object } }) {
  return ctx.storage.sql;
}
