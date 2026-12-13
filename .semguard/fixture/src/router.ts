// The shard calls the examples make, as src/router.ts.

export declare function callOwner(
  env: object,
  keys: string[],
  call: (shard: { getValue(k: string): string }) => string,
): Promise<string>;
