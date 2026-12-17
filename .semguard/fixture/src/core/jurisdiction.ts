// Examples for .semguard/rules/objects-in-jurisdiction.dl and
// objects-in-jurisdiction-typed.dl: an id or a stub taken outside
// src/cluster/residency.ts, which would ignore the deployment's jurisdiction. A
// function named bad... is caught, one named good... is not.

interface Env {
  SHARD: DurableObjectNamespace;
  DIRECTORY: DurableObjectNamespace;
  COORDINATOR: { get(id: object): object; jurisdiction(j: string): object };
}

export function badByName(env: Env, name: string) {
  return env.SHARD.getByName(name);
}
export function badId(env: Env) {
  return env.DIRECTORY.idFromName("directory");
}
// Not a DurableObjectNamespace by type: caught by name alone.
export function badGet(env: Env, id: object) {
  return env.COORDINATOR.get(id);
}
export function badJurisdiction(env: Env) {
  return env.COORDINATOR.jurisdiction("us");
}
// Renamed: caught by type alone.
export function badRenamed(
  objects: DurableObjectNamespace,
  id: DurableObjectId,
) {
  return objects.get(id);
}
export function goodOtherGet(cache: Map<string, object>, name: string) {
  return cache.get(name);
}
