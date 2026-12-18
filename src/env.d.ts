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
  }
}
