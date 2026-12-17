// Examples for the method-value clauses of kv-writers.dl, r2-writers.dl
// and cache-namespace.dl: a write taken off its namespace, bucket or
// cache without a call, which a type-resolved call does not see.

declare const env: { CONFIG: KVNamespace; BACKUPS: R2Bucket };

export function badBoundKv() {
  return env.CONFIG.put.bind(env.CONFIG);
}
export async function badCalledKv(kv: KVNamespace) {
  await kv.delete.call(kv, "client:x");
}
export function badBoundR2(bucket: R2Bucket) {
  return bucket.delete.bind(bucket);
}
export async function badAppliedR2() {
  await Reflect.apply(env.BACKUPS.put, env.BACKUPS, ["x", "y"]);
}
export function badBoundCache(cache: Cache) {
  return cache.put.bind(cache);
}
export async function goodBoundReads(kv: KVNamespace, bucket: R2Bucket) {
  const get = kv.get.bind(kv);
  const list = bucket.list.bind(bucket);
  return [await get("x"), await list({ prefix: "y" })];
}
