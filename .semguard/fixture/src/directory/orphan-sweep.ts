// Examples for .semguard/rules/r2-writers.dl: a function named bad... is
// caught, one named good... is not.

declare const env: { BACKUPS: R2Bucket };
export async function badSweep(bucket: R2Bucket, ids: string[]) {
  await bucket.delete(ids.map((id) => `blobs/${id}`));
}
export async function badRouteWrite(name: string, body: string) {
  await env.BACKUPS.put(name, body);
}
export async function goodList(bucket: R2Bucket) {
  const page = await bucket.list({ prefix: "blobs/" });
  return page.objects.length;
}
export function goodMapDelete(names: Map<string, number>) {
  names.delete("unrelated");
}
