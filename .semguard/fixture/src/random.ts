// Examples for .semguard/rules/crypto-randomness.dl: a function named
// bad... is caught, one named good... is not.

export function goodId(): string {
  return crypto.randomUUID();
}
export function badId(): string {
  return `blob-${Math.random().toString(36).slice(2)}`;
}
export const badPolicy = { random: Math.random };
