// Examples for .semguard/rules/scope-prefixes-validated.dl: a function
// named bad... is caught, one named good... is not.

import { validatePrefix } from "./validation";

export const EVERYTHING = { keys: null, ledger: "system", accounts: null };

// Found in review: prefixes measured by hand, a lone surrogate accepted.
export function badScope(keys: string[]) {
  if (!keys.every((prefix) => prefix.length > 0 && prefix.length <= 512)) {
    throw new Error("bad prefix");
  }
  return { keys: [...keys], ledger: "read", accounts: null };
}
export function goodScope(keys: string[]) {
  for (const prefix of keys) {
    validatePrefix(prefix);
  }
  return { keys: [...keys], ledger: "read", accounts: null };
}
export function goodFixed() {
  return { keys: [], ledger: "none", accounts: EVERYTHING.accounts };
}
export function goodStored(stored: { keys: string[] | null }) {
  return {
    // semguard: -scope-prefixes-validated -- a stored record's, checked when written
    keys: stored.keys ?? EVERYTHING.keys,
    ledger: "write",
    accounts: null,
  };
}
