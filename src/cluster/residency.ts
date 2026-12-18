/**
 * Data residency: the jurisdiction the Durable Objects live in.
 *
 * A deployment may set the `JURISDICTION` var (cloudflare.config.ts) to one of
 * `JURISDICTIONS` (jurisdiction.ts); empty or absent means none, Cloudflare's default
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
 * An invalid `JURISDICTION` fails closed: `jurisdictionOf` (jurisdiction.ts) throws
 * `misconfigured`, so every request but /health is refused, /health
 * answers 503, and no stub is ever taken in some other place.
 *
 * The read cache (the Cache API) stores values in whichever data centre
 * served the read, inside or outside the jurisdiction; it is off while one
 * is set (routes/kv.ts).
 */

import { DomainError } from "../core/errors";
import {
  JURISDICTIONS,
  jurisdictionOf,
  type Jurisdiction,
} from "../core/jurisdiction";
import { errorNameFields, log } from "../core/log";
import { DIRECTORY_NAME, SHARD_MAP_KV_KEY } from "./shard-map";

/**
 * A stub of the objects in a namespace of the Worker's env. The classes
 * are named through the env's types (env.d.ts), not imported, so that
 * this module imports none of the objects' modules, which all import it.
 */
type StubOf<K extends "SHARD" | "DIRECTORY" | "COORDINATOR" | "BUDGET"> =
  Cloudflare.Env[K] extends DurableObjectNamespace<infer T>
    ? DurableObjectStub<T>
    : never;

/**
 * A Shard's stub, for modules that call shards but must not import
 * shard.ts (router.ts: the Shard imports the router).
 */
export type ShardStub = StubOf<"SHARD">;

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
export function shardStub(env: Cloudflare.Env, name: string): ShardStub {
  return scoped(env, env.SHARD).getByName(name);
}

/** A stub for the Directory, in the deployment's jurisdiction. */
export function directoryStub(env: Cloudflare.Env): StubOf<"DIRECTORY"> {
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
): StubOf<"COORDINATOR"> {
  return scoped(env, env.COORDINATOR).getByName(name);
}

/**
 * Whether `id` is the id of the coordinator object named `name`, in the
 * deployment's jurisdiction: for an instance the runtime started without
 * its name (coordinator.ts `poolIndex`).
 */
export function isCoordinatorNamed(
  env: Cloudflare.Env,
  id: DurableObjectId,
  name: string,
): boolean {
  return scoped(env, env.COORDINATOR).idFromName(name).equals(id);
}

/**
 * A stub for the Budget object named `name`, in the deployment's
 * jurisdiction. Clients name theirs with `budgetFor` (budget.ts).
 */
export function budgetStub(
  env: Cloudflare.Env,
  name: string,
): StubOf<"BUDGET"> {
  return scoped(env, env.BUDGET).getByName(name);
}

// The recorded jurisdiction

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
  const jurisdiction = "jurisdiction" in value ? value.jurisdiction : undefined;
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
 * refusal with its reason until a time. Agreement given while the first
 * record could not be written ({@link requireResidency}) holds until
 * `recheckAt`, when the record is read, and written, again.
 */
let verdict:
  | {
      readonly configured: string;
      readonly ok: true;
      readonly recheckAt?: number;
    }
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
 * Writing the first record can fail: KV takes about one write a second to
 * a key, and on the upgrade of a busy deployment every isolate finds no
 * record and writes one at once (each keeps seeing none for up to a
 * minute). With no jurisdiction configured the request is served anyway,
 * and this isolate writes the record again after
 * {@link RESIDENCY_RECHECK_MS}: a missing "none" record refuses everything
 * a "none" record does, since a published map with no record is taken for
 * data with no jurisdiction (`specs/residency-record.spock`, models
 * `fixed_failed_write` and `failed_write_served_anywhere`). With a
 * jurisdiction configured it is refused: objects created in it before the
 * record exists would later be taken for data with none.
 *
 * @throws DomainError `misconfigured` when refused or when `JURISDICTION`
 *   is invalid; `unavailable` when KV cannot be read, or the first record
 *   cannot be written while a jurisdiction is configured (nothing may be
 *   created in it before the record is).
 */
export async function requireResidency(env: Cloudflare.Env): Promise<void> {
  const configured = recordName(jurisdictionOf(env));
  const key = String(env.JURISDICTION ?? "");
  // Date.now() is used for cache expiry only.
  const now = Date.now();
  if (verdict !== null && verdict.configured === key) {
    if (verdict.ok) {
      if (verdict.recheckAt === undefined || now < verdict.recheckAt) {
        return;
      }
    } else if (now < verdict.until) {
      throw new DomainError("misconfigured", verdict.reason);
    }
  }
  let recorded: Recorded;
  try {
    const stored = await env.CONFIG.get(RESIDENCY_KV_KEY, "text");
    if (stored !== null) {
      recorded = parseRecord(stored);
    } else {
      // Only a configured jurisdiction is refused for a published map.
      if (
        configured !== "none" &&
        (await env.SHARD_MAP.get(SHARD_MAP_KV_KEY, "text")) !== null
      ) {
        refuse(key, configured, "none", now);
      }
      const record: ResidencyRecord = { jurisdiction: configured };
      try {
        await env.CONFIG.put(RESIDENCY_KV_KEY, JSON.stringify(record));
      } catch (error) {
        if (configured !== "none") {
          throw error;
        }
        log(
          "warn",
          "data residency record not written: served, written again later",
          errorNameFields(error),
        );
        verdict = {
          configured: key,
          ok: true,
          recheckAt: now + RESIDENCY_RECHECK_MS,
        };
        return;
      }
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

// Inside the objects

/**
 * How long an object outside the configured jurisdiction waits before its
 * alarm looks again once it has stayed outside for
 * {@link STRANDED_GRACE_MS}, in milliseconds. The alarm is kept, not
 * dropped, so that the object carries on (a half-finished move, say) if
 * the operator sets the jurisdiction back.
 */
export const STRANDED_ALARM_DELAY_MS = 60 * 60_000;

/**
 * How long such an object waits in its first {@link STRANDED_GRACE_MS}
 * outside, and whenever `JURISDICTION` is invalid, in milliseconds: a
 * mistaken deploy that is reverted soon holds transfers, moves and backups
 * for about this long, not an hour.
 */
export const STRANDED_SHORT_DELAY_MS = 60_000;

/** How long an object is held at the short delay before the long one. */
export const STRANDED_GRACE_MS = 15 * 60_000;

/**
 * The object's storage key holding when it was first held (milliseconds),
 * while it is; deleted once it acts again.
 */
export const STRANDED_SINCE_KEY = "residency:held-since";

/**
 * Where an object stands against the configured jurisdiction, from its own
 * id: "in" or "out" of the `configured` one, or "unknown".
 *
 *  - `ctx.id.jurisdiction`, when the platform gives it, is compared.
 *  - Otherwise the id the object would have in the configured
 *    jurisdiction, `idFromName` of its own name in the namespace restricted
 *    to it, is compared with its own id: the same name is a different id
 *    in each jurisdiction, so this tells the object's place without
 *    relying on `ctx.id.jurisdiction`, which workerd cannot show.
 *  - With neither its jurisdiction nor its name it cannot tell: "unknown",
 *    and it is not held (every object here is reached by name, so this is
 *    not expected; docs/deploying.md, "Data residency").
 */
function placeOf(
  id: DurableObjectId,
  configured: Jurisdiction | null,
  namespace: ObjectIds,
): "in" | "out" | "unknown" {
  if (id.jurisdiction !== undefined) {
    return id.jurisdiction === configured ? "in" : "out";
  }
  if (id.name === undefined) {
    return "unknown";
  }
  const scopedNamespace =
    configured === null ? namespace : namespace.jurisdiction(configured);
  return scopedNamespace.idFromName(id.name).equals(id) ? "in" : "out";
}

/**
 * What `placeOf` needs of an object's namespace: its ids by name, and the
 * namespace restricted to a jurisdiction.
 */
export interface ObjectIds {
  idFromName(name: string): DurableObjectId;
  jurisdiction(jurisdiction: DurableObjectJurisdiction): ObjectIds;
}

/** Storages that have no hold marker left (one delete per instance). */
const unheld = new WeakSet<object>();

/** Whether this isolate has logged an object that cannot tell its place. */
let unknownLogged = false;

/**
 * For an object's alarm: when the object is outside the configured
 * jurisdiction (it belongs to the deployment's earlier one), or
 * `JURISDICTION` is invalid, sets the alarm again for later and returns
 * its time, so that the caller does nothing now; returns null when the
 * object may go on. `namespace` is the object's own (env.SHARD,
 * env.DIRECTORY or env.COORDINATOR); its place is found by `placeOf`.
 *
 * The alarm looks again after {@link STRANDED_SHORT_DELAY_MS} while the
 * setting is invalid and for the object's first {@link STRANDED_GRACE_MS}
 * outside (kept in its storage under {@link STRANDED_SINCE_KEY}), then
 * after {@link STRANDED_ALARM_DELAY_MS}.
 */
export async function holdIfStranded(
  ctx: Pick<DurableObjectState, "id" | "storage">,
  env: Cloudflare.Env,
  namespace: ObjectIds,
): Promise<number | null> {
  // Date.now() schedules the next look and dates the hold; it orders
  // nothing.
  const now = Date.now();
  let configured: Jurisdiction | null | "invalid";
  try {
    configured = jurisdictionOf(env);
  } catch {
    configured = "invalid";
  }
  let place: "in" | "out" | "invalid" | "unknown";
  try {
    place =
      configured === "invalid"
        ? "invalid"
        : placeOf(ctx.id, configured, namespace);
  } catch (error) {
    // Its place could not be worked out: looked at again soon.
    log(
      "error",
      "object jurisdiction unknown: alarm held",
      errorNameFields(error),
    );
    const at = now + STRANDED_SHORT_DELAY_MS;
    await ctx.storage.setAlarm(at);
    return at;
  }
  if (place === "unknown") {
    if (!unknownLogged) {
      unknownLogged = true;
      log("warn", "object jurisdiction unknown: alarm not held");
    }
    return null;
  }
  if (place === "in") {
    if (!unheld.has(ctx.storage)) {
      await ctx.storage.delete(STRANDED_SINCE_KEY);
      unheld.add(ctx.storage);
    }
    return null;
  }
  unheld.delete(ctx.storage);
  let delay = STRANDED_SHORT_DELAY_MS;
  if (place === "invalid") {
    log("error", "JURISDICTION invalid: alarm held");
  } else {
    log("error", "object outside the configured jurisdiction: alarm held");
    const since = await ctx.storage.get<number>(STRANDED_SINCE_KEY);
    if (since === undefined) {
      await ctx.storage.put(STRANDED_SINCE_KEY, now);
    } else if (now - since >= STRANDED_GRACE_MS) {
      delay = STRANDED_ALARM_DELAY_MS;
    }
  }
  const at = now + delay;
  await ctx.storage.setAlarm(at);
  return at;
}
