// Examples for .semguard/rules/constant-time-secret-compare.dl: a
// function named bad... is caught, one named good... is not.

declare function sha256(text: string): Promise<ArrayBuffer>;
declare const env: { API_TOKEN: string };
export function bad(presented: string, expected: string) {
  return presented === expected;
}
export async function badHash(header: string) {
  const hash = await sha256(header);
  return hash !== (await sha256(env.API_TOKEN));
}
export function badEnv(header: string | undefined) {
  return (header ?? "") === env.API_TOKEN;
}
export async function good(presented: string | undefined, expected: string) {
  if (presented === undefined || expected === "") return false;
  const [a, b] = await Promise.all([sha256(presented), sha256(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}
export function goodLength(mine: Uint8Array, stored: Uint8Array) {
  return mine.byteLength === stored.byteLength;
}

// Examples for .semguard/rules/admin-token-routes.dl (the reads of
// env.API_TOKEN above are caught by it too: outside src/core/secrets.ts;
// the secrets' own examples are in core/secrets.ts).
declare function clientOfToken(token: string): string | null;
declare function clientOfOidcToken(token: string): string | null;
export function goodClient(scope: "api" | "admin", presented: string) {
  return scope === "api" ? clientOfToken(presented) : null;
}
export function badClient(presented: string) {
  return clientOfToken(presented);
}
export function goodOidcClient(scope: "api" | "admin", presented: string) {
  return scope === "api" ? clientOfOidcToken(presented) : null;
}
export function badOidcClient(presented: string) {
  return clientOfOidcToken(presented);
}

// Ways around a member read, caught: destructuring, a literal index and a
// computed one.
declare const environment: Record<string, string>;
export function badDestructured(env: Record<string, string>) {
  const { ADMIN_TOKEN } = env;
  return ADMIN_TOKEN;
}
export function badIndexed(env: Record<string, string>, name: string) {
  return [env["API_TOKEN_NEXT"], env[name]];
}
// Allowed: other names, and indexing what is not the environment.
export function goodIndexed(env: { SHARD: string }, name: string) {
  return [env.SHARD, environment[name]];
}
