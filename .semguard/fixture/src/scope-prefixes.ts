// Examples for .semguard/rules/scope-prefixes-validated.dl: a function
// named bad... is caught, one named good... is not.

import { validatePrefix } from "./core/validation";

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
// Ways around it (found in review): a scope spread from a constant, a
// validatePrefix of something else, `keys` assigned or merged in.
interface ClientScope {
  keys: string[] | null;
  ledger: string;
  accounts: string[] | null;
}
export function badSpread(keys: string[]) {
  return { ...EVERYTHING, keys: [...keys] };
}
export function badOtherPrefix(keys: string[]) {
  validatePrefix("");
  return { keys: [...keys], ledger: "read", accounts: null };
}
export function badAssigned(keys: string[], scope: ClientScope) {
  scope.keys = keys;
  return scope;
}
export function badMerged(keys: string[]) {
  return Object.assign(
    { keys: null, ledger: "read", accounts: null },
    { keys },
  );
}
export function badDeclared(keys: string[]): ClientScope {
  const scope: ClientScope = { keys, ledger: "read", accounts: null };
  return scope;
}
export function goodDeclared(keys: string[], scope: ClientScope): ClientScope {
  for (const prefix of keys) {
    validatePrefix(String(prefix));
  }
  scope.keys = keys.length > 0 ? [...(keys as string[])] : null;
  return { ...EVERYTHING, keys };
}
// A way around it (found in review): `keys` set in a const that is then
// spread into the scope.
export function badSpreadName(keys: string[]) {
  const part = { keys };
  return { ...part, ledger: "read", accounts: null };
}
export function goodSpreadName(keys: string[]) {
  for (const prefix of keys) {
    validatePrefix(prefix);
  }
  const part = { keys };
  return { ...part, ledger: "read", accounts: null };
}
