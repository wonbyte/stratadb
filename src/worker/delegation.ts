/**
 * Short-lived child tokens: a client whose policy allows delegation
 * (`policy.delegation`, clients.ts) mints, for a sub-agent, a token that
 * may do at most what its own may, for at most a day.
 *
 * A child token looks like `sdbt_<parent>_<id>_<secret>`: the parent's
 * name and the token's id (16 hex digits) say which record to check, the
 * secret part (32 random bytes) proves it. Only the SHA-256 of the whole
 * token is stored, in the CONFIG namespace under `token:<parent>:<id>`,
 * with the parent's creation time, the child's scope, budget, label and
 * expiry; KV deletes the record itself soon after it expires. The token
 * is shown once, when it is minted.
 *
 * What a child is:
 *  - it authenticates as its parent (`ctx.client` is the parent's name):
 *    the parent's rate limit, idempotency keys and metrics, and its
 *    approval policy; `ctx.delegation` names the child;
 *  - its scope is a subset of the parent's (`scopeWithin`): key prefixes
 *    each under one of the parent's, account prefixes likewise, ledger
 *    access no higher, read-only if the parent is. A field left out when
 *    minting is the parent's;
 *  - its budget, if it has one, is at most the parent's, and its writes
 *    and transfers count against both (routes/data.ts, budget.ts);
 *  - it cannot mint, list or revoke tokens: no chains;
 *  - it stops working at `expiresAt` (401), when its parent revokes it
 *    (`DELETE /tokens/<id>`), and when its parent client is deleted or
 *    created again: every authentication reads the parent's record and
 *    compares its creation time with the one the child was minted under.
 *    Like a client's, a revocation takes up to about two minutes to
 *    reach every location (KV, clients.ts).
 */

import { budgetFor, budgetName } from "../budget/budget";
import {
  bindingOf,
  namesClient,
  sameClient,
  type ClientBinding,
} from "../core/client-id";
import { randomHex } from "../core/ids";
import { CHILD_RECORD_PREFIX } from "../core/credentials";
import { digestsEqual, sha256Hex } from "../core/digest";
import { DomainError, isMissingMethod } from "../core/errors";
import { isObject } from "../core/validation";
import {
  clientByName,
  fitsMetadata,
  LEDGER_ACCESS,
  LIST_CONCURRENCY,
  KNOWN_CLIENT_WINDOW_MS,
  remember,
  validateBudget,
  validateScope,
  type BudgetPolicy,
  type ClientPolicy,
  type ClientScope,
  type CredentialKind,
  type Delegation,
} from "./clients";

const CHILD_TOKEN_PATTERN =
  /^sdbt_([a-z0-9][a-z0-9-]{0,31})_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
/** A child token's id, as `DELETE /tokens/<id>` names it. */
const CHILD_ID_PATTERN = /^[0-9a-f]{16}$/;

/**
 * A child token's id, as a path names it.
 * @throws DomainError `invalid_request` for anything but 16 hex digits.
 */
export function validateChildId(id: string): string {
  if (!CHILD_ID_PATTERN.test(id)) {
    throw new DomainError(
      "invalid_request",
      "a token id is 16 lowercase hex digits",
    );
  }
  return id;
}
const KV_PREFIX = CHILD_RECORD_PREFIX;
/** A child token's longest life, and its default, in seconds. */
export const MAX_CHILD_TTL_SECONDS = 24 * 60 * 60;
export const DEFAULT_CHILD_TTL_SECONDS = 60 * 60;
/** Its shortest life: Workers KV expires nothing sooner. */
export const MIN_CHILD_TTL_SECONDS = 60;
/** Most live child tokens one client may hold. */
export const MAX_CHILDREN = 100;
/** Longest label, in characters. */
const MAX_LABEL_LENGTH = 64;
const LABEL_PATTERN = /^[A-Za-z0-9 _.:@-]{1,64}$/;
/** How long a Worker keeps a child record it read, in milliseconds. */
const CACHE_TTL_MS = 30_000;
const MAX_CACHED = 1_000;
const KV_CACHE_TTL_SECONDS = 60;

/** A child token as its parent lists it. Never the token or its hash. */
export interface ChildInfo {
  readonly id: string;
  readonly label: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly scope: ClientScope;
  readonly budget: BudgetPolicy | null;
}

/**
 * A child's KV metadata: what its parent lists, and the parent record's
 * id and creation time (absent on tokens minted before each was kept
 * there). The scope is absent when it did not fit (clients.ts
 * MAX_METADATA_BYTES): a listing then reads it from the record.
 */
interface ChildMetadata extends Omit<ChildInfo, "scope"> {
  readonly scope?: ClientScope;
  readonly parentClientId?: string;
  readonly parentCreatedAt?: number;
}

interface ChildRecord extends ChildInfo {
  readonly hash: string;
  /**
   * The parent's id (src/core/client-id.ts): a parent created again
   * revokes it. Absent on a token minted before ids (or by the release
   * before, during a rollback), which is bound by `parentCreatedAt`.
   */
  readonly parentClientId?: string;
  /** The parent's creation time, kept for the release before ids. */
  readonly parentCreatedAt: number;
}

/** What a child recorded of the client it was minted under (client-id.ts). */
function parentOf(child: {
  readonly parentClientId?: unknown;
  readonly parentCreatedAt?: unknown;
}): ClientBinding {
  return bindingOf(child.parentClientId, child.parentCreatedAt);
}

/** A parent client record as it stands: its id and creation time. */
export interface ParentRecord {
  readonly id: string;
  readonly createdAt: number;
}

/** Per-isolate copies of child records that exist. */
const cache = new Map<
  string,
  { readonly record: ChildRecord; readonly until: number }
>();
/**
 * Per-isolate memory of child keys that have no record, kept apart (as
 * clients.ts keeps its misses), so that made-up tokens, which anyone can
 * send, never push live tokens' records out.
 */
const misses = new Map<string, { readonly until: number }>();
/** Most child keys one Worker remembers as having no record. */
const MAX_CACHED_MISSES = 100;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function keyOf(parent: string, id: string): string {
  return `${KV_PREFIX}${parent}:${id}`;
}

function rank(access: ClientScope["ledger"]): number {
  return LEDGER_ACCESS.indexOf(access);
}

/** Whether each of `inner` starts with one of `outer`; null is all. */
function prefixesWithin(
  inner: readonly string[] | null,
  outer: readonly string[] | null,
): boolean {
  if (outer === null) {
    return true;
  }
  return (
    inner !== null &&
    inner.every((prefix) => outer.some((within) => prefix.startsWith(within)))
  );
}

/**
 * Why `child` is not within `parent`, or null when it is: every key and
 * account it may use, the parent may; its ledger access is no higher; it
 * is read-only if the parent is.
 */
export function scopeWithin(
  child: ClientScope,
  parent: ClientScope,
): string | null {
  if (!prefixesWithin(child.keys, parent.keys)) {
    return "each key prefix must start with one of this token's key prefixes";
  }
  if (!prefixesWithin(child.accounts, parent.accounts)) {
    return "each account prefix must start with one of this token's account prefixes";
  }
  if (rank(child.ledger) > rank(parent.ledger)) {
    return `ledger access may be at most this token's, ${parent.ledger}`;
  }
  if (parent.readOnly && !child.readOnly) {
    return "this token is read-only, so a token it mints must be too";
  }
  return null;
}

/**
 * Why `child` exceeds `parent`, or null when each figure is within. A
 * figure the child leaves out is within: its requests still count
 * against the parent's budget (worker/budget.ts).
 */
export function budgetWithin(
  child: BudgetPolicy | null,
  parent: BudgetPolicy | null,
): string | null {
  if (parent === null || child === null) {
    return null;
  }
  for (const field of ["transferMinorPerDay", "writesPerHour"] as const) {
    const limit = parent[field];
    const asked = child[field];
    if (limit !== null && asked !== null && asked > limit) {
      return `budget.${field} must be at most this token's, ${limit}`;
    }
  }
  return null;
}

/**
 * The scope a mint asks for: each field given validated as a client's
 * scope is (clients.ts validateScope), each left out the parent's; then
 * checked to be within the parent's.
 * @throws DomainError `invalid_request` for a malformed scope,
 *   `forbidden` for one wider than the parent's.
 */
export function narrowScope(raw: unknown, parent: ClientScope): ClientScope {
  if (raw === undefined || raw === null) {
    return parent;
  }
  if (!isObject(raw)) {
    throw new DomainError("invalid_request", "scope must be an object");
  }
  const given = validateScope({ ledger: parent.ledger, ...raw });
  const scope: ClientScope = {
    // semguard: -scope-prefixes-validated -- given.keys went through validateScope (validatePrefix on each); parent.keys is the caller's own enforced scope
    keys: "keys" in raw ? given.keys : parent.keys,
    ledger: given.ledger,
    accounts: "accounts" in raw ? given.accounts : parent.accounts,
    readOnly: "readOnly" in raw ? given.readOnly : parent.readOnly,
  };
  const problem = scopeWithin(scope, parent);
  if (problem !== null) {
    throw new DomainError(
      "forbidden",
      `a minted token's scope must be within this token's: ${problem}`,
    );
  }
  return scope;
}

/** What `POST /tokens` reads, at most, in bytes. */
export const MAX_MINT_BODY_BYTES = 16_384;

/**
 * @throws DomainError `forbidden` unless the caller may manage child
 *   tokens: a client token, or an OIDC token, of a client whose policy
 *   allows delegation; never a child token itself, nor an OAuth access
 *   token (oauth.ts): a delegation is never made from another one.
 */
export function requireDelegation(
  delegation: Delegation | null,
  policy: ClientPolicy,
  auth: CredentialKind | null,
): void {
  if (auth === "oauth") {
    throw new DomainError(
      "forbidden",
      "an OAuth access token may not mint, list or revoke tokens",
    );
  }
  if (delegation !== null) {
    throw new DomainError(
      "forbidden",
      "a minted token may not mint, list or revoke tokens",
    );
  }
  if (!policy.delegation) {
    throw new DomainError(
      "forbidden",
      "this client's policy does not allow minting tokens; an operator sets policy.delegation",
    );
  }
}

/**
 * Refuses a mint by a Workers OIDC token: it lives minutes and ends when
 * the operator drops its issuer or key, and a child would outlive both by
 * up to a day. It may still list and revoke its client's tokens.
 * @throws DomainError `forbidden`.
 */
export function requireMintingCredential(auth: CredentialKind | null): void {
  if (auth === "oidc") {
    throw new DomainError(
      "forbidden",
      "a Workers OIDC token may not mint tokens; mint with the client's own token",
    );
  }
}

/**
 * Mints a child token of `parent` and returns it with its record. The
 * token is not stored and cannot be shown again.
 * @throws DomainError `invalid_request`, `forbidden` (a scope or budget
 *   wider than the parent's, too many children, a parent with no record).
 */
export async function mintChild(
  env: Cloudflare.Env,
  parent: {
    readonly name: string;
    readonly scope: ClientScope;
    readonly policy: ClientPolicy;
    /** The authenticating client record's id, null for none. */
    readonly id: string | null;
    /** Its creation time, null for none. */
    readonly createdAt: number | null;
  },
  body: Record<string, unknown>,
): Promise<
  ChildInfo & { readonly token: string; readonly delegatedFrom: string }
> {
  const { label, ttlSeconds, scope, budget, ...rest } = body;
  if (Object.keys(rest).length > 0) {
    throw new DomainError(
      "invalid_request",
      "a mint takes only label, ttlSeconds, scope and budget",
    );
  }
  const name = label ?? "sub-agent";
  if (
    typeof name !== "string" ||
    name.length > MAX_LABEL_LENGTH ||
    !LABEL_PATTERN.test(name)
  ) {
    throw new DomainError(
      "invalid_request",
      `label must be 1 to ${MAX_LABEL_LENGTH} characters of A-Z a-z 0-9 space _ . : @ -`,
    );
  }
  const ttl = ttlSeconds ?? DEFAULT_CHILD_TTL_SECONDS;
  if (
    typeof ttl !== "number" ||
    !Number.isSafeInteger(ttl) ||
    ttl < MIN_CHILD_TTL_SECONDS ||
    ttl > MAX_CHILD_TTL_SECONDS
  ) {
    throw new DomainError(
      "invalid_request",
      `ttlSeconds must be an integer from ${MIN_CHILD_TTL_SECONDS} to ${MAX_CHILD_TTL_SECONDS}`,
    );
  }
  const childScope = narrowScope(scope, parent.scope);
  const childBudget = validateBudget(budget, "budget");
  const over = budgetWithin(childBudget, parent.policy.budget);
  if (over !== null) {
    throw new DomainError(
      "forbidden",
      `a minted token's budget must be within this token's: ${over}`,
    );
  }
  // The id of the record the request authenticated with, not one read
  // again by name: a child is bound to the client it was minted under,
  // and a client deleted and created again since is another.
  const parentClientId = parent.id;
  const parentCreatedAt = parent.createdAt;
  if (parentClientId === null || parentCreatedAt === null) {
    throw new DomainError(
      "forbidden",
      "this client has no record to mint under",
    );
  }
  const live = (await liveMetadata(env, parent.name)).filter((listed) =>
    mayBeOf(listed, { id: parentClientId, createdAt: parentCreatedAt }),
  );
  if (live.length >= MAX_CHILDREN) {
    throw new DomainError(
      "forbidden",
      `this client holds ${MAX_CHILDREN} live minted tokens, the most it may; revoke some first`,
    );
  }
  const id = randomHex(8);
  const token = `sdbt_${parent.name}_${id}_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const createdAt = Date.now();
  const info: ChildInfo = {
    id,
    label: name,
    createdAt,
    expiresAt: createdAt + ttl * 1_000,
    scope: childScope,
    budget: childBudget,
  };
  // The list above is eventually consistent: two mints at once can both
  // read 99. The client's Budget object counts them in one place, so the
  // limit holds (the list still counts tokens minted before it did).
  const placed = await mintPlace(env, parent.name, id, info.expiresAt);
  if (!placed) {
    throw new DomainError(
      "forbidden",
      `this client holds ${MAX_CHILDREN} live minted tokens, the most it may; revoke some first`,
    );
  }
  const child: ChildRecord = {
    ...info,
    hash: await sha256Hex(token),
    parentClientId,
    parentCreatedAt,
  };
  try {
    await env.CONFIG.put(keyOf(parent.name, id), JSON.stringify(child), {
      // KV deletes it a minute after it stops working; until then the
      // expiry check refuses it.
      expiration: Math.ceil(info.expiresAt / 1_000) + 60,
      metadata: metadataOf({ ...info, parentClientId, parentCreatedAt }),
    });
  } catch (error) {
    if (refusedByKv(error)) {
      try {
        await mintRelease(env, parent.name, id);
      } catch {
        // The place then ends with the token's time; the put's failure is
        // the one to report.
      }
    }
    throw error;
  }
  return { ...info, token, delegatedFrom: parent.name };
}

/** A child's metadata: whole when it fits, else without its scope. */
function metadataOf(
  full: ChildMetadata & { readonly scope: ClientScope },
): ChildMetadata {
  const { scope: _inRecordOnly, ...short } = full;
  return fitsMetadata(full) ? full : short;
}

/**
 * Whether Workers KV refused a put outright, so nothing was stored: its
 * error names the status ("KV PUT failed: 413 ..."). Any other failure
 * (a 5xx, a lost connection, a timeout) may have stored the record: its
 * place is kept, as the record then counts, listed and revocable; if it
 * did not, the place ends when the token would have.
 */
function refusedByKv(error: unknown): boolean {
  const status = /^KV PUT failed: (4\d\d)\b/.exec(
    error instanceof Error ? error.message : "",
  )?.[1];
  return status !== undefined && status !== "408";
}

/**
 * A place among the parent's MAX_CHILDREN, taken in its Budget object.
 * An object of the release before it, during a deploy, has no such
 * method: the KV list's count (checked before) stands alone then.
 */
async function mintPlace(
  env: Cloudflare.Env,
  parent: string,
  id: string,
  expiresAt: number,
): Promise<boolean> {
  try {
    return await budgetFor(env, budgetName(parent)).mintPlace({
      id,
      expiresAt,
      max: MAX_CHILDREN,
      now: Date.now(),
    });
  } catch (error) {
    if (isMissingMethod(error)) {
      return true;
    }
    throw error;
  }
}

/** Gives back a place (`mintPlace`), or all; nothing to do on an old object. */
async function mintRelease(
  env: Cloudflare.Env,
  parent: string,
  id: string | null,
): Promise<void> {
  try {
    await budgetFor(env, budgetName(parent)).mintRelease(id);
  } catch (error) {
    if (!isMissingMethod(error)) {
      throw error;
    }
  }
}

/** The live children's metadata under `parent`'s name, oldest first. */
async function liveMetadata(
  env: Cloudflare.Env,
  parent: string,
): Promise<ChildMetadata[]> {
  const children: ChildMetadata[] = [];
  const now = Date.now();
  let cursor: string | undefined;
  do {
    // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page
    const page = await env.CONFIG.list<ChildMetadata>({
      prefix: `${KV_PREFIX}${parent}:`,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const key of page.keys) {
      const info = key.metadata;
      if (info !== undefined && info !== null && info.expiresAt > now) {
        children.push(info);
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);
  return children.sort((a, b) => a.createdAt - b.createdAt);
}

/** What a parent is shown of a child: never its parent's id or time. */
function infoOf(child: ChildMetadata, scope: ClientScope): ChildInfo {
  return {
    id: child.id,
    label: child.label,
    createdAt: child.createdAt,
    expiresAt: child.expiresAt,
    scope,
    budget: child.budget,
  };
}

/** Whether a listed child is `record`'s, or its metadata does not say. */
function mayBeOf(child: ChildMetadata, record: ParentRecord): boolean {
  const bound = parentOf(child);
  return !namesClient(bound) || sameClient(bound, record);
}

/**
 * The records of the listed children that `needed` picks, by id: null
 * for one gone since. A bounded batch at a time, at most MAX_CHILDREN.
 */
async function recordsOfListed(
  env: Cloudflare.Env,
  parent: string,
  children: readonly ChildMetadata[],
  needed: (child: ChildMetadata) => boolean,
): Promise<Map<string, ChildRecord | null>> {
  const missing = children.filter(needed);
  const records = new Map<string, ChildRecord | null>();
  for (let i = 0; i < missing.length; i += LIST_CONCURRENCY) {
    const batch = missing.slice(i, i + LIST_CONCURRENCY);
    // semguard: -typescript/no-await-in-loop -- one bounded batch of LIST_CONCURRENCY record reads at a time
    const read = await Promise.all(
      batch.map((child) =>
        env.CONFIG.get<ChildRecord>(keyOf(parent, child.id), { type: "json" }),
      ),
    );
    batch.forEach((child, index) => {
      records.set(child.id, read[index] ?? null);
    });
  }
  return records;
}

/** A child as listed, its scope from the record when its key has none. */
function listedInfo(
  child: ChildMetadata,
  records: ReadonlyMap<string, ChildRecord | null>,
): readonly ChildInfo[] {
  const scope = child.scope ?? records.get(child.id)?.scope;
  return scope === undefined ? [] : [infoOf(child, scope)];
}

/**
 * The live child tokens of `parent`, oldest first. Never a secret. Given
 * the parent record (client-id.ts `sameClient`), a token an earlier
 * client of the same name minted is not listed (nor counted against
 * MAX_CHILDREN); one minted before the metadata kept its parent's id or
 * creation time is, as before. A scope too long for the metadata is read
 * from its record; a token whose record is gone by then is left out.
 */
export async function listChildren(
  env: Cloudflare.Env,
  parent: string,
  record: ParentRecord | null = null,
): Promise<ChildInfo[]> {
  const children = (await liveMetadata(env, parent)).filter(
    (child) => record === null || mayBeOf(child, record),
  );
  const records = await recordsOfListed(
    env,
    parent,
    children,
    (child) => child.scope === undefined,
  );
  return children.flatMap((child) => listedInfo(child, records));
}

/**
 * The live child tokens minted under the client record `record`
 * (client-id.ts `sameClient`): a token an earlier client of the same name minted
 * (left behind if its revocation did not finish) is not this one's, and
 * does not work for it either (`clientOfChildToken`). Reads the record
 * of a child whose metadata does not say, or has no scope: at most
 * MAX_CHILDREN KV reads.
 * For the operator's view of a client.
 */
export async function childrenOfRecord(
  env: Cloudflare.Env,
  parent: string,
  record: ParentRecord,
): Promise<ChildInfo[]> {
  const children = await liveMetadata(env, parent);
  const records = await recordsOfListed(
    env,
    parent,
    children,
    (child) => child.scope === undefined || !namesClient(parentOf(child)),
  );
  return children
    .filter((child) => {
      const read = records.get(child.id);
      const listed = parentOf(child);
      const bound = namesClient(listed) || !read ? listed : parentOf(read);
      return sameClient(bound, record);
    })
    .flatMap((child) => listedInfo(child, records));
}

/** Revokes one child token. Idempotent. */
export async function revokeChild(
  env: Cloudflare.Env,
  parent: string,
  id: string,
): Promise<void> {
  validateChildId(id);
  await env.CONFIG.delete(keyOf(parent, id));
  cache.delete(keyOf(parent, id));
  await mintRelease(env, parent, id);
}

/**
 * Deletes every child record of a client being deleted. Best effort:
 * authentication refuses them anyway once the parent's record is gone.
 */
export async function revokeChildren(
  env: Cloudflare.Env,
  parent: string,
): Promise<number> {
  const children = await liveMetadata(env, parent);
  await Promise.all(
    children.map(async (child) => {
      await env.CONFIG.delete(keyOf(parent, child.id));
      cache.delete(keyOf(parent, child.id));
    }),
  );
  await mintRelease(env, parent, null);
  return children.length;
}

async function readChild(
  env: Cloudflare.Env,
  key: string,
  beforeLookup: (() => Promise<void>) | undefined,
): Promise<ChildRecord | null> {
  const now = Date.now();
  const cached = cache.get(key);
  if (cached !== undefined && cached.until > now) {
    return cached.record;
  }
  const missed = misses.get(key);
  if (missed !== undefined && missed.until > now) {
    return null;
  }
  // A token seen live recently in this isolate is read again without the
  // failed-auth throttle, as a known client is (clients.ts readRecord):
  // guessers sharing its address cannot lock it out.
  const known =
    cached !== undefined && now - cached.until < KNOWN_CLIENT_WINDOW_MS;
  if (!known) {
    await beforeLookup?.();
  }
  const record = await env.CONFIG.get<ChildRecord>(key, {
    type: "json",
    cacheTtl: KV_CACHE_TTL_SECONDS,
  });
  const until = Date.now() + CACHE_TTL_MS;
  if (record === null) {
    cache.delete(key);
    remember(misses, MAX_CACHED_MISSES, key, { until });
  } else {
    misses.delete(key);
    remember(cache, MAX_CACHED, key, { record, until });
  }
  return record;
}

/**
 * The parent, scope, policy and delegation a child token stands for, or
 * null when it is not a valid, live child token: malformed, unknown, its
 * secret wrong (compared in constant time over SHA-256), expired, its
 * parent deleted or created again, or (were a record ever to say so) a
 * scope wider than its parent's.
 */
export async function clientOfChildToken(
  env: Cloudflare.Env,
  presented: string,
  beforeLookup?: () => Promise<void>,
): Promise<{
  readonly name: string;
  readonly scope: ClientScope;
  readonly policy: ClientPolicy;
  readonly delegation: Delegation;
  readonly id: string;
  readonly createdAt: number;
} | null> {
  const match = CHILD_TOKEN_PATTERN.exec(presented);
  if (match === null) {
    return null;
  }
  const parentName = match[1] ?? "";
  const id = match[2] ?? "";
  const [record, hash] = await Promise.all([
    readChild(env, keyOf(parentName, id), beforeLookup),
    sha256Hex(presented),
  ]);
  if (record === null || !digestsEqual(hash, record.hash)) {
    return null;
  }
  if (record.expiresAt <= Date.now()) {
    return null;
  }
  const parent = await clientByName(env, parentName, beforeLookup);
  if (
    parent === null ||
    !sameClient(parentOf(record), parent) ||
    scopeWithin(record.scope, parent.scope) !== null
  ) {
    return null;
  }
  return {
    name: parent.name,
    scope: record.scope,
    // The parent's approvals bind the child; it delegates nothing.
    policy: { ...parent.policy, delegation: false },
    id: parent.id,
    createdAt: parent.createdAt,
    delegation: {
      id: record.id,
      label: record.label,
      expiresAt: record.expiresAt,
      budget: record.budget,
    },
  };
}

/** For tests: forget cached records. */
export function clearChildCache(): void {
  cache.clear();
  misses.clear();
}
