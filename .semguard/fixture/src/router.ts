// The shard calls the examples make, as src/router.ts.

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
