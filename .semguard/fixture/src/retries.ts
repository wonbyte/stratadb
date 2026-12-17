// Examples for .semguard/rules/idempotent-retries.dl: a function named
// bad... is caught, one named good... is not.

import { callOwner } from "./cluster/router";

interface Stub {
  getValue(key: string): Promise<string>;
  takeSnapshot(): Promise<void>;
  restoreFrom(from: string): Promise<void>;
}
declare function withRetry<T>(operation: () => Promise<T>): Promise<T>;
declare function shard(name: string): Stub;
declare const env: { SHARD: { getByName(name: string): Stub } };

export async function goodRetries(name: string) {
  const stub = shard(name);
  await withRetry(() => stub.getValue("k"));
  await withRetry(async () => await env.SHARD.getByName(name).getValue("k"));
  await callOwner({}, ["k"], (owner) => owner.getValue("k"));
  // Not retried: called once.
  await shard(name).takeSnapshot();
}
export async function badRetries(name: string) {
  const stub = shard(name);
  await withRetry(() => stub.takeSnapshot());
  await withRetry(async () => await env.SHARD.getByName(name).restoreFrom("x"));
}
