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
