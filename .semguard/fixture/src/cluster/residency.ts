// Allowed examples for .semguard/rules/objects-in-jurisdiction.dl and
// objects-in-jurisdiction-typed.dl, as src/cluster/residency.ts: the one module
// that takes ids and stubs, in the configured jurisdiction.

interface Env {
  JURISDICTION: string;
  SHARD: DurableObjectNamespace;
}

export function goodScoped(env: Env, name: string) {
  const namespace =
    env.JURISDICTION === "" ? env.SHARD : env.SHARD.jurisdiction("eu");
  return namespace.getByName(name);
}
export function goodById(env: Env, id: DurableObjectId) {
  return env.SHARD.get(id);
}
