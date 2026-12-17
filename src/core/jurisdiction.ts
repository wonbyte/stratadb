/**
 * The `JURISDICTION` setting: the jurisdictions a deployment may choose
 * and how the var is read. A leaf module (it imports only errors.ts), so
 * that the export (export.ts) and the routes can read the setting
 * without importing residency.ts, which takes the Durable Object stubs.
 * What the setting does is in residency.ts.
 */

import { DomainError } from "./errors";

/**
 * The jurisdictions a deployment may choose: those Durable Objects
 * document (docs: Durable Objects, "Data location"). The Workers types
 * also name `fedramp-high`, which the documentation does not list for
 * Durable Objects, so it is not offered.
 */
export const JURISDICTIONS = [
  "eu",
  "us",
  "fedramp",
] as const satisfies readonly DurableObjectJurisdiction[];

/** A jurisdiction a deployment may choose. */
export type Jurisdiction = (typeof JURISDICTIONS)[number];

/**
 * Interprets the `JURISDICTION` var: null for none (absent or empty).
 * @throws DomainError `misconfigured` for any other value. The value is
 *   not quoted: the reason is sent to clients.
 */
export function parseJurisdiction(raw: unknown): Jurisdiction | null {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  for (const jurisdiction of JURISDICTIONS) {
    if (raw === jurisdiction) {
      return jurisdiction;
    }
  }
  throw new DomainError(
    "misconfigured",
    `the JURISDICTION setting is invalid: it must be empty or one of ${JURISDICTIONS.join(", ")}`,
  );
}

/**
 * The deployment's jurisdiction, or null for none.
 * @throws DomainError `misconfigured` when `JURISDICTION` is invalid.
 */
export function jurisdictionOf(env: Cloudflare.Env): Jurisdiction | null {
  return parseJurisdiction(env.JURISDICTION);
}
