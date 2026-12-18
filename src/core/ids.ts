/**
 * Random ids, and the ids of records a coordinator pool object keeps
 * (approvals `apr_`, change sets `cs_`, sagas `sg_`): the prefix, the
 * index of the pool object that keeps the record, and 24 random hex
 * digits, `<prefix>_<index>_<hex>`, so that a route finds the object from
 * the id alone.
 */

import { DomainError } from "./errors";

/** `bytes` random bytes as lower-case hex (two digits a byte). */
export function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The pattern of a pooled record's id: its prefix, the index, the hex. */
export function pooledIdPattern(prefix: string): RegExp {
  return new RegExp(`^${prefix}_(\\d{1,3})_[0-9a-f]{24}$`);
}

/** A new id of a record kept by the pool object `index`. */
export function newPooledId(prefix: string, index: number): string {
  return `${prefix}_${index}_${randomHex(12)}`;
}

/**
 * The index of the pool object a pooled id names; null for an id that
 * does not match `pattern` or names an index at or past `poolSize`.
 */
export function poolIndexOf(
  pattern: RegExp,
  id: string,
  poolSize: number,
): number | null {
  const match = id.match(pattern);
  if (match?.[1] === undefined) {
    return null;
  }
  const index = Number(match[1]);
  return index < poolSize ? index : null;
}

/**
 * A pooled record's id, as a path names it.
 * @throws DomainError `not_found` ("no such <noun>") for one that cannot
 *   name such a record.
 */
export function validatePooledId(
  pattern: RegExp,
  id: string,
  noun: string,
): string {
  if (!pattern.test(id)) {
    throw new DomainError("not_found", `no such ${noun}`);
  }
  return id;
}
