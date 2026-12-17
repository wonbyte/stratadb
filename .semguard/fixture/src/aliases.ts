// Examples for the type-resolved clauses of kv-writers.dl, r2-writers.dl
// and cache-namespace.dl: a binding reached through another name.

export async function badAliasedKv(env: { CONFIG: KVNamespace }) {
  const kv = env.CONFIG;
  await kv.put("client:x", "{}");
}
export async function badAliasedR2(env: { BACKUPS: R2Bucket }) {
  const { BACKUPS: store } = env;
  await store.put("blobs/x", "y");
}
export async function badAliasedCache(cache: Cache) {
  await cache.delete("https://x/y");
}
export async function goodAliasedReads(kv: KVNamespace, store: R2Bucket) {
  return [await kv.get("x"), await store.get("y")];
}
