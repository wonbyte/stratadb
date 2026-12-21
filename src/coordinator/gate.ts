/**
 * The client's gate (src/budget/gate.ts) for the writes the coordinator
 * makes on a client's behalf: a change set's apply (changesets.ts) and a
 * saga's step (sagas.ts). Each takes a ticket at the gate before it
 * writes, and gives it back with the outcome, as a request of the client
 * does on the Worker's exact path (src/worker/gate.ts).
 */

import { storedConfig } from "../core/config";
import {
  credentialLapse,
  parseRecordedCredential,
  type CredentialLapse,
} from "../core/credentials";
import { errorFields, log, logRef } from "../core/log";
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

/**
 * Where a recorded credential stands, for an engine about to act on it
 * later (a saga's step, a change set's apply): null when it stands, why
 * not when it lapsed (a deleted client, a revoked token or grant, a
 * rotated secret), "oauth_off" while OAuth is off for a credential that
 * came through an OAuth grant and has not lapsed (the switch refuses, and
 * revokes nothing: a saga waits, a change set's apply is refused), and
 * "unknown" when its records cannot be read (the act waits: it is never
 * taken on a credential that may have been revoked).
 * One check for both engines, so a lapse one of them sees the other sees
 * too (THREAT-MODEL.md I51, I75).
 */
export type CredentialStanding = CredentialLapse | "oauth_off" | "unknown";

/** What a credential's check is made for. */
export interface CheckedFor {
  readonly kind: "saga" | "changeset";
  readonly id: string;
}

/**
 * The standing of `client`'s credential recorded as `recorded` (the JSON
 * the engine stored). `clientOnly` checks only that the client record is
 * the one it was: what a saga's compensation, which undoes, needs. A
 * lapse is looked for first: one is for good, OAuth being off is not, so
 * what a revoked grant started ends as revoked, OAuth off or on.
 * `about` is what the credential started, for the log of a check that
 * failed.
 */
export async function credentialStanding(
  env: Cloudflare.Env,
  client: string,
  recorded: string,
  clientOnly: boolean,
  about: CheckedFor,
): Promise<CredentialStanding> {
  try {
    const credential = parseRecordedCredential(recorded);
    const lapse = await credentialLapse(
      env,
      client,
      credential,
      Date.now(),
      clientOnly,
      () => liveGrantIds(env, client),
    );
    if (lapse !== null || clientOnly || credential.grantId === null) {
      return lapse;
    }
    // An OAuth grant's requests are refused while OAuth is off, so
    // nothing it started acts either. Read as stored, never the fallback
    // a KV outage gives, which would read as off.
    return (await storedConfig(env)).oauthEnabled ? null : "oauth_off";
  } catch (error) {
    if (about.kind === "saga") {
      log("warn", "credential not checked", {
        sagaRef: logRef(about.id),
        ...errorFields(error),
      });
    } else {
      log("warn", "credential not checked", {
        changesetRef: logRef(about.id),
        ...errorFields(error),
      });
    }
    return "unknown";
  }
}
