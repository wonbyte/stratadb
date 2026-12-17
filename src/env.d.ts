/**
 * What `cf workers types` cannot infer from cloudflare.config.ts.
 *
 * The Durable Object bindings: the config names this Worker's own classes
 * by string, which types a namespace without its class, so every stub
 * would lose its RPC methods. Declared here with the class instead.
 *
 * Optional secrets, which the config does not declare because they are not
 * required. Set only while a token is being rotated; see auth.ts.
 */
declare namespace Cloudflare {
  interface Env {
    readonly SHARD: DurableObjectNamespace<import("./shard").Shard>;
    readonly DIRECTORY: DurableObjectNamespace<import("./directory").Directory>;
    readonly COORDINATOR: DurableObjectNamespace<
      import("./coordinator").Coordinator
    >;
    readonly API_TOKEN_NEXT?: string;
    readonly ADMIN_TOKEN_NEXT?: string;
  }
}
