// Examples for .semguard/rules/data-routes-call-allowed-rpcs.dl: in
// src/routes/branches.ts, a discard may reserve its proposal's key.

import { coordinatorFor } from "../coordinator/coordinator";

declare const env: object;

export async function goodReservation(key: string) {
  await coordinatorFor(env, key).reserveBranchDiscard(key, "c");
}
