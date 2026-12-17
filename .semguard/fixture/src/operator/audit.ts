// Examples for .semguard/rules/idempotent-retries.dl with the stubs
// src/cluster/residency.ts makes, as an operator flow does (audit.ts may
// make stubs: data-routes-reach-objects-via-router.dl). Found in review:
// a stub from shardStub, directoryStub or coordinatorStub was not seen.
// A function named bad... is caught, one named good... is not.

interface Stub {
  getValue(key: string): Promise<string>;
  takeSnapshot(): Promise<void>;
  sweepOrphans(): Promise<void>;
}
declare function withRetry<T>(operation: () => Promise<T>): Promise<T>;
declare function shardStub(env: object, name: string): Stub;
declare function directoryStub(env: object): Stub;
declare function coordinatorStub(env: object, name: string): Stub;
declare const env: object;

export async function goodResidencyRetries(name: string) {
  const directory = directoryStub(env);
  await withRetry(() => shardStub(env, name).getValue("k"));
  await withRetry(() => directory.getValue("k"));
  await withRetry(() => coordinatorStub(env, name).getValue("k"));
  // Not retried: called once.
  await shardStub(env, name).takeSnapshot();
  await directory.sweepOrphans();
}
export async function badResidencyRetries(name: string) {
  const directory = directoryStub(env);
  await withRetry(() => shardStub(env, name).takeSnapshot());
  await withRetry(() => directoryStub(env).sweepOrphans());
  await withRetry(() => directory.sweepOrphans());
  await withRetry(() => coordinatorStub(env, name).takeSnapshot());
}
