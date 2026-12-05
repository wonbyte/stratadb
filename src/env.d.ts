/**
 * Optional secrets, which `wrangler types` cannot know about because they
 * are not required (see wrangler.jsonc). Set only while a token is being
 * rotated; see auth.ts.
 */
declare namespace Cloudflare {
  interface Env {
    readonly API_TOKEN_NEXT?: string;
    readonly ADMIN_TOKEN_NEXT?: string;
  }
}
