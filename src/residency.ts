/**
 * Data residency: the jurisdiction the Durable Objects live in.
 *
 * A deployment may set the `JURISDICTION` var (cloudflare.config.ts) to one of
 * {@link JURISDICTIONS}; empty or absent means none, Cloudflare's default
 * placement. Every Shard, Directory and Coordinator stub is taken here,
 * from the namespace restricted to that jurisdiction, so that no object of
 * the deployment is ever created outside it (semguard
 * `objects-in-jurisdiction`; THREAT-MODEL.md, G10).
 *
 * The same name is a different object in each jurisdiction. Changing the
 * jurisdiction of a deployment that holds data would therefore not move
 * the data: every request would reach new, empty objects, and the
 * Directory would bootstrap a second, empty cluster. So the jurisdiction
 * a deployment first ran with is recorded in Workers KV (CONFIG,
 * {@link RESIDENCY_KV_KEY}), and while the configured one differs every
 * request but /health is refused ({@link requireResidency}). Objects of
 * the earlier jurisdiction keep their alarms, which would otherwise call
 * the new, empty objects: such an object holds its alarm instead
 * ({@link holdIfStranded}), knowing its own jurisdiction from its id.
 *
 * An invalid `JURISDICTION` fails closed: {@link jurisdictionOf} throws
 * `misconfigured`, so every request but /health is refused, /health
 * answers 503, and no stub is ever taken in some other place.
 *
 * The read cache (the Cache API) stores values in whichever data centre
 * served the read, inside or outside the jurisdiction; it is off while one
 * is set (routes-kv.ts).
 */

import type { Coordinator } from "./coordinator";
import { DIRECTORY_NAME, type Directory } from "./directory";
import { DomainError } from "./errors";
import { errorNameFields, log } from "./log";
import type { Shard } from "./shard";
import { SHARD_MAP_KV_KEY } from "./shard-map";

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

/** The namespace restricted to the deployment's jurisdiction, if any. */
function scoped<T extends Rpc.DurableObjectBranded | undefined>(
  env: Cloudflare.Env,
  namespace: DurableObjectNamespace<T>,
): DurableObjectNamespace<T> {
  const jurisdiction = jurisdictionOf(env);
  return jurisdiction === null
    ? namespace
    : namespace.jurisdiction(jurisdiction);
}

/** A stub for the shard named `name`, in the deployment's jurisdiction. */
export function shardStub(
  env: Cloudflare.Env,
  name: string,
): DurableObjectStub<Shard> {
  return scoped(env, env.SHARD).getByName(name);
}

/** A stub for the Directory, in the deployment's jurisdiction. */
export function directoryStub(
  env: Cloudflare.Env,
): DurableObjectStub<Directory> {
  return scoped(env, env.DIRECTORY).getByName(DIRECTORY_NAME);
}

/**
 * A stub for the coordinator object named `name`, in the deployment's
 * jurisdiction. Transfers name theirs with `coordinatorFor`
 * (coordinator.ts).
 */
export function coordinatorStub(
  env: Cloudflare.Env,
  name: string,
): DurableObjectStub<Coordinator> {
  return scoped(env, env.COORDINATOR).getByName(name);
}

// ---------------------------------------------------------------------
// The recorded jurisdiction
// ---------------------------------------------------------------------

/** The CONFIG key holding the jurisdiction the deployment runs in. */
export const RESIDENCY_KV_KEY = "residency";

/** What {@link RESIDENCY_KV_KEY} holds. */
export interface ResidencyRecord {
  /** The jurisdiction, or "none". */
  readonly jurisdiction: Jurisdiction | "none";
}

/**
 * How long an isolate remembers a refusal before reading the record
 * again, in milliseconds, so that a corrected record (or a record that
 * KV had not yet propagated) is seen soon. Agreement is remembered for
 * the isolate's life: neither the var nor a correct record changes
 * without a deploy.
 */
export const RESIDENCY_RECHECK_MS = 30_000;

/** The configured jurisdiction as a record spells it. */
function recordName(jurisdiction: Jurisdiction | null): Jurisdiction | "none" {
  return jurisdiction ?? "none";
}

/**
 * Reads a stored record: its jurisdiction, or "unreadable" for anything
 * that is not a record. An unreadable record is not taken for an absent
 * one, which would be written over.
 */
function parseRecord(text: string): Jurisdiction | "none" | "unreadable" {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "unreadable";
  }
  if (typeof value !== "object" || value === null) {
    return "unreadable";
  }
  const jurisdiction = (value as { jurisdiction?: unknown }).jurisdiction;
  if (jurisdiction === "none") {
    return "none";
  }
  for (const known of JURISDICTIONS) {
    if (jurisdiction === known) {
      return known;
    }
  }
  return "unreadable";
}

/**
 * This isolate's verdict for one configured jurisdiction: agreement, or a
 * refusal with its reason until a time.
 */
let verdict:
  | { readonly configured: string; readonly ok: true }
  | {
      readonly configured: string;
      readonly ok: false;
      readonly reason: string;
      readonly until: number;
    }
  | null = null;

/** Forgets this isolate's verdict. For tests. */
export function clearResidencyCache(): void {
  verdict = null;
}

/**
 * The refusal this isolate last saw, while it holds; null when it has
 * seen none (or agreement). For /health, which reads nothing itself.
 */
export function knownResidencyRefusal(env: Cloudflare.Env): string | null {
  return verdict !== null &&
    !verdict.ok &&
    verdict.configured === String(env.JURISDICTION ?? "")
    ? verdict.reason
    : null;
}

/** What the data is recorded in, as far as a refusal goes. */
type Recorded = Jurisdiction | "none" | "unreadable";

/** Why a request is refused, for the client and the operator. */
function refusalReason(
  configured: Jurisdiction | "none",
  recorded: Recorded,
): string {
  const where = 'docs/deploying.md, "Data residency"';
  return recorded === "unreadable"
    ? `this deployment's data residency record is unreadable; set it again (${where})`
    : `this deployment's data is in jurisdiction "${recorded}", but JURISDICTION is "${configured}"; changing it would not move the data (${where})`;
}

/**
 * Remembers and throws a refusal, logged once per isolate and cause, not
 * once per request.
 * @throws DomainError `misconfigured`, always.
 */
function refuse(
  key: string,
  configured: Jurisdiction | "none",
  recorded: Jurisdiction | "none" | "unreadable",
  now: number,
): never {
  const reason = refusalReason(configured, recorded);
  if (verdict === null || verdict.ok || verdict.reason !== reason) {
    log("error", "data residency mismatch: requests refused", {
      jurisdiction: configured,
      recorded,
    });
  }
  verdict = {
    configured: key,
    ok: false,
    reason,
    until: now + RESIDENCY_RECHECK_MS,
  };
  throw new DomainError("misconfigured", reason);
}

/**
 * Checks that the deployment runs in the jurisdiction it holds its data
 * in, before any request reaches a Durable Object.
 *
 *  - No record yet and no published shard map (a deployment that holds
 *    nothing): the configured jurisdiction is recorded.
 *  - No record but a published map: the data predates the record, so it
 *    was written with no jurisdiction (earlier versions knew none). With
 *    none configured, that is recorded; with one configured, the request
 *    is refused and nothing is recorded. The map may also be visible here
 *    before the record another location wrote moments ago (KV is
 *    eventually consistent): the refusal is then gone once the record
 *    arrives, within about a minute.
 *  - A record that differs from the configured jurisdiction: refused.
 *
 * @throws DomainError `misconfigured` when refused or when `JURISDICTION`
 *   is invalid; `unavailable` when KV cannot be read or the first record
 *   cannot be written (nothing may be created before it is).
 */
export async function requireResidency(env: Cloudflare.Env): Promise<void> {
  const configured = recordName(jurisdictionOf(env));
  const key = String(env.JURISDICTION ?? "");
  // Date.now() is used for cache expiry only.
  const now = Date.now();
  if (verdict !== null && verdict.configured === key) {
    if (verdict.ok) {
      return;
    }
    if (now < verdict.until) {
      throw new DomainError("misconfigured", verdict.reason);
    }
  }
  let recorded: Recorded;
  try {
    const stored = await env.CONFIG.get(RESIDENCY_KV_KEY, "text");
    if (stored !== null) {
      recorded = parseRecord(stored);
    } else {
      const holdsData =
        (await env.SHARD_MAP.get(SHARD_MAP_KV_KEY, "text")) !== null;
      if (holdsData && configured !== "none") {
        refuse(key, configured, "none", now);
      }
      const record: ResidencyRecord = { jurisdiction: configured };
      await env.CONFIG.put(RESIDENCY_KV_KEY, JSON.stringify(record));
      recorded = configured;
    }
  } catch (error) {
    if (error instanceof DomainError) {
      throw error;
    }
    log("warn", "data residency record unavailable", errorNameFields(error));
    throw new DomainError(
      "unavailable",
      "the data residency record could not be checked; retry shortly",
    );
  }
  if (recorded !== configured) {
    refuse(key, configured, recorded, now);
  }
  verdict = { configured: key, ok: true };
}

// ---------------------------------------------------------------------
// Inside the objects
// ---------------------------------------------------------------------

/**
 * How long an object outside the configured jurisdiction waits before its
 * alarm looks again, in milliseconds. The alarm is kept, not dropped, so
 * that the object carries on (a half-finished move, say) if the operator
 * sets the jurisdiction back.
 */
export const STRANDED_ALARM_DELAY_MS = 60 * 60_000;

/**
 * Whether an object whose id is in `own` may act under the configured
 * jurisdiction. An invalid configuration matches nothing.
 */
export function inConfiguredJurisdiction(
  env: Cloudflare.Env,
  own: string | undefined,
): boolean {
  let configured: Jurisdiction | null;
  try {
    configured = jurisdictionOf(env);
  } catch {
    return false;
  }
  return (own ?? null) === configured;
}

/**
 * For an object's alarm: when the object is outside the configured
 * jurisdiction (it belongs to the deployment's earlier one), sets the
 * alarm again for later and returns its time, so that the caller does
 * nothing now; returns null when the object may go on. The object knows
 * its jurisdiction from its own id (`ctx.id.jurisdiction`).
 */
export async function holdIfStranded(
  ctx: Pick<DurableObjectState, "id" | "storage">,
  env: Cloudflare.Env,
): Promise<number | null> {
  if (inConfiguredJurisdiction(env, ctx.id.jurisdiction)) {
    return null;
  }
  log("error", "object outside the configured jurisdiction: alarm held");
  // Date.now() schedules the next look; it orders nothing.
  const at = Date.now() + STRANDED_ALARM_DELAY_MS;
  await ctx.storage.setAlarm(at);
  return at;
}
