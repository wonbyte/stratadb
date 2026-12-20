/**
 * The client's gate (src/budget/gate.ts) for the writes the coordinator
 * makes on a client's behalf: a change set's apply (changesets.ts) and a
 * saga's step (sagas.ts). Each takes a ticket at the gate before it
 * writes, and gives it back with the outcome, as a request of the client
 * does on the Worker's exact path (src/worker/gate.ts).
 */

import { errorFields, log } from "../core/log";
import { withRetry } from "../core/retry";
import { budgetStub } from "../cluster/residency";
import { isObject } from "../core/validation";

/**
 * What a proposer's activity entry records of an apply: the fields of
 * src/budget/gate.ts `ActivityFacts` (named here, since this folder comes
 * before the Budget's).
 */
export interface GateFacts {
  readonly route: string;
  readonly method: string;
  readonly requestId: string;
  readonly clientRequestId: string | null;
  readonly idempotencyKeyRef: string | null;
  readonly auth: string;
  readonly tokenId: string | null;
  readonly grantId: string | null;
  readonly keys: number | null;
}

/**
 * The clients with no gate: "default" (API_TOKEN) and "admin" (as
 * src/worker/clients.ts names them; this folder comes before it).
 */
export const UNGATED_CLIENTS: ReadonlySet<string> = new Set([
  "default",
  "admin",
]);

/**
 * Admits a write made on a client's behalf at its gate (src/budget/gate.ts
 * `gateAdmit`, the exact path's admission, counting no write budget): its
 * ticket, "suspended", or null for a client with no gate
 * (`UNGATED_CLIENTS`). Sent once, not retried: an admission takes a
 * ticket. Change sets' applies and sagas' steps (sagas.ts) take one.
 * @throws when the gate cannot be reached (the outcome is unknown).
 */
export async function admitAtGate(
  env: Cloudflare.Env,
  client: string,
  facts: GateFacts,
): Promise<number | "suspended" | null> {
  if (UNGATED_CLIENTS.has(client)) {
    return null;
  }
  const admission = await budgetStub(env, client).gateAdmit({
    facts,
    writeLimit: null,
    client,
  });
  return admission.admitted ? admission.ticket : "suspended";
}

/** Gives a ticket back with the outcome. Never throws. */
export async function finishAtGate(
  env: Cloudflare.Env,
  client: string,
  ticket: number,
  outcome: { status: number; error: string | null },
): Promise<void> {
  try {
    const stub = budgetStub(env, client);
    await withRetry(() => stub.gateFinish(ticket, outcome));
  } catch (error) {
    // The ticket lapses into an unknown outcome (src/budget/gate.ts).
    log("warn", "activity entry not recorded", errorFields(error));
  }
}

/**
 * The ids of `client`'s live OAuth grants, from its Budget object: what
 * `credentialLapse` (src/core/credentials.ts) checks a recorded grant
 * against, for a saga's step and a change set's apply alike.
 * @throws when the Budget object cannot be reached.
 */
export async function liveGrantIds(
  env: Cloudflare.Env,
  client: string,
): Promise<readonly string[]> {
  const grants = await withRetry(() => budgetStub(env, client).oauthGrants());
  return grants.flatMap((grant) => {
    const parsed: unknown = JSON.parse(grant.record);
    return isObject(parsed) && typeof parsed["id"] === "string"
      ? [parsed["id"]]
      : [];
  });
}
