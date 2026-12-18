// Examples for .semguard/rules/data-routes-call-allowed-rpcs.dl: a
// function named bad... is caught, one named good... is not.

import { coordinatorFor } from "../coordinator/coordinator";
import { callOwner, callSharedOwner } from "../cluster/router";

type AnyShard = Record<string, (...args: unknown[]) => string>;
declare const env: object;
declare function useShard(shard: unknown): string;

// An operator's RPC from a data route, the shard handed on or kept, a
// callback not written in place, and the coordinator used for anything
// but running.
export async function badRpcs(key: string, call: (shard: never) => string) {
  await callOwner(env, [key], (shard) =>
    (shard as unknown as AnyShard).purgeSlot!(key),
  );
  await callSharedOwner(env, [key], (shard) => useShard(shard));
  await callOwner(env, [key], call);
  const coordinator = coordinatorFor(env, key);
  await coordinator.purge(key);
  // A branch discard's reservation, outside src/routes/branches.ts.
  await coordinatorFor(env, key).reserveBranchDiscard(key, "c");
}
export async function goodRpcs(key: string) {
  await callOwner(env, [key], (shard) => shard.getValue(key));
  await callSharedOwner(env, [key], (shard) => shard.transfer(key));
  await coordinatorFor(env, key).run({}, "r");
  await coordinatorFor(env, key).runKv({}, "r");
}
