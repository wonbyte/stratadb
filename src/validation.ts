/**
 * Input limits and validators shared by the Worker and the Shard.
 *
 * Both sides validate. The Worker rejects bad input early and cheaply; the
 * Shard validates again because it is the authority for its own storage and
 * must not depend on every caller being correct.
 *
 * All sizes are measured in UTF-8 bytes, not JavaScript string length:
 * storage limits are byte limits, and one UTF-16 code unit can take up to
 * three bytes once encoded.
 */

import { DomainError } from "./errors";

/** Whether a parsed JSON value is an object, not null or an array. */
export function isObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/** Longest allowed key-value key, in UTF-8 bytes. */
export const MAX_KEY_BYTES = 512;

/** Most keys one batch read may name (POST /batch/get, Shard.batchGet). */
export const MAX_BATCH_KEYS = 100;

/**
 * Largest allowed key-value value, in UTF-8 bytes. Far below the 8 MB
 * SQLite row limit of a Durable Object on purpose: small rows keep a shard
 * cheap to migrate and to replicate into the change log later.
 */
export const MAX_VALUE_BYTES = 65_536;

/** Longest allowed account id or transfer id, in bytes. */
export const MAX_ID_BYTES = 128;

/**
 * The longest JSON a string of `bytes` UTF-8 bytes can take, quotes
 * included, written without whitespace: every byte as `\u00XX` at worst
 * (a control character, which JSON.stringify writes so). For sizing the
 * body limit of a request whose fields have known bounds.
 */
export function maxJsonString(bytes: number): number {
  return 6 * bytes + 2;
}

/** The same for an array of `count` such strings. */
export function maxJsonArray(count: number, itemBytes: number): number {
  return 2 + count * maxJsonString(itemBytes) + (count - 1);
}

/**
 * Largest amount one transfer may move, in minor units (for example cents).
 * 10^12 minor units is ten billion major units of a two-decimal currency.
 */
export const MAX_TRANSFER_MINOR = 1_000_000_000_000;

/**
 * Largest absolute balance an account may hold, in minor units.
 *
 * SQLite stores 64-bit integers, but the Durable Object SQL API hands them to
 * JavaScript as `number`, which is exact only up to 2^53 - 1
 * (9,007,199,254,740,991). Capping balances below that guarantees every
 * balance and every sum of two balances the code computes is exact.
 */
export const MAX_BALANCE_MINOR = 4_000_000_000_000_000;

/** Characters allowed in account ids and transfer ids. */
const ID_PATTERN = /^[A-Za-z0-9_.:@-]+$/;

const encoder = new TextEncoder();

/** Returns the size of `text` in UTF-8 bytes. */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/**
 * A lone UTF-16 surrogate: with the `u` flag a well-formed pair is one
 * code point, which is not in the category, so only a half of one matches.
 */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * Validates a listing's prefix: no longer than a key may be (a key that
 * starts with it is at least as long), and well-formed UTF-16 as a key
 * is (no key starts with a lone surrogate, and its byte length would be
 * measured on the U+FFFD that TextEncoder puts in its place).
 * @throws DomainError `invalid_request`.
 */
export function validatePrefix(prefix: string): void {
  if (LONE_SURROGATE.test(prefix)) {
    throw new DomainError(
      "invalid_request",
      "prefix must be well-formed Unicode (no lone surrogate)",
    );
  }
  if (utf8ByteLength(prefix) > MAX_KEY_BYTES) {
    throw new DomainError(
      "invalid_request",
      `prefix exceeds ${MAX_KEY_BYTES} bytes`,
    );
  }
}

/**
 * Checks a key-value key.
 * @throws DomainError `invalid_request` when the key is empty, too long,
 *   has a "." or ".." segment, or is not well-formed UTF-16.
 */
export function validateKey(key: string): void {
  if (key.length === 0) {
    throw new DomainError("invalid_request", "key must not be empty");
  }
  if (LONE_SURROGATE.test(key)) {
    // A lone surrogate has no UTF-8: such a key could be written in a
    // JSON body but never addressed as /kv/<key>, since no percent-encoding
    // decodes to it, and its byte length and hash tag would be measured
    // on the U+FFFD that TextEncoder puts in its place.
    throw new DomainError(
      "invalid_request",
      "key must be well-formed Unicode (no lone surrogate)",
    );
  }
  if (key.split("/").some((segment) => segment === "." || segment === "..")) {
    // URL normalization folds "." and ".." path segments (even encoded as
    // %2e) into other paths, so /kv/a/../b would read or write key "b":
    // such a key could be written in a transaction but never addressed.
    throw new DomainError(
      "invalid_request",
      'key must not have a "." or ".." segment between slashes',
    );
  }
  if (utf8ByteLength(key) > MAX_KEY_BYTES) {
    throw new DomainError(
      "invalid_request",
      `key exceeds ${MAX_KEY_BYTES} bytes`,
    );
  }
}

/**
 * Checks a key-value value.
 * @throws DomainError `invalid_request` when the value is not well-formed
 *   UTF-16: a lone surrogate has no UTF-8, so it would be stored as other
 *   bytes than it reads back as (a JSON body can name one, `"\ud800"`).
 * @throws DomainError `payload_too_large` when the value is too big.
 */
export function validateValue(value: string): void {
  if (LONE_SURROGATE.test(value)) {
    throw new DomainError(
      "invalid_request",
      "value must be well-formed Unicode (no lone surrogate)",
    );
  }
  if (utf8ByteLength(value) > MAX_VALUE_BYTES) {
    throw new DomainError(
      "payload_too_large",
      `value exceeds ${MAX_VALUE_BYTES} bytes`,
    );
  }
}

/**
 * Checks an account id or transfer id. `label` names the field in the error.
 * Ids are restricted to a URL-safe ASCII alphabet so they can appear in
 * paths, logs and (later) R2 object keys without escaping.
 * @throws DomainError `invalid_request` when the id is malformed.
 */
export function validateId(id: unknown, label: string): asserts id is string {
  if (typeof id !== "string" || id.length === 0) {
    throw new DomainError(
      "invalid_request",
      `${label} must be a non-empty string`,
    );
  }
  // The pattern is ASCII-only, so length equals the UTF-8 byte length.
  if (id.length > MAX_ID_BYTES || !ID_PATTERN.test(id)) {
    throw new DomainError(
      "invalid_request",
      `${label} must be at most ${MAX_ID_BYTES} characters of A-Z a-z 0-9 _ . : @ -`,
    );
  }
  if (id === "." || id === "..") {
    // An id is a path segment (/ledger/accounts/<id>), and URL
    // normalization folds "." and ".." into another route.
    throw new DomainError(
      "invalid_request",
      `${label} must not be "." or ".."`,
    );
  }
}

/**
 * Checks a transfer amount: a positive whole number of minor units.
 * Fractions are rejected rather than rounded, because silent rounding is how
 * money goes missing.
 * @throws DomainError `invalid_request` when the amount is not acceptable.
 */
export function validateAmount(amount: unknown): asserts amount is number {
  if (
    typeof amount !== "number" ||
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    amount > MAX_TRANSFER_MINOR
  ) {
    throw new DomainError(
      "invalid_request",
      `amount must be an integer number of minor units between 1 and ${MAX_TRANSFER_MINOR}`,
    );
  }
}
