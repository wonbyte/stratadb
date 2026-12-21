/**
 * Workers OIDC tokens as client credentials (a prototype).
 *
 * A Worker with an `oidc_tokens` binding gets a short-lived JWT from
 * `getToken()`, signed by Cloudflare: its issuer names the account
 * (`https://oidc.cloudflare.com/accounts/<ACCOUNT_ID>`), its subject the
 * Worker (`worker:<WORKER_ID>`), its audience what the binding was
 * configured with. Such a Worker can send that token as its bearer token
 * instead of a long-lived client token, and is then the client an operator
 * bound its subject to.
 *
 * The signing keys are pinned: an operator puts them, with the issuer, the
 * audience and the subject bindings, in the CONFIG namespace under `oidc`
 * (PUT /admin/oidc). This Worker never fetches them, as it makes no
 * outbound requests (THREAT-MODEL.md G3). A token signed by a key that is
 * not pinned (Cloudflare rotated it) is refused, and a warning is logged
 * (at most once a minute per isolate, without the key id, which the caller
 * chose), so the operator knows to compare the issuer's keys with the
 * pinned ones; until then a caller can keep using its client token.
 *
 * A token is accepted only if all of these hold:
 * - it is a compact JWS whose header says ES256 and names a pinned key,
 *   with no `crit`, and its signature verifies with that key;
 * - `iss` is the pinned issuer exactly (never the `/federated` issuer,
 *   whose tokens a `federated_credentials` binding keeps out of Workers);
 * - `aud` is, or includes, the pinned audience;
 * - `iat` and `exp` are present, `exp` is not past, `iat` and `nbf` are
 *   not in the future (each with `CLOCK_SKEW_SECONDS`), and the token lives
 *   at most `MAX_LIFETIME_SECONDS`;
 * - `sub` is a bound subject exactly: a Preview's
 *   (`worker:<id>:preview:<id>`) or local development's (`worker:<id>:dev`)
 *   never matches a production binding;
 * - the bound client's record exists and is the one bound: created when
 *   it was when the binding was saved (deleting the client revokes it for
 *   good; a client created again under its name is not bound).
 * The client's scope is its record's, as for its token.
 */

import {
  clientByName,
  validateName,
  type ClientPolicy,
  type ClientScope,
} from "./clients";
import { boundClientId, sameClient } from "../core/client-id";
import { DomainError } from "../core/errors";
import { log } from "../core/log";
import { isObject } from "../core/validation";

/** The CONFIG key of the settings. */
const KV_KEY = "oidc";
/** How long a Worker keeps the settings it read, in milliseconds. */
const CACHE_TTL_MS = 30_000;
/** Workers KV edge cache for the settings, in seconds (its minimum). */
const KV_CACHE_TTL_SECONDS = 60;

/** How far the clocks of signer and verifier may differ, in seconds. */
export const CLOCK_SKEW_SECONDS = 60;
/** The longest a token may live (`exp - iat`), in seconds. */
export const MAX_LIFETIME_SECONDS = 3_600;
/** The most keys pinned at once: current, next and some to spare. */
export const MAX_PINNED_KEYS = 4;
/** The most subjects bound at once. */
export const MAX_SUBJECTS = 20;
/** The largest body PUT /admin/oidc reads. */
export const MAX_OIDC_BODY_BYTES = 16_384;

/**
 * A compact JWS: header and payload of bounded length and a 64-byte
 * signature (ES256's r and s), each base64url without padding.
 */
const JWT_PATTERN =
  /^([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{1,3072})\.([A-Za-z0-9_-]{86})$/;
/** Cloudflare's per-account OIDC issuer; never the `/federated` one. */
const ISSUER_PATTERN =
  /^https:\/\/oidc\.cloudflare\.com\/accounts\/[0-9a-f]{32}$/;
/** A production Worker's subject: no `:preview:` or `:dev` suffix. */
const SUBJECT_PATTERN = /^worker:[A-Za-z0-9-]{1,64}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
/** A P-256 coordinate: 32 bytes, base64url. */
const COORDINATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const AUDIENCE_PATTERN = /^[\x21-\x7e]{1,256}$/;

/** A pinned P-256 public key, as the issuer's JWKS lists it. */
export interface PinnedKey {
  readonly kid: string;
  readonly x: string;
  readonly y: string;
}

/**
 * A Worker's subject and the client it acts as. `clientId` and
 * `createdAt` are the client's (src/core/client-id.ts), read when the
 * binding was saved: a client deleted and created again under the same
 * name is another client, which the binding does not name (until the
 * operator saves it again).
 */
export interface SubjectBinding {
  readonly subject: string;
  readonly client: string;
  /**
   * Set by `saveOidcSettings`; absent in a binding saved before ids,
   * which is bound by `createdAt` (the id derived from it). Never shown:
   * GET /admin/oidc answers {@link publicOidcSettings}.
   */
  readonly clientId?: string;
  /**
   * Set by `saveOidcSettings` (kept for the release before ids, and as
   * what the operator carries over); a binding with neither matches no
   * client.
   */
  readonly createdAt?: number;
}

export interface OidcSettings {
  readonly issuer: string;
  readonly audience: string;
  readonly keys: readonly PinnedKey[];
  readonly subjects: readonly SubjectBinding[];
}

/** Whether a presented bearer token has the shape of an ES256 JWT. */
export function looksLikeJwt(presented: string): boolean {
  return JWT_PATTERN.test(presented);
}

const invalid = (message: string) =>
  new DomainError("invalid_request", message);

function onlyFields(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
): void {
  const extra = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (extra.length > 0) {
    throw invalid(`${what} takes only ${allowed.join(", ")}`);
  }
}

function importKey(key: PinnedKey): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: key.x, y: key.y, ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

function validateKey(raw: unknown): PinnedKey {
  if (!isObject(raw)) {
    throw invalid("each key is a JWK object");
  }
  onlyFields(raw, ["kty", "crv", "kid", "x", "y", "alg", "use"], "a key");
  const { kty, crv, kid, x, y, alg, use } = raw;
  if (
    kty !== "EC" ||
    crv !== "P-256" ||
    (alg !== undefined && alg !== "ES256") ||
    (use !== undefined && use !== "sig")
  ) {
    throw invalid('each key is an EC P-256 signing key ("ES256")');
  }
  if (typeof kid !== "string" || !KEY_ID_PATTERN.test(kid)) {
    throw invalid("each key needs a kid of 1 to 128 letters, digits and _.-");
  }
  if (
    typeof x !== "string" ||
    typeof y !== "string" ||
    !COORDINATE_PATTERN.test(x) ||
    !COORDINATE_PATTERN.test(y)
  ) {
    throw invalid("each key's x and y are 32 bytes in base64url");
  }
  return { kid, x, y };
}

/**
 * The settings in a PUT /admin/oidc body, checked. Every key must import
 * as a P-256 public key; a private key (a JWK with `d`) is refused.
 */
export async function validateOidcSettings(
  raw: Record<string, unknown>,
): Promise<OidcSettings> {
  onlyFields(raw, ["issuer", "audience", "keys", "subjects"], "the settings");
  const { issuer, audience, keys, subjects } = raw;
  if (typeof issuer !== "string" || !ISSUER_PATTERN.test(issuer)) {
    throw invalid(
      "issuer must be https://oidc.cloudflare.com/accounts/<account id> (not the /federated issuer)",
    );
  }
  if (typeof audience !== "string" || !AUDIENCE_PATTERN.test(audience)) {
    throw invalid("audience must be 1 to 256 printable characters");
  }
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    keys.length > MAX_PINNED_KEYS
  ) {
    throw invalid(`keys must list 1 to ${MAX_PINNED_KEYS} keys`);
  }
  const pinned = keys.map(validateKey);
  if (new Set(pinned.map((key) => key.kid)).size !== pinned.length) {
    throw invalid("each key's kid must be different");
  }
  try {
    await Promise.all(pinned.map(importKey));
  } catch {
    throw invalid("a key is not a valid P-256 public key");
  }
  if (!Array.isArray(subjects) || subjects.length > MAX_SUBJECTS) {
    throw invalid(`subjects must list at most ${MAX_SUBJECTS} bindings`);
  }
  const bound = subjects.map((one): SubjectBinding => {
    if (!isObject(one)) {
      throw invalid("each subject binding is an object");
    }
    onlyFields(one, ["subject", "client", "createdAt"], "a subject binding");
    if (typeof one["subject"] !== "string") {
      throw invalid("each binding needs a subject");
    }
    if (!SUBJECT_PATTERN.test(one["subject"])) {
      throw invalid(
        "a subject is worker:<WORKER_ID> (a production Worker, not a Preview or local development)",
      );
    }
    const createdAt = one["createdAt"];
    if (
      createdAt !== undefined &&
      (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt))
    ) {
      throw invalid("a binding's createdAt is the one GET /admin/oidc gave");
    }
    return {
      subject: one["subject"],
      client: validateName(one["client"]),
      ...(createdAt === undefined ? {} : { createdAt }),
    };
  });
  if (new Set(bound.map((one) => one.subject)).size !== bound.length) {
    throw invalid("each subject may be bound once");
  }
  return { issuer, audience, keys: pinned, subjects: bound };
}

/**
 * The settings as an operator is shown them: a binding's client id is
 * internal (its `createdAt` says which client it was made for).
 */
export function publicOidcSettings(
  settings: OidcSettings | null,
): OidcSettings | null {
  return settings === null
    ? null
    : {
        ...settings,
        subjects: settings.subjects.map((one): SubjectBinding => ({
          subject: one.subject,
          client: one.client,
          ...(one.createdAt === undefined ? {} : { createdAt: one.createdAt }),
        })),
      };
}

/** Per-isolate copy of the settings (null: none are stored). */
let cached: {
  readonly settings: OidcSettings | null;
  readonly until: number;
} | null = null;
/**
 * Bumped by every change of the settings here. A load that started before
 * a change does not cache what it read, which may be the old settings.
 */
let generation = 0;
/**
 * Imported keys, by their JWK's coordinates. Only a key, never the
 * promise of one: a promise left behind by a request that has ended can
 * never settle, and every later request would wait on it (found by the
 * security audit). Until one import finishes, each request imports for
 * itself.
 */
const importedKeys = new Map<string, CryptoKey>();

/** The stored settings, or null when OIDC tokens are not set up. */
export async function loadOidcSettings(
  env: Cloudflare.Env,
): Promise<OidcSettings | null> {
  const now = Date.now();
  if (cached !== null && cached.until > now) {
    return cached.settings;
  }
  const started = generation;
  const settings = await env.CONFIG.get<OidcSettings>(KV_KEY, {
    type: "json",
    cacheTtl: KV_CACHE_TTL_SECONDS,
  });
  if (generation === started) {
    cached = { settings, until: Date.now() + CACHE_TTL_MS };
  }
  return settings;
}

/**
 * Replaces the settings, binding each subject to its client as it is now
 * (its creation time). This isolate uses them at once; other isolates
 * within about 90 seconds (KV's own cache, then this module's).
 * @returns the settings as stored.
 * @throws DomainError `invalid_request` when a bound client does not
 *   exist: a binding is never made for a client created later.
 */
export async function saveOidcSettings(
  env: Cloudflare.Env,
  validated: OidcSettings,
): Promise<OidcSettings> {
  // Read only for a binding carried over (one that names a createdAt).
  const stored = validated.subjects.some(
    (binding) => binding.createdAt !== undefined,
  )
    ? await loadOidcSettings(env)
    : null;
  const subjects = await Promise.all(
    validated.subjects.map(async (binding): Promise<SubjectBinding> => {
      const client = await clientByName(env, binding.client);
      if (client === null) {
        throw invalid(
          `client ${binding.client} does not exist: create it before binding a Worker to it`,
        );
      }
      // A binding carried over from GET names the client it was made for:
      // one created again since then is not bound without the operator
      // saying so (by leaving createdAt out).
      if (
        binding.createdAt !== undefined &&
        !sameClient(carriedClientId(stored, binding), client.id)
      ) {
        throw invalid(
          `client ${binding.client} was created again after this binding was made: leave out its createdAt to bind the new client`,
        );
      }
      return {
        subject: binding.subject,
        client: binding.client,
        clientId: client.id,
        createdAt: client.createdAt,
      };
    }),
  );
  const settings: OidcSettings = { ...validated, subjects };
  await env.CONFIG.put(KV_KEY, JSON.stringify(settings));
  generation += 1;
  cached = null;
  return settings;
}

/**
 * The id of the client a binding carried over from GET was made for: the
 * stored binding's of that subject and client, when the creation time the
 * operator carried is that one's (GET shows the time, not the id), else
 * the id derived from the time carried (a binding saved before ids).
 */
function carriedClientId(
  stored: OidcSettings | null,
  binding: SubjectBinding,
): string | null {
  const carried = boundClientId(undefined, binding.createdAt);
  const before = stored?.subjects.find(
    (one) => one.subject === binding.subject && one.client === binding.client,
  );
  return before !== undefined &&
    sameClient(boundClientId(undefined, before.createdAt), carried)
    ? boundClientId(before.clientId, before.createdAt)
    : carried;
}

/** Turns OIDC tokens off. Idempotent. */
export async function deleteOidcSettings(env: Cloudflare.Env): Promise<void> {
  await env.CONFIG.delete(KV_KEY);
  generation += 1;
  cached = null;
}

async function keyFor(key: PinnedKey): Promise<CryptoKey> {
  const id = `${key.x}.${key.y}`;
  const known = importedKeys.get(id);
  if (known !== undefined) {
    return known;
  }
  // Bounded by what was ever pinned in this isolate's life; a failed
  // import is not kept.
  const imported = await importKey(key);
  importedKeys.set(id, imported);
  return imported;
}

function decodeBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function decodeJson(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        decodeBase64url(text),
      ),
    );
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/** Whether the claims hold at `nowSeconds` (all but the subject). */
export function claimsHold(
  claims: Record<string, unknown>,
  settings: Pick<OidcSettings, "issuer" | "audience">,
  nowSeconds: number,
): boolean {
  const { iss, aud, iat, exp, nbf } = claims;
  const audienceOk =
    aud === settings.audience ||
    (Array.isArray(aud) && aud.length <= 8 && aud.includes(settings.audience));
  return (
    iss === settings.issuer &&
    audienceOk &&
    isTime(iat) &&
    isTime(exp) &&
    exp > nowSeconds - CLOCK_SKEW_SECONDS &&
    iat <= nowSeconds + CLOCK_SKEW_SECONDS &&
    exp > iat &&
    exp - iat <= MAX_LIFETIME_SECONDS &&
    (nbf === undefined ||
      (isTime(nbf) && nbf <= nowSeconds + CLOCK_SKEW_SECONDS))
  );
}

/** How often, at most, an isolate warns of a key that is not pinned. */
export const UNPINNED_WARNING_INTERVAL_MS = 60_000;
/** When this isolate may warn of a key that is not pinned again. */
let nextUnpinnedWarning = 0;

/**
 * Warns that a token named a key that is not pinned, at most once per
 * `UNPINNED_WARNING_INTERVAL_MS`: anyone can send such a token, so one
 * warning per request would let them flood the logs. Not its key id,
 * which the caller chose: the operator compares the issuer's JWKS with
 * the pinned keys.
 * @returns whether it logged.
 */
export function warnOfUnpinnedKey(
  requestId: string,
  now = Date.now(),
): boolean {
  if (now < nextUnpinnedWarning) {
    return false;
  }
  nextUnpinnedWarning = now + UNPINNED_WARNING_INTERVAL_MS;
  log(
    "warn",
    "an OIDC token is signed by a key that is not pinned; if Cloudflare rotated its keys, pin the new one (PUT /admin/oidc)",
    { requestId },
  );
  return true;
}

/**
 * The client a Workers OIDC token proves the caller to be, or null when it
 * proves nothing: not set up, a key not pinned, a bad signature, a claim
 * that does not hold, a subject not bound or a client deleted.
 *
 * `beforeLookup` runs before the client's record is read from KV (after
 * the signature and claims are checked), as for a client token.
 */
export async function clientOfOidcToken(
  env: Cloudflare.Env,
  presented: string,
  requestId: string,
  beforeLookup?: () => Promise<void>,
): Promise<{
  readonly name: string;
  readonly scope: ClientScope;
  readonly policy: ClientPolicy;
  readonly id: string;
  readonly createdAt: number;
} | null> {
  const parts = JWT_PATTERN.exec(presented);
  if (parts === null) {
    return null;
  }
  const [, encodedHeader = "", encodedPayload = "", encodedSignature = ""] =
    parts;
  const settings = await loadOidcSettings(env);
  if (settings === null) {
    return null;
  }
  const header = decodeJson(encodedHeader);
  if (
    header === null ||
    header["alg"] !== "ES256" ||
    header["crit"] !== undefined ||
    (header["typ"] !== undefined && header["typ"] !== "JWT")
  ) {
    return null;
  }
  const kid = header["kid"];
  const key = settings.keys.find((one) => one.kid === kid);
  if (key === undefined) {
    warnOfUnpinnedKey(requestId);
    return null;
  }
  const signature = decodeBase64url(encodedSignature);
  if (signature.byteLength !== 64) {
    return null;
  }
  const verified = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    await keyFor(key),
    signature,
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  if (!verified) {
    return null;
  }
  const claims = decodeJson(encodedPayload);
  if (
    claims === null ||
    !claimsHold(claims, settings, Math.floor(Date.now() / 1000))
  ) {
    return null;
  }
  const subject = claims["sub"];
  const binding = settings.subjects.find((one) => one.subject === subject);
  if (binding === undefined) {
    return null;
  }
  const client = await clientByName(env, binding.client, beforeLookup);
  if (
    client === null ||
    !sameClient(client.id, boundClientId(binding.clientId, binding.createdAt))
  ) {
    return null;
  }
  return {
    name: client.name,
    scope: client.scope,
    policy: client.policy,
    id: client.id,
    createdAt: client.createdAt,
  };
}
