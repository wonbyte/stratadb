/**
 * Optional secrets and bindings, which `wrangler types` cannot know about
 * because they are not required (see wrangler.jsonc). The `_NEXT` tokens
 * are set only while a token is being rotated; see auth.ts.
 */
declare namespace Cloudflare {
  interface Env {
    readonly API_TOKEN_NEXT?: string;
    readonly ADMIN_TOKEN_NEXT?: string;
    /**
     * The export to a Basin Pipelines stream (src/export.ts), present only
     * when an operator adds the `pipelines` binding (wrangler.jsonc has a
     * commented example). Absent, nothing is exported.
     */
    readonly EXPORT?: import("cloudflare:pipelines").Pipeline<
      import("./export").ExportRecord
    >;
    /**
     * Allows the export while a jurisdiction is set, when it repeats the
     * `JURISDICTION` value: Basin Pipelines makes no residency promise, so
     * the exported data may leave it (src/export.ts, `exportRefusal`).
     */
    readonly EXPORT_LEAVES_JURISDICTION?: string;
  }
}
