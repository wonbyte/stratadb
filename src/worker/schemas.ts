/**
 * JSON Schemas per key prefix (core/json-schema.ts): stored by the
 * operator, enforced on key-value writes in the Worker before any shard
 * is called.
 *
 * Storage: one document in Workers KV's CONFIG namespace
 * (`key-schemas`), as the runtime configuration is (core/config.ts):
 * read on the write path, changed rarely, and an isolate keeps its copy
 * for SCHEMA_CACHE_TTL_MS, so a change reaches every location within
 * about a minute (KV's propagation, then the cache). Bounded:
 * MAX_SCHEMAS prefixes, each schema at most MAX_SCHEMA_BYTES as JSON.
 * One document, so an operator's change is a read, a change and a write:
 * two operators changing schemas within a minute of each other, from
 * different places, can lose one change (the answer of each lists the
 * whole set as stored, and `GET /admin/schemas` shows it).
 *
 * Enforcement (`requireValidValues`): the longest stored prefix a key
 * starts with that has an enforced schema picks it; a key under none is not checked. The
 * value must be UTF-8 text that parses as JSON and is valid; otherwise
 * 422 `schema_violation`, whose `details.violations` name the key, a JSON
 * Pointer into the value and the keyword, never the value (and nothing
 * of it is logged, G1). A value larger than MAX_VALIDATED_BYTES under a
 * schema is refused: it is not parsed at all. Schemas are a guard on
 * data quality, against an agent's mistakes, not a security boundary:
 * the operator's own routes (restore-keys) and an undo (which puts back
 * what was accepted before, docs/api.md "Undo") are not checked.
 *
 * Two modes per prefix: the `schema` is enforced; a `candidate` (PUT
 * with `?mode=warn`) is only checked, its violations reported to the
 * writer as warnings (header SCHEMA_WARNINGS_HEADER, and in a change
 * set's diff) without refusing anything. An operator stages a new schema
 * as a candidate, watches the warnings, then stores it with
 * `?mode=enforce`, which replaces the schema and clears the candidate.
 *
 * Fails closed: if KV cannot be read, the last copy this isolate saw is
 * used; with none at all, a write is refused (503 `unavailable`), so a
 * KV outage never lets an unchecked write through on a fresh isolate.
 */

import { DomainError } from "../core/errors";
import {
  compileSchema,
  summarizeSchema,
  patternBudget,
  validateJson,
  type PatternBudget,
  MAX_VIOLATIONS,
  type SchemaNode,
  type Violation,
} from "../core/json-schema";
import { errorNameFields, log } from "../core/log";
import { isObject, utf8ByteLength, validatePrefix } from "../core/validation";
import { compareKeys } from "../kv/kv";
import type { RequestContext } from "./http";

/** The KV key of the schema document. */
export const SCHEMAS_KV_KEY = "key-schemas";

/** Most prefixes with a schema. */
export const MAX_SCHEMAS = 64;

/** Largest schema, as JSON, in bytes. */
export const MAX_SCHEMA_BYTES = 16 * 1024;

/** Largest value validated; a larger one under a schema is refused. */
export const MAX_VALIDATED_BYTES = 1024 * 1024;

/** How long an isolate keeps the schemas before reading KV again. */
export const SCHEMA_CACHE_TTL_MS = 30_000;

/** How soon a failed read is tried again, in milliseconds. */
const SCHEMA_FAILURE_TTL_MS = 5_000;

/** The response header that counts a write's schema warnings. */
export const SCHEMA_WARNINGS_HEADER = "X-Stratadb-Schema-Warnings";

/** How a schema is applied: refused on violation, or only reported. */
export type SchemaMode = "enforce" | "warn";

/** A prefix's schemas as stored and listed. */
export interface StoredSchema {
  readonly prefix: string;
  /** The enforced schema; null when the prefix has only a candidate. */
  readonly schema: unknown;
  /** The candidate, checked for warnings only; null for none. */
  readonly candidate: unknown;
  readonly updatedAt: number;
}

/** One prefix's schemas, compiled. */
export interface SchemaEntry extends StoredSchema {
  readonly compiled: SchemaNode | null;
  readonly compiledCandidate: SchemaNode | null;
}

/** The stored schemas, compiled, longest prefix first. */
export interface SchemaSet {
  readonly entries: readonly SchemaEntry[];
}

const EMPTY: SchemaSet = { entries: [] };

let cached: { set: SchemaSet; loadedAt: number } | null = null;

/** Forgets this isolate's copy. For tests. */
export function clearSchemaCache(): void {
  cached = null;
}

/**
 * A schema prefix, as a path or query names it: a non-empty key prefix.
 * @throws DomainError `invalid_request`.
 */
export function validateSchemaPrefix(prefix: unknown): string {
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new DomainError(
      "invalid_request",
      "a schema prefix must be a non-empty key prefix",
    );
  }
  validatePrefix(prefix);
  return prefix;
}

/** A stored schema or candidate: null (none) stays null. */
function compiledOf(raw: unknown): SchemaNode | null {
  return raw === null || raw === undefined ? null : compileSchema(raw);
}

/** Interprets the stored document; entries that do not compile are dropped. */
function parseSet(raw: unknown): SchemaSet {
  if (!isObject(raw) || !Array.isArray(raw["schemas"])) {
    return EMPTY;
  }
  const entries: SchemaEntry[] = [];
  for (const item of raw["schemas"]) {
    if (!isObject(item) || typeof item["prefix"] !== "string") {
      continue;
    }
    try {
      const schema = item["schema"] ?? null;
      const candidate = item["candidate"] ?? null;
      if (schema === null && candidate === null) {
        continue;
      }
      entries.push({
        prefix: item["prefix"],
        schema,
        candidate,
        updatedAt:
          typeof item["updatedAt"] === "number" ? item["updatedAt"] : 0,
        compiled: compiledOf(schema),
        compiledCandidate: compiledOf(candidate),
      });
    } catch (error) {
      // Stored after compiling: only a schema of a newer or older Worker
      // could fail here. Never its text (it may quote the schema).
      log(
        "warn",
        "a stored schema does not compile; it is not enforced",
        errorNameFields(error),
      );
    }
  }
  entries.sort((a, b) => b.prefix.length - a.prefix.length);
  return { entries };
}

/** Reads the document from KV, uncached. */
async function readSet(env: Cloudflare.Env): Promise<SchemaSet> {
  return parseSet(await env.CONFIG.get(SCHEMAS_KV_KEY, "json"));
}

/**
 * The schemas, from this isolate's copy when it is fresh.
 * @throws DomainError `unavailable` when KV cannot be read and this
 *   isolate has never read it.
 */
export async function loadSchemas(env: Cloudflare.Env): Promise<SchemaSet> {
  // Date.now() is used for cache expiry only.
  const now = Date.now();
  if (cached !== null && now - cached.loadedAt < SCHEMA_CACHE_TTL_MS) {
    return cached.set;
  }
  try {
    const set = await readSet(env);
    cached = { set, loadedAt: now };
    return set;
  } catch (error) {
    log("warn", "key schemas unavailable", errorNameFields(error));
    if (cached === null) {
      throw new DomainError(
        "unavailable",
        "the key schemas cannot be read just now, so nothing was written; retry later",
      );
    }
    cached = {
      set: cached.set,
      loadedAt: now - SCHEMA_CACHE_TTL_MS + SCHEMA_FAILURE_TTL_MS,
    };
    return cached.set;
  }
}

/** The schema that applies to `key`: its longest prefix's, or null. */
export function schemaFor(set: SchemaSet, key: string): SchemaNode | null {
  return (
    set.entries.find(
      (entry) => entry.compiled !== null && key.startsWith(entry.prefix),
    )?.compiled ?? null
  );
}

/**
 * The candidate that applies to `key`: the longest prefix's that has
 * one, or null. Chosen apart from the enforced schema, so staging a
 * candidate under a longer prefix never lifts a shorter one's schema.
 */
export function candidateFor(set: SchemaSet, key: string): SchemaNode | null {
  return (
    set.entries.find(
      (entry) =>
        entry.compiledCandidate !== null && key.startsWith(entry.prefix),
    )?.compiledCandidate ?? null
  );
}

/** The stored schemas as an operator lists them, in prefix order. */
export function listedSchemas(set: SchemaSet): StoredSchema[] {
  return set.entries
    .map(({ prefix, schema, candidate, updatedAt }) => ({
      prefix,
      schema,
      candidate,
      updatedAt,
    }))
    .sort((a, b) => compareKeys(a.prefix, b.prefix));
}

/** A prefix's schemas as GET /schemas shows them to agents. */
export interface DescribedSchema extends StoredSchema {
  /** The enforced schema in plain lines (core/json-schema.ts). */
  readonly summary: readonly string[];
  /** The candidate's, when there is one. */
  readonly candidateSummary?: readonly string[];
}

/** The stored schemas with their summaries, in prefix order. */
export function describedSchemas(set: SchemaSet): DescribedSchema[] {
  return [...set.entries]
    .sort((a, b) => compareKeys(a.prefix, b.prefix))
    .map((entry) => ({
      prefix: entry.prefix,
      schema: entry.schema,
      candidate: entry.candidate,
      updatedAt: entry.updatedAt,
      summary: entry.compiled === null ? [] : summarizeSchema(entry.compiled),
      ...(entry.compiledCandidate === null
        ? {}
        : { candidateSummary: summarizeSchema(entry.compiledCandidate) }),
    }));
}

/** Writes the document and refreshes this isolate's copy. */
async function writeSet(
  env: Cloudflare.Env,
  schemas: readonly StoredSchema[],
): Promise<SchemaSet> {
  const document = { schemas };
  await env.CONFIG.put(SCHEMAS_KV_KEY, JSON.stringify(document));
  const set = parseSet(document);
  cached = { set, loadedAt: Date.now() };
  return set;
}

/**
 * Stores the schema of a prefix, after compiling it: `enforce` replaces
 * the enforced schema and clears any candidate; `warn` sets the
 * candidate and keeps the enforced schema.
 * @throws DomainError `invalid_request` for a schema that does not
 *   compile, is too large, or one prefix too many.
 */
export async function saveSchema(
  env: Cloudflare.Env,
  rawPrefix: unknown,
  schema: unknown,
  mode: SchemaMode,
): Promise<StoredSchema[]> {
  const prefix = validateSchemaPrefix(rawPrefix);
  const text = JSON.stringify(schema);
  if (utf8ByteLength(text) > MAX_SCHEMA_BYTES) {
    throw new DomainError(
      "invalid_request",
      `a schema may be at most ${MAX_SCHEMA_BYTES} bytes of JSON`,
    );
  }
  if (schema === null) {
    throw new DomainError(
      "invalid_request",
      "a schema is an object or a boolean, not null",
    );
  }
  compileSchema(schema);
  const all = listedSchemas(await readSet(env));
  const existing = all.find((entry) => entry.prefix === prefix) ?? null;
  const current = all.filter((entry) => entry.prefix !== prefix);
  if (current.length >= MAX_SCHEMAS) {
    throw new DomainError(
      "invalid_request",
      `at most ${MAX_SCHEMAS} prefixes may have a schema; delete one first`,
    );
  }
  const updatedAt = Date.now();
  const entry: StoredSchema =
    mode === "enforce"
      ? { prefix, schema, candidate: null, updatedAt }
      : {
          prefix,
          schema: existing?.schema ?? null,
          candidate: schema,
          updatedAt,
        };
  return listedSchemas(await writeSet(env, [...current, entry]));
}

/**
 * Deletes the schemas of a prefix: both (`enforce`, the default), or the
 * candidate only (`warn`).
 * @returns whether there was something to delete.
 */
export async function deleteSchema(
  env: Cloudflare.Env,
  rawPrefix: unknown,
  mode: SchemaMode,
): Promise<boolean> {
  const prefix = validateSchemaPrefix(rawPrefix);
  const current = listedSchemas(await readSet(env));
  const existing = current.find((entry) => entry.prefix === prefix) ?? null;
  if (existing === null || (mode === "warn" && existing.candidate === null)) {
    return false;
  }
  const kept = current.filter((entry) => entry.prefix !== prefix);
  if (mode === "warn" && existing.schema !== null) {
    kept.push({ ...existing, candidate: null, updatedAt: Date.now() });
  }
  await writeSet(env, kept);
  return true;
}

/** A value to check: its key, and its text (null when not UTF-8). */
export interface CheckedValue {
  readonly key: string;
  readonly text: string | null;
  /** Its size in bytes. */
  readonly size: number;
}

/** A violation of one key's value, as the error's details list it. */
export interface KeyViolation extends Violation {
  readonly key: string;
}

/** The violations of one value against its key's schema (none: valid). */
export function violationsOf(
  set: SchemaSet,
  value: CheckedValue,
  budget: PatternBudget | null = null,
): KeyViolation[] {
  return checkAgainst(schemaFor(set, value.key), value, budget);
}

/** The violations of one value against its key's candidate: warnings. */
export function warningsOf(
  set: SchemaSet,
  value: CheckedValue,
  budget: PatternBudget | null = null,
): KeyViolation[] {
  return checkAgainst(candidateFor(set, value.key), value, budget);
}

function checkAgainst(
  schema: SchemaNode | null,
  value: CheckedValue,
  budget: PatternBudget | null,
): KeyViolation[] {
  if (schema === null) {
    return [];
  }
  const at = (violation: Violation): KeyViolation => ({
    key: value.key,
    ...violation,
  });
  if (value.size > MAX_VALIDATED_BYTES) {
    return [
      at({
        path: "",
        keyword: "size",
        message: `a value under a schema may be at most ${MAX_VALIDATED_BYTES} bytes to be checked`,
      }),
    ];
  }
  if (value.text === null) {
    return [at({ path: "", keyword: "json", message: "is not UTF-8 text" })];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.text);
  } catch {
    return [at({ path: "", keyword: "json", message: "is not valid JSON" })];
  }
  return validateJson(schema, parsed, budget).map(at);
}

/**
 * Checks values against their keys' schemas, before anything is written.
 * @returns the candidates' violations (warnings), at most MAX_VIOLATIONS.
 * @throws DomainError `schema_violation` listing at most MAX_VIOLATIONS
 *   violations (key, path, keyword, message: never the value).
 */
export async function requireValidValues(
  ctx: RequestContext,
  values: readonly CheckedValue[],
): Promise<KeyViolation[]> {
  if (values.length === 0) {
    return [];
  }
  const set = await loadSchemas(ctx.env);
  if (set.entries.length === 0) {
    return [];
  }
  return checkValues(set, values);
}

/**
 * Checks values against a set: throws on violations of the enforced
 * schemas, returns the candidates' (at most MAX_VIOLATIONS each). The
 * values share one budget of pattern steps, so that a request of many
 * long values costs no more than a few of them.
 * @throws DomainError `schema_violation`.
 */
export function checkValues(
  set: SchemaSet,
  values: readonly CheckedValue[],
): KeyViolation[] {
  const violations: KeyViolation[] = [];
  const warnings: KeyViolation[] = [];
  const budget = patternBudget();
  // The enforced schemas first: a candidate never spends what they need.
  for (const value of values) {
    if (violations.length < MAX_VIOLATIONS) {
      violations.push(...violationsOf(set, value, budget));
    }
  }
  for (const value of values) {
    if (warnings.length < MAX_VIOLATIONS) {
      warnings.push(...warningsOf(set, value, budget));
    }
  }
  throwViolations(violations.slice(0, MAX_VIOLATIONS));
  return warnings.slice(0, MAX_VIOLATIONS);
}

/**
 * A response with the count of a write's schema warnings in
 * SCHEMA_WARNINGS_HEADER (none: the response as it is).
 */
export function withSchemaWarnings(
  response: Response,
  warnings: readonly KeyViolation[],
): Response {
  if (warnings.length === 0) {
    return response;
  }
  const marked = new Response(response.body, response);
  marked.headers.set(SCHEMA_WARNINGS_HEADER, String(warnings.length));
  return marked;
}

/** @throws DomainError `schema_violation` when there are any. */
export function throwViolations(violations: readonly KeyViolation[]): void {
  if (violations.length === 0) {
    return;
  }
  throw new DomainError(
    "schema_violation",
    "a value does not match the JSON Schema of its key's prefix; nothing was written",
    { violations },
  );
}

/**
 * A JSON object response with the warnings added to its body as
 * `schemaWarnings`, and counted in SCHEMA_WARNINGS_HEADER (none: the
 * response as it is). For an answer built without them (PUT /kv/<key>).
 */
export async function withSchemaWarningsInBody(
  response: Response,
  warnings: readonly KeyViolation[],
): Promise<Response> {
  if (warnings.length === 0) {
    return response;
  }
  const body: unknown = await response.json();
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return withSchemaWarnings(
    new Response(
      JSON.stringify(
        isObject(body) ? { ...body, schemaWarnings: warnings } : body,
      ),
      { status: response.status, headers },
    ),
    warnings,
  );
}

/** Media types a value under a schema may be sent with (PUT /kv/<key>). */
export function jsonMediaType(contentType: string | null): boolean {
  if (contentType === null) {
    return true;
  }
  const type = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return (
    type === "" ||
    type === "application/json" ||
    type === "text/plain" ||
    (type.startsWith("application/") && type.endsWith("+json"))
  );
}

/**
 * Whether a schema is one a token may see: it applies to keys the
 * token may touch (its prefix starts with one of the token's, or one of
 * the token's starts with it). Every schema for a token with every key.
 */
export function schemaVisible(
  keyPrefixes: readonly string[] | null,
  schemaPrefix: string,
): boolean {
  return (
    keyPrefixes === null ||
    keyPrefixes.some(
      (prefix) =>
        schemaPrefix.startsWith(prefix) || prefix.startsWith(schemaPrefix),
    )
  );
}
