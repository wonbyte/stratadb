/**
 * The deployment's token secrets, read in this one function
 * (`secretFor`; semguard `secrets-only-in-secretFor`): src/worker/auth.ts
 * compares a bearer token with them, and src/core/credentials.ts checks
 * a saga's recorded `API_TOKEN` fingerprint against the values set now.
 * Kept in core/ so that both can ask it, below every folder. Nothing here
 * compares, logs or answers with a secret.
 */

/** Which secret a route is protected by. */
export type TokenScope = "api" | "admin";

/**
 * The secret each scope requires. Data routes and operator routes use
 * different tokens, so that a client application, which only ever needs to
 * read and write data, holds no credential that can rebalance the cluster,
 * change the runtime configuration or restore shards.
 */
export function secretFor(
  env: Cloudflare.Env,
  scope: TokenScope,
): {
  name: "ADMIN_TOKEN" | "API_TOKEN";
  value: string | undefined;
  next: string | undefined;
} {
  return scope === "admin"
    ? {
        name: "ADMIN_TOKEN",
        value: env.ADMIN_TOKEN,
        next: env.ADMIN_TOKEN_NEXT,
      }
    : { name: "API_TOKEN", value: env.API_TOKEN, next: env.API_TOKEN_NEXT };
}
