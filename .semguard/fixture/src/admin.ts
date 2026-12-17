// Examples for .semguard/rules/admin-token-routes.dl: a token secret read
// outside src/worker/auth.ts is caught.

declare const env: { ADMIN_TOKEN: string };
export function badSecretElsewhere() {
  return env.ADMIN_TOKEN;
}
