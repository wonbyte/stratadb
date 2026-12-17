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
// env.API_TOKEN above are caught by it too: outside a scope's branch).
declare const secrets: {
  API_TOKEN: string;
  API_TOKEN_NEXT: string;
  ADMIN_TOKEN: string;
  ADMIN_TOKEN_NEXT: string;
};
declare function clientOfToken(token: string): string | null;
declare function clientOfOidcToken(token: string): string | null;
export function goodSecretFor(scope: "api" | "admin") {
  return scope === "admin"
    ? { value: secrets.ADMIN_TOKEN, next: secrets.ADMIN_TOKEN_NEXT }
    : { value: secrets.API_TOKEN, next: secrets.API_TOKEN_NEXT };
}
export function goodClient(scope: "api" | "admin", presented: string) {
  return scope === "api" ? clientOfToken(presented) : null;
}
export function badSwapped(scope: "api" | "admin") {
  return scope === "admin" ? secrets.API_TOKEN : secrets.ADMIN_TOKEN;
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

// Examples for .semguard/rules/secrets-only-in-secretFor.dl: every read of
// a token secret above is outside `secretFor` (caught); the ones in
// `secretFor` below are not.
export function secretFor(scope: "api" | "admin") {
  return scope === "admin"
    ? { value: secrets.ADMIN_TOKEN, next: secrets.ADMIN_TOKEN_NEXT }
    : { value: secrets.API_TOKEN, next: secrets.API_TOKEN_NEXT };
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
