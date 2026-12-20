// Examples for .semguard/rules/admin-token-routes.dl: in the one file
// that reads the token secrets, each only in its scope's branch.
declare const secrets: {
  API_TOKEN: string;
  API_TOKEN_NEXT: string;
  ADMIN_TOKEN: string;
  ADMIN_TOKEN_NEXT: string;
};
export function goodSecretFor(scope: "api" | "admin") {
  return scope === "admin"
    ? { value: secrets.ADMIN_TOKEN, next: secrets.ADMIN_TOKEN_NEXT }
    : { value: secrets.API_TOKEN, next: secrets.API_TOKEN_NEXT };
}
export function badSwapped(scope: "api" | "admin") {
  return scope === "admin" ? secrets.API_TOKEN : secrets.ADMIN_TOKEN;
}

// Examples for .semguard/rules/secrets-only-in-secretFor.dl: every read of
// a token secret above is outside `secretFor` (caught); the ones in
// `secretFor` below are not.
export function secretFor(scope: "api" | "admin") {
  return scope === "admin"
    ? { value: secrets.ADMIN_TOKEN, next: secrets.ADMIN_TOKEN_NEXT }
    : { value: secrets.API_TOKEN, next: secrets.API_TOKEN_NEXT };
}
