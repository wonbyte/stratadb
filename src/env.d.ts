/**
 * What `cf workers types` cannot infer from cloudflare.config.ts.
 *
 * The Durable Object bindings: the config names this Worker's own classes
 * by string, which types a namespace without its class, so every stub
 * would lose its RPC methods. Declared here with the class instead.
 *
 * Optional secrets and bindings, which the config does not declare because
 * they are not required. The `_NEXT` tokens are set only while a token is
 * being rotated; see auth.ts.
 */
declare namespace Cloudflare {
  interface Env {
    readonly SHARD: DurableObjectNamespace<import("./shard/shard").Shard>;
    readonly DIRECTORY: DurableObjectNamespace<
      import("./directory/directory").Directory
    >;
    readonly COORDINATOR: DurableObjectNamespace<
      import("./coordinator/coordinator").Coordinator
    >;
    readonly BUDGET: DurableObjectNamespace<import("./budget/budget").Budget>;
    readonly API_TOKEN_NEXT?: string;
    readonly ADMIN_TOKEN_NEXT?: string;
    /**
     * The export to a Basin Pipelines stream (src/backup/export.ts), present only
     * when an operator adds the pipeline binding (cloudflare.config.ts has a
     * commented example). Absent, nothing is exported.
     */
    readonly EXPORT?: import("cloudflare:pipelines").Pipeline<
      import("./backup/export").ExportRecord
    >;
    /**
     * Allows the export while a jurisdiction is set, when it repeats the
     * `JURISDICTION` value: Basin Pipelines makes no residency promise, so
     * the exported data may leave it (src/backup/export.ts, `exportRefusal`).
     */
    readonly EXPORT_LEAVES_JURISDICTION?: string;
    /**
     * Workers AI, for the search index's embeddings (src/backup/feed-bindings.ts),
     * present only when an operator adds it (cloudflare.config.ts has a
     * commented example). Absent, semantic search is unavailable.
     */
    readonly AI?: Ai;
    /**
     * The Vectorize index of the search's vectors; with `AI`, semantic and
     * hybrid search. Absent unless an operator adds it.
     */
    readonly SEARCH_VECTORS?: Vectorize;
    /**
     * The queue changes are pushed to (src/backup/push.ts). Absent unless an
     * operator adds it; then nothing is pushed.
     */
    readonly CHANGES_QUEUE?: Queue<import("./backup/push").PushMessage>;
    /**
     * Allows the search's vectors and the push while a jurisdiction is set,
     * when it repeats the `JURISDICTION` value (feed-bindings.ts).
     */
    readonly FEEDS_LEAVE_JURISDICTION?: string;
    /**
     * "on" serves the operator console's page at GET /admin/console
     * (src/routes/console.ts). Absent or anything else, it is not served:
     * the path answers as on a release without it.
     */
    readonly ADMIN_CONSOLE?: string;
  }
}
