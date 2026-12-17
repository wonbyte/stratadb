// The shard calls the examples make, as src/cluster/router.ts.

export declare function callOwner(
  env: object,
  keys: string[],
  call: (shard: { getValue(k: string): string }) => string,
): Promise<string>;
export declare function callSharedOwner(
  env: object,
  keys: string[],
  call: (shard: { transfer(id: string): string }) => string,
): Promise<string>;

// Examples for .semguard/rules/keys-compared-in-sqlite-order.dl: a
// function named bad... is caught, one named good... is not.
declare const page: { next: string | null; count: number };
export function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
export function badOrder(key: string, after: string, upTo: string) {
  return key > after && key <= upTo && page.next! < key;
}
export function goodOrder(key: string, after: number, limit: number) {
  return compareKeys(key, "b") > 0 && after < 0 && after <= limit;
}
// Found in review: other orders of strings.
export function badOtherOrders(scan: { after: string; prefix: string }) {
  return [
    String(scan.after) >= String(scan.prefix),
    scan.after.localeCompare(scan.prefix) >= 0,
    [scan.prefix, scan.after].sort()[0] === scan.prefix,
    [scan.prefix, scan.after].toSorted(),
  ];
}
export function goodOtherOrders(keys: string[], shards: string[]) {
  const sorted = [...keys].sort(compareKeys);
  // semguard: -keys-compared-in-sqlite-order -- shard names are ASCII
  const names = [...shards].sort();
  return [sorted, names];
}

// Examples for .semguard/rules/data-routes-reach-objects-via-router.dl:
// the router takes its stubs from the residency helpers.
declare function shardStub(env: object, name: string): object;
export function goodStubFromHelper(env: object, name: string) {
  return shardStub(env, name);
}
