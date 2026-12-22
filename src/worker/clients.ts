/**
 * Named API clients, each with its own data token, created and revoked by
 * an operator without a deploy.
 *
 * A client token looks like `sdb_<client>_<secret>`. The name in it says
 * which record to check, so authenticating is one lookup; the secret part
 * (32 random bytes) is what proves it. Only the SHA-256 of the whole token
 * is stored, in the CONFIG namespace under `client:<name>`, so neither KV
 * nor its backups hold a usable token. The token is shown once, when the
 * client is created.
 *
 * Revoking deletes the record. Workers KV is eventually consistent and
 * each Worker keeps what it read for a short while, so a revoked token can
 * keep working for up to about two minutes: a Worker's own copy (30
 * seconds), KV's edge cache (60 seconds) and KV's propagation to every
 * location (usually seconds, but Cloudflare promises no bound).
 *
 * `API_TOKEN` keeps working alongside these, as the client "default".
 *
 * A client may be scoped (see ClientScope): to keys under some prefixes,
 * to a level of ledger access, to ledger accounts under some prefixes, and
 * to reads only (`readOnly`). A client created without a scope may
 * use every key and the ledger, except creating system accounts (which
 * mint money): only the default token, and clients given ledger "system",
 * may do that.
 *
 * Every lookup runs whether or not the presented token is well formed, and
 * the comparison is constant-time, so timing says nothing about a token's
 * secret part. It can say which client names exist: a name whose record
 * (or miss) this Worker has cached answers without a KV read. Client names
 * are not secrets (they appear in logs and metrics); the secret is.
 */

import { clientIdOf, newClientId } from "../core/client-id";
import { CLIENT_RECORD_PREFIX } from "../core/credentials";
import { digestsEqual, sha256Hex } from "../core/digest";
import { DomainError } from "../core/errors";
import {
  isObject,
  MAX_ID_BYTES,
  MAX_KEY_BYTES,
  MAX_TRANSFER_MINOR,
  maxJsonArray,
  maxJsonString,
  validatePrefix,
} from "../core/validation";

/** Allowed client names: the same shape as caller names (see http.ts). */
export const CLIENT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The longest client name, in characters (as the pattern above says). */
export const MAX_CLIENT_NAME_LENGTH = 32;

/** The client name of the shared `API_TOKEN`. Not available for clients. */
export const DEFAULT_CLIENT = "default";

/**
 * The client name of ADMIN_TOKEN: what attribution records for the keys an
 * operator puts back (`POST /admin/restore-keys`).
 */
export const ADMIN_CLIENT = "admin";

/**
 * An account id prefix: the characters of an account id (validation.ts),
 * ending in a separator (`:` `.` `@` `_` `-`), so that it names whole
 * segments: "shop:" covers "shop:till-1" but not "shopify:till-1", which a
 * bare "shop" would. Required since account prefixes were introduced, so
 * no client was ever given another kind.
 */
export const ACCOUNT_PREFIX_PATTERN = /^[A-Za-z0-9_.:@-]*[_.:@-]$/;

const TOKEN_PATTERN = /^sdb_([a-z0-9][a-z0-9-]{0,31})_([A-Za-z0-9_-]{43})$/;
const KV_PREFIX = CLIENT_RECORD_PREFIX;
/** How long a Worker keeps a client record it read, in milliseconds. */
const CACHE_TTL_MS = 30_000;
/**
 * How long a previously verified client name is recognized after its record
 * expires so IP-level failed-auth throttling only gates unknown client names.
 */
export const KNOWN_CLIENT_WINDOW_MS = 10 * 60_000;
/** Bounded concurrency when fetching client records in listClients(). */
export const LIST_CONCURRENCY = 16;
/** Workers KV edge cache for client records, in seconds (its minimum). */
const KV_CACHE_TTL_SECONDS = 60;

/**
 * How much of the ledger a client may use: nothing, reading accounts and
 * entries, also opening user accounts and moving money, or also opening
 * system accounts (which may go negative: they mint money).
 */
export const LEDGER_ACCESS = ["none", "read", "write", "system"] as const;
export type LedgerAccess = (typeof LEDGER_ACCESS)[number];

/**
 * Which credential a request authenticated with: `API_TOKEN` (or its
 * `_NEXT`), a client token (`sdb_...`), a child token minted by a client
 * (`sdbt_...`, delegation.ts), a Workers OIDC token (oidc.ts), an
 * OAuth access token delegated from one of the first two (oauth.ts), or
 * `ADMIN_TOKEN`, which opens only /admin.
 */
export type CredentialKind =
  | "api-token"
  | "client-token"
  | "delegated-token"
  | "oidc"
  | "oauth"
  | "admin-token";

/** What a token may touch. */
export interface ClientScope {
  /** Key prefixes it may read and write; null for every key. */
  readonly keys: readonly string[] | null;
  readonly ledger: LedgerAccess;
  /**
   * Ledger account id prefixes it may open, read and transfer out of; null
   * for every account. Absent in records from before account scopes, which
   * means every account.
   */
  readonly accounts: readonly string[] | null;
  /**
   * Whether it may only read: GET (and HEAD) routes and the POST routes
   * that write nothing. Any other request is refused, 403 `forbidden`,
   * before it is routed (`refuseWritesWhenReadOnly`, src/index.ts).
   * Absent in records from before read-only clients, which means false.
   */
  readonly readOnly: boolean;
}

/** The default token's, and the admin token's: everything. */
export const FULL_SCOPE: ClientScope = {
  keys: null,
  ledger: "system",
  accounts: null,
  readOnly: false,
};
/** Before authentication: nothing. */
export const NO_SCOPE: ClientScope = {
  keys: [],
  ledger: "none",
  accounts: [],
  readOnly: true,
};
/** A client created without a scope (and every client from before scopes). */
export const UNSCOPED_CLIENT: ClientScope = {
  keys: null,
  ledger: "write",
  accounts: null,
  readOnly: false,
};

/** Most key prefixes, or account id prefixes, one client may be given. */
export const MAX_SCOPE_PREFIXES = 20;

/**
 * Transfers that wait for an operator's approval (approvals.ts): those
 * of more than `transferOverMinor` out of an account under `accounts`
 * (every account when null). They are held, not executed, until an
 * operator approves (`POST /admin/approvals/<id>/approve`), rejects, or
 * `ttlSeconds` pass.
 */
export interface ApprovalPolicy {
  readonly transferOverMinor: number;
  readonly accounts: readonly string[] | null;
  readonly ttlSeconds: number;
}

/**
 * What a client may spend and write per fixed UTC window, counted in its
 * Budget object (src/budget/budget.ts); null for no limit.
 */
export interface BudgetPolicy {
  /** Minor units its transfers may move out per UTC day. */
  readonly transferMinorPerDay: number | null;
  /** Write requests per UTC hour. */
  readonly writesPerHour: number | null;
}

/**
 * Key prefixes under which a client's writes need an operator's review
 * (src/routes/changesets.ts): a direct write of a key under one (PUT or
 * DELETE /kv/<key>, a commit, an undo, and their dry runs) is refused
 * with 403 `changeset_required`; the client stages a change set instead.
 */
export interface ChangesetPolicy {
  readonly prefixes: readonly string[];
}

/**
 * The operator's guard rails on a client, beyond its scope. Absent in
 * records from before policies, which means none: no approvals, no
 * budget, no delegation (expand-then-contract).
 */
export interface ClientPolicy {
  readonly approval: ApprovalPolicy | null;
  readonly budget: BudgetPolicy | null;
  /** Whether its token may mint short-lived child tokens (delegation.ts). */
  readonly delegation: boolean;
  /**
   * Prefixes whose writes go through change sets; null for none. Absent
   * from records from before change sets: none.
   */
  readonly requireChangesets: ChangesetPolicy | null;
  /**
   * Whether every write of the client is admitted by its Budget object
   * (src/worker/gate.ts), so that a suspension stops its next write at
   * once and `suspend` waits for its writes in flight. A client with a
   * write budget always is; one without pays a Durable Object round trip
   * per write for it. Absent from older records: false.
   */
  readonly exactSuspension: boolean;
}

/**
 * A short-lived child token's own facts (delegation.ts): it authenticates
 * as its parent client, with its own, narrower, scope and budget.
 */
export interface Delegation {
  /** The token's id: 16 hex digits, not a secret. */
  readonly id: string;
  readonly label: string;
  /** When it stops working, in epoch milliseconds. */
  readonly expiresAt: number;
  /** Its own budget, counted besides its parent's; null for none. */
  readonly budget: BudgetPolicy | null;
}

/** No guard rails beyond the scope: the default token's, and old records'. */
export const NO_POLICY: ClientPolicy = {
  approval: null,
  budget: null,
  delegation: false,
  requireChangesets: null,
  exactSuspension: false,
};

/** How long an approval waits when the policy names no time, in seconds. */
export const DEFAULT_APPROVAL_TTL_SECONDS = 24 * 60 * 60;
/** The longest an approval may wait, in seconds. */
export const MAX_APPROVAL_TTL_SECONDS = 7 * 24 * 60 * 60;
/** The shortest an approval may wait, in seconds. */
export const MIN_APPROVAL_TTL_SECONDS = 60;

/**
 * Validates a budget as an operator, or a client minting a child token,
 * gives it. One with no figure is no budget (null).
 * @throws DomainError `invalid_request`.
 */
export function validateBudget(
  raw: unknown,
  label: string,
): BudgetPolicy | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!isObject(raw)) {
    throw new DomainError("invalid_request", `${label} must be an object`);
  }
  const { transferMinorPerDay, writesPerHour, ...rest } = raw;
  if (Object.keys(rest).length > 0) {
    throw new DomainError(
      "invalid_request",
      `${label} takes only transferMinorPerDay and writesPerHour`,
    );
  }
  const figure = (value: unknown, name: string): number | null => {
    if (value === undefined || value === null) {
      return null;
    }
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw new DomainError(
        "invalid_request",
        `${label}.${name} must be null or a non-negative integer`,
      );
    }
    return value;
  };
  const budget: BudgetPolicy = {
    transferMinorPerDay: figure(transferMinorPerDay, "transferMinorPerDay"),
    writesPerHour: figure(writesPerHour, "writesPerHour"),
  };
  return budget.transferMinorPerDay === null && budget.writesPerHour === null
    ? null
    : budget;
}

/** Validates account id prefixes (`label` names them in the error). */
export function validateAccountPrefixes(
  accounts: unknown,
  label: string,
): string[] | null {
  if (accounts === undefined || accounts === null) {
    return null;
  }
  if (
    !Array.isArray(accounts) ||
    accounts.length === 0 ||
    accounts.length > MAX_SCOPE_PREFIXES ||
    !accounts.every(
      (prefix) =>
        typeof prefix === "string" &&
        prefix.length > 0 &&
        prefix.length <= MAX_ID_BYTES &&
        ACCOUNT_PREFIX_PATTERN.test(prefix),
    )
  ) {
    throw new DomainError(
      "invalid_request",
      `${label} must be null or 1 to ${MAX_SCOPE_PREFIXES} account id prefixes, each ending in one of : . @ _ -`,
    );
  }
  return [...(accounts as string[])];
}

function validateApproval(raw: unknown): ApprovalPolicy | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!isObject(raw)) {
    throw new DomainError(
      "invalid_request",
      "policy.approval must be an object",
    );
  }
  const { transferOverMinor, accounts, ttlSeconds, ...rest } = raw;
  if (Object.keys(rest).length > 0) {
    throw new DomainError(
      "invalid_request",
      "policy.approval takes only transferOverMinor, accounts and ttlSeconds",
    );
  }
  if (
    typeof transferOverMinor !== "number" ||
    !Number.isSafeInteger(transferOverMinor) ||
    transferOverMinor < 0 ||
    transferOverMinor > MAX_TRANSFER_MINOR
  ) {
    throw new DomainError(
      "invalid_request",
      `policy.approval.transferOverMinor must be an integer from 0 to ${MAX_TRANSFER_MINOR}`,
    );
  }
  const ttl = ttlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS;
  if (
    typeof ttl !== "number" ||
    !Number.isSafeInteger(ttl) ||
    ttl < MIN_APPROVAL_TTL_SECONDS ||
    ttl > MAX_APPROVAL_TTL_SECONDS
  ) {
    throw new DomainError(
      "invalid_request",
      `policy.approval.ttlSeconds must be an integer from ${MIN_APPROVAL_TTL_SECONDS} to ${MAX_APPROVAL_TTL_SECONDS}`,
    );
  }
  return {
    transferOverMinor,
    accounts: validateAccountPrefixes(accounts, "policy.approval.accounts"),
    ttlSeconds: ttl,
  };
}

/** Validates `policy.requireChangesets`: `{ prefixes: [...] }` or null. */
function validateChangesetPolicy(raw: unknown): ChangesetPolicy | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!isObject(raw)) {
    throw new DomainError(
      "invalid_request",
      "policy.requireChangesets must be an object",
    );
  }
  const { prefixes, ...rest } = raw;
  if (Object.keys(rest).length > 0) {
    throw new DomainError(
      "invalid_request",
      "policy.requireChangesets takes only prefixes",
    );
  }
  if (
    !Array.isArray(prefixes) ||
    prefixes.length === 0 ||
    prefixes.length > MAX_SCOPE_PREFIXES ||
    !prefixes.every(
      (prefix): prefix is string =>
        typeof prefix === "string" && prefix.length > 0,
    )
  ) {
    throw new DomainError(
      "invalid_request",
      `policy.requireChangesets.prefixes must be 1 to ${MAX_SCOPE_PREFIXES} non-empty key prefixes`,
    );
  }
  for (const prefix of prefixes) {
    validatePrefix(prefix);
  }
  return { prefixes: [...prefixes] };
}

/**
 * Validates a policy as `POST /admin/clients` takes it.
 * @throws DomainError `invalid_request`.
 */
export function validatePolicy(raw: unknown): ClientPolicy {
  if (raw === undefined || raw === null) {
    return NO_POLICY;
  }
  if (!isObject(raw)) {
    throw new DomainError("invalid_request", "policy must be an object");
  }
  const {
    approval,
    budget,
    delegation,
    requireChangesets,
    exactSuspension,
    ...rest
  } = raw;
  if (Object.keys(rest).length > 0) {
    throw new DomainError(
      "invalid_request",
      `policy takes only approval, budget, delegation, requireChangesets and exactSuspension, not ${Object.keys(rest).join(", ")}`,
    );
  }
  if (delegation !== undefined && typeof delegation !== "boolean") {
    throw new DomainError(
      "invalid_request",
      "policy.delegation must be true or false",
    );
  }
  if (exactSuspension !== undefined && typeof exactSuspension !== "boolean") {
    throw new DomainError(
      "invalid_request",
      "policy.exactSuspension must be true or false",
    );
  }
  return {
    approval: validateApproval(approval),
    budget: validateBudget(budget, "policy.budget"),
    delegation: delegation === true,
    requireChangesets: validateChangesetPolicy(requireChangesets),
    exactSuspension: exactSuspension === true,
  };
}

/** A stored policy as it is enforced: what an older record lacks is none. */
function storedPolicy(policy: Partial<ClientPolicy> | undefined): ClientPolicy {
  return {
    approval: policy?.approval ?? null,
    budget: policy?.budget ?? null,
    // Only `true` lets a client delegate.
    delegation: policy?.delegation === true,
    requireChangesets: policy?.requireChangesets ?? null,
    exactSuspension: policy?.exactSuspension === true,
  };
}

/**
 * The approval policy a transfer of `amount` out of `fromAccount` waits
 * under, or null when it needs none.
 */
export function needsApproval(
  policy: ClientPolicy,
  fromAccount: string,
  amount: number,
): ApprovalPolicy | null {
  const approval = policy.approval;
  if (approval === null || amount <= approval.transferOverMinor) {
    return null;
  }
  if (
    approval.accounts !== null &&
    !approval.accounts.some((prefix) => fromAccount.startsWith(prefix))
  ) {
    return null;
  }
  return approval;
}

/**
 * The largest body POST /admin/clients reads: `{ "name", "scope" }` with
 * the longest name and scope validateScope accepts, every string at its
 * longest JSON, plus room for the field names and punctuation. A body
 * with whitespace on top may pass it (413).
 */
export const MAX_CREATE_CLIENT_BODY_BYTES =
  512 +
  maxJsonString(32) +
  maxJsonArray(MAX_SCOPE_PREFIXES, MAX_KEY_BYTES) +
  maxJsonString("system".length) +
  // The scope's account prefixes, and the approval policy's.
  2 * maxJsonArray(MAX_SCOPE_PREFIXES, MAX_ID_BYTES) +
  // The key prefixes that need change sets.
  maxJsonArray(MAX_SCOPE_PREFIXES, MAX_KEY_BYTES);

/** A stored scope as it is enforced: what an older record lacks is "all". */
function storedScope(scope: Partial<ClientScope> | undefined): ClientScope {
  return {
    // semguard: -scope-prefixes-validated -- a stored record's, checked by validateScope when it was written
    keys: scope?.keys ?? UNSCOPED_CLIENT.keys,
    ledger: scope?.ledger ?? UNSCOPED_CLIENT.ledger,
    accounts: scope?.accounts ?? null,
    // Only `true` makes a client read-only; a record from before the flag
    // has none and stays read-write (expand-then-contract).
    readOnly: scope?.readOnly === true,
  };
}

/** A client as operators see it. Never includes a token or its hash. */
export interface ClientInfo {
  readonly name: string;
  readonly createdAt: number;
  readonly scope: ClientScope;
  readonly policy: ClientPolicy;
}

interface ClientRecord {
  readonly hash: string;
  /**
   * The client's id (src/core/client-id.ts); absent in records from
   * before ids, which read as one derived from `createdAt`.
   */
  readonly id?: string;
  /** Still written, for the release before ids (expand-then-contract). */
  readonly createdAt: number;
  readonly scope?: Partial<ClientScope>;
  /** Absent in records from before policies: none. */
  readonly policy?: Partial<ClientPolicy>;
}

/** Most client records one Worker keeps in memory. */
const MAX_CACHED_RECORDS = 1_000;
/**
 * Most names one Worker remembers as having no record. Kept apart from the
 * records, so that tokens naming made-up clients (which anyone can send)
 * never push real clients' records out.
 */
const MAX_CACHED_MISSES = 100;

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** Per-isolate copies of client records that exist. */
const cache = new Map<
  string,
  { readonly record: ClientRecord; readonly until: number }
>();
/** Per-isolate memory of names that have no record. */
const misses = new Map<string, { readonly until: number }>();

/** Adds an entry, making way by dropping the oldest when full. */
export function remember<T>(
  entries: Map<string, T>,
  max: number,
  name: string,
  entry: T,
): void {
  entries.delete(name);
  if (entries.size >= max) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) {
      entries.delete(oldest);
    }
  }
  entries.set(name, entry);
}

async function readRecord(
  env: Cloudflare.Env,
  name: string,
  beforeLookup: (() => Promise<void>) | undefined,
): Promise<ClientRecord | null> {
  const now = Date.now();
  const cached = cache.get(name);
  if (cached !== undefined && cached.until > now) {
    return cached.record;
  }
  const missed = misses.get(name);
  if (missed !== undefined && missed.until > now) {
    return null;
  }
  // Skip IP-level failed-auth throttling when refreshing a known client name
  // seen recently in this isolate, so shared-IP attackers cannot DoS it.
  const knownClient =
    cached !== undefined && now - cached.until < KNOWN_CLIENT_WINDOW_MS;
  if (!knownClient) {
    await beforeLookup?.();
  }
  const record = await env.CONFIG.get<ClientRecord>(`${KV_PREFIX}${name}`, {
    type: "json",
    cacheTtl: KV_CACHE_TTL_SECONDS,
  });
  // Both bounded: any well-formed token, valid or not, names a record to
  // look up, so the oldest entries make way for new ones.
  const until = Date.now() + CACHE_TTL_MS;
  if (record === null) {
    cache.delete(name);
    remember(misses, MAX_CACHED_MISSES, name, { until });
  } else {
    misses.delete(name);
    remember(cache, MAX_CACHED_RECORDS, name, { record, until });
  }
  return record;
}

/**
 * The client a token belongs to, and its scope, or null when it is not a
 * valid client token.
 */
export async function clientOfToken(
  env: Cloudflare.Env,
  presented: string,
  beforeLookup?: () => Promise<void>,
): Promise<{
  readonly name: string;
  readonly scope: ClientScope;
  readonly policy: ClientPolicy;
  /** The record's id (client-id.ts): the one whose hash matched the token. */
  readonly id: string;
  /** The record's creation time. */
  readonly createdAt: number;
} | null> {
  const match = TOKEN_PATTERN.exec(presented);
  // A malformed token names no client, so no record is looked up for it:
  // before, it looked up the default name's (which never exists) without
  // waiting for `beforeLookup`, so a throttled address could still cost
  // KV reads once that miss expired or was pushed out (found by the
  // security audit). The token format is public, so answering a malformed
  // one sooner tells a caller nothing. A well-formed one waits for
  // `beforeLookup` (the throttle on a guessing address, src/index.ts).
  if (match === null) {
    return null;
  }
  const name = match[1] ?? DEFAULT_CLIENT;
  const [record, hash] = await Promise.all([
    readRecord(env, name, beforeLookup),
    sha256Hex(presented),
  ]);
  if (record === null) {
    return null;
  }
  // Both are 64 hex digits; compared in constant time.
  return digestsEqual(hash, record.hash)
    ? {
        name,
        scope: storedScope(record.scope),
        policy: storedPolicy(record.policy),
        id: clientIdOf(record),
        createdAt: record.createdAt,
      }
    : null;
}

/**
 * The client of that name, its scope, its id and when it was created, or
 * null when it has no record. For a caller already proven to be that
 * client some other way (a Workers OIDC token, oidc.ts): the record's
 * presence, and its id, are what keep a revoked client out.
 */
export async function clientByName(
  env: Cloudflare.Env,
  name: string,
  beforeLookup?: () => Promise<void>,
): Promise<{
  readonly name: string;
  readonly scope: ClientScope;
  readonly id: string;
  readonly createdAt: number;
  readonly policy: ClientPolicy;
} | null> {
  const record = await readRecord(env, name, beforeLookup);
  return record === null
    ? null
    : {
        name,
        scope: storedScope(record.scope),
        id: clientIdOf(record),
        createdAt: record.createdAt,
        policy: storedPolicy(record.policy),
      };
}

/**
 * Names the tokens of the deployment itself use: "default" for API_TOKEN,
 * "admin" for ADMIN_TOKEN. A client with one of them would share their rate
 * limit and their label in logs and metrics.
 */
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  DEFAULT_CLIENT,
  ADMIN_CLIENT,
]);

/** A client name an operator may give: well formed and not reserved. */
export function validateName(name: unknown): string {
  if (
    typeof name !== "string" ||
    !CLIENT_NAME_PATTERN.test(name) ||
    RESERVED_NAMES.has(name)
  ) {
    throw new DomainError(
      "invalid_request",
      `a client name is 1 to 32 lowercase letters, digits and dashes, not "${DEFAULT_CLIENT}" or "admin"`,
    );
  }
  return name;
}

/**
 * A client name as attribution records it (`by` of a change, an entry,
 * an account): "default" (API_TOKEN), "admin" (an operator's restore of
 * keys) or a client's own. For filters (`GET /kv-changes?by=`, an undo).
 * @throws DomainError `invalid_request` for anything else.
 */
export function validateClientName(name: unknown): string {
  if (name === DEFAULT_CLIENT || name === ADMIN_CLIENT) {
    return name;
  }
  return validateName(name);
}

/**
 * Workers KV's limit on a key's metadata, in bytes of its JSON. A record
 * keeps its scope in the metadata too (so a listing needs no reads) when
 * it fits; a longer scope is only in the record (see listClients).
 */
const MAX_METADATA_BYTES = 1024;

/** Whether KV takes `metadata` on a key (also delegation.ts's records). */
export function fitsMetadata(metadata: unknown): boolean {
  return (
    encoder.encode(JSON.stringify(metadata)).byteLength <= MAX_METADATA_BYTES
  );
}

/** What a client record's key carries for listings. */
interface ClientMetadata {
  readonly createdAt: number;
  /** Absent when it did not fit, and in records from before scopes. */
  readonly scope?: Partial<ClientScope>;
  /** Absent when it did not fit, and in records from before policies. */
  readonly policy?: Partial<ClientPolicy>;
}

function metadataOf(
  createdAt: number,
  scope: ClientScope,
  policy: ClientPolicy,
): ClientMetadata {
  const full: ClientMetadata = { createdAt, scope, policy };
  return fitsMetadata(full) ? full : { createdAt };
}

/**
 * Creates a client and returns its token, which is not stored and cannot
 * be shown again.
 *
 * Workers KV has no "put if absent", so two operators creating the same
 * name at once could both pass the check for an existing record. The
 * record is read back after it is written: one whose hash is not this
 * token's means another creation won, and this one answers
 * `client_exists` instead of handing out a token that no longer works.
 * That catches only a write that lands between this one's write and its
 * read-back: two creations whose writes both precede both reads (even in
 * one location; more often across locations, KV being eventually
 * consistent) both succeed, the later write replacing the earlier token.
 * So this usually, not always, answers one token; listing the clients
 * afterwards shows the record that stands (docs/api.md).
 * `beforeStored` runs once the request is valid and the name is free,
 * before the record is written: what must not happen for a refused one.
 * @throws DomainError `client_exists` when the name is taken.
 */
export async function createClient(
  env: Cloudflare.Env,
  rawName: unknown,
  rawScope?: unknown,
  rawPolicy?: unknown,
  beforeStored: (name: string) => Promise<unknown> = async () => undefined,
): Promise<{
  readonly name: string;
  readonly token: string;
  readonly scope: ClientScope;
  readonly policy: ClientPolicy;
}> {
  const name = validateName(rawName);
  const scope = validateScope(rawScope);
  const policy = validatePolicy(rawPolicy);
  const taken = () =>
    new DomainError(
      "client_exists",
      `client ${name} exists; delete it first to issue a new token`,
    );
  if ((await env.CONFIG.get(`${KV_PREFIX}${name}`)) !== null) {
    throw taken();
  }
  // Only now: a request refused above has changed nothing.
  await beforeStored(name);
  const token = `sdb_${name}_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const createdAt = Date.now();
  const record: ClientRecord = {
    hash: await sha256Hex(token),
    // The identity: two versions of a name are never the same client,
    // even when created in the same millisecond (client-id.ts).
    id: newClientId(),
    createdAt,
    scope,
    policy,
  };
  await env.CONFIG.put(`${KV_PREFIX}${name}`, JSON.stringify(record), {
    metadata: metadataOf(createdAt, scope, policy),
  });
  cache.delete(name);
  misses.delete(name);
  const stored = await env.CONFIG.get<ClientRecord>(`${KV_PREFIX}${name}`, {
    type: "json",
  });
  // Both are hashes of 64 hex digits, compared in constant time.
  if (!digestsEqual(record.hash, stored?.hash ?? "")) {
    throw taken();
  }
  return { name, token, scope, policy };
}

export function validateScope(raw: unknown): ClientScope {
  if (raw === undefined || raw === null) {
    return UNSCOPED_CLIENT;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new DomainError("invalid_request", "scope must be an object");
  }
  const { keys, ledger, accounts, readOnly, ...rest } = raw as Record<
    string,
    unknown
  >;
  if (Object.keys(rest).length > 0) {
    throw new DomainError(
      "invalid_request",
      `scope takes only keys, ledger, accounts and readOnly, not ${Object.keys(rest).join(", ")}`,
    );
  }
  if (readOnly !== undefined && typeof readOnly !== "boolean") {
    throw new DomainError(
      "invalid_request",
      "scope.readOnly must be true or false",
    );
  }
  const accountPrefixes = validateAccountPrefixes(accounts, "scope.accounts");
  if (
    keys !== undefined &&
    keys !== null &&
    (!Array.isArray(keys) ||
      keys.length === 0 ||
      keys.length > MAX_SCOPE_PREFIXES ||
      !keys.every((prefix) => typeof prefix === "string" && prefix.length > 0))
  ) {
    throw new DomainError(
      "invalid_request",
      `scope.keys must be null or 1 to ${MAX_SCOPE_PREFIXES} non-empty key prefixes`,
    );
  }
  if (Array.isArray(keys)) {
    // As a request's prefix is checked: well-formed Unicode (a lone
    // surrogate has no UTF-8, so no key could be addressed under it) and
    // at most a key's length.
    for (const prefix of keys) {
      validatePrefix(String(prefix));
    }
  }
  // Inside a scope, a ledger access left out is none, not the widest:
  // a scope that names only key prefixes means only those keys.
  const access = ledger ?? "none";
  if (!LEDGER_ACCESS.some((level) => level === access)) {
    throw new DomainError(
      "invalid_request",
      `scope.ledger must be one of: ${LEDGER_ACCESS.join(", ")}`,
    );
  }
  return {
    keys: keys === undefined || keys === null ? null : [...(keys as string[])],
    ledger: access as LedgerAccess,
    accounts: accountPrefixes,
    readOnly: readOnly === true,
  };
}

/**
 * Revokes a client. Idempotent: the key is deleted whether or not this
 * Worker sees it, since a read here may be served from a cached "absent"
 * (KV caches misses at the edge), which must not leave the token valid.
 */
export async function deleteClient(
  env: Cloudflare.Env,
  rawName: unknown,
): Promise<void> {
  const name = validateName(rawName);
  await env.CONFIG.delete(`${KV_PREFIX}${name}`);
  cache.delete(name);
}

/**
 * Lists every client, by name. A scope is read from the record's metadata;
 * a record whose metadata has none (a scope too long for it, or a record
 * from before scopes, which reads as unscoped either way) is read itself.
 */
export async function listClients(env: Cloudflare.Env): Promise<ClientInfo[]> {
  const clients: ClientInfo[] = [];
  let cursor: string | undefined;
  do {
    // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page
    const page = await env.CONFIG.list<ClientMetadata>({
      prefix: KV_PREFIX,
      ...(cursor === undefined ? {} : { cursor }),
    });
    // Metadata that has the scope has the policy too, when there is one:
    // metadataOf keeps both or neither.
    const missing = page.keys.filter(
      (key) => key.metadata?.scope === undefined,
    );
    const fetched = new Map<
      string,
      {
        readonly scope: Partial<ClientScope> | undefined;
        readonly policy: Partial<ClientPolicy> | undefined;
      }
    >();
    for (let i = 0; i < missing.length; i += LIST_CONCURRENCY) {
      const batch = missing.slice(i, i + LIST_CONCURRENCY);
      // semguard: -typescript/no-await-in-loop -- one bounded batch of LIST_CONCURRENCY record reads at a time
      const records = await Promise.all(
        batch.map((key) =>
          env.CONFIG.get<ClientRecord>(key.name, { type: "json" }),
        ),
      );
      batch.forEach((key, index) => {
        fetched.set(key.name, {
          scope: records[index]?.scope,
          policy: records[index]?.policy,
        });
      });
    }
    for (const key of page.keys) {
      const read = fetched.get(key.name);
      const scope = key.metadata?.scope ?? read?.scope;
      const policy =
        key.metadata?.scope !== undefined ? key.metadata.policy : read?.policy;
      clients.push({
        name: key.name.slice(KV_PREFIX.length),
        createdAt: key.metadata?.createdAt ?? 0,
        scope: storedScope(scope),
        policy: storedPolicy(policy),
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);
  return clients;
}

/** For tests: forget cached records. */
export function clearClientCache(): void {
  cache.clear();
  misses.clear();
}
