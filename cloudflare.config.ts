import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index" with { type: "cf-worker" };

// The one configuration: local development (`npm run dev`), the tests and a
// deployment (`npx cf deploy`) all use this file as it is. It is read by
// the `cf` CLI (https://github.com/cloudflare/cf), which builds stratadb
// with Wrangler's bundler underneath. Nothing in it belongs to a Cloudflare
// account. To deploy your own copy, read docs/deploying.md: change the
// Worker name (NAME, below), the bucket and dataset names and the rate limits if you
// like, set the two secrets and deploy.
//
// Each Worker name is a separate deployment, with its own Durable Object
// data and KV namespaces. The bucket, the dataset and the rate limits'
// namespaces are named here, not derived from the Worker's name: a second
// deployment in the same account that changes only NAME shares them.
// Give each deployment its own: the first deployment to write to a bucket
// claims it under its DEPLOYMENT (src/core/bucket-owner.ts, which is NAME), and
// one with another DEPLOYMENT is refused every backup and large value until
// it has a bucket of its own.
//
// What this file cannot hold: the Durable Objects' code update strategy is
// a deploy option, not configuration. stratadb deploys with Cloudflare's
// default, `deferred` with a max_delay of 300 seconds: a deploy reaches a
// busy object within five minutes, when it restarts. Two versions of the
// code run side by side for that long, which is why every schema and RPC change is
// expand-then-contract (AGENTS.md); in exchange a Coordinator usually
// finishes the two-phase commit it is in the middle of instead of leaving
// it to its recovery alarm. docs/runbook.md, "Deploying", gives the flags,
// and `--durable-objects-code-update-mode immediate` for an urgent fix.

// The Worker's name: one constant for `name`, DEPLOYMENT and the Durable
// Object bindings, which name the Worker that exports their classes. A
// binding left naming another Worker would bind that Worker's objects and
// read and write its data: change the name here only.
// test/repo/repo-config.test.ts and `npm run setup` check the three bindings.
const NAME = "stratadb";

export default defineConfig({
  worker: {
    name: NAME,
    compatibilityDate: "2026-11-27",
    // The module itself, not its path: `cf workers types` then types
    // `ctx.exports` and the `exports` of `cloudflare:workers` from it.
    entrypoint,
    // Served on <name>.<subdomain>.workers.dev, where everything works but
    // the read cache (the Cache API stores nothing there). For a custom
    // domain, add `domains: ["<host>"]` and set this to false
    // (docs/deploying.md).
    workersDev: true,
    // Workers Logs: every console.log line (the structured JSON logs) is
    // kept and searchable in the dashboard. Invocation logs are off:
    // Cloudflare writes one per request by default, with the request's URL
    // (its path: keys, account ids, prefixes, cursors) and headers, which no
    // log line may carry (THREAT-MODEL.md, G1). Traces are off for the same
    // reason: their spans record URLs. Real-time Issues are off too: an
    // issue keeps the context of the invocation that raised it. Query
    // strings (prefixes, cursors) are redacted from whatever URL is still
    // recorded. test/repo/repo-config.test.ts fails if any of these is turned
    // back on.
    observability: {
      enabled: true,
      redactQueryString: true,
      logs: {
        enabled: true,
        invocationLogs: false,
      },
      traces: {
        enabled: false,
      },
      issues: {
        enabled: false,
      },
    },
    // Cron Trigger: the orphan sweep of large-value objects in R2 runs for a
    // bounded time every hour (src/directory/orphan-sweep.ts; `scheduled` in
    // src/index.ts). A pass over every object is due once a day; the hourly
    // runs carry it on from where the last one stopped.
    triggers: [triggers.scheduled({ schedule: "23 * * * *" })],
    env: {
      // DEPLOYMENT names the read cache's namespace. It must differ between
      // deployments that could share a zone's cache, and must not depend on
      // the address a request used: public and service-binding traffic
      // share it. It is the Worker's name.
      DEPLOYMENT: bindings.text(NAME),
      // JURISDICTION: data residency (docs/deploying.md, "Data residency").
      // Empty: none, Cloudflare places the Durable Objects anywhere. Set to
      // "eu", "us" or "fedramp" to create every Shard, Directory and
      // Coordinator in that jurisdiction (src/cluster/residency.ts), and give the
      // bucket the same one: `bindings.r2({ name: "...", jurisdiction:
      // "eu" })`. Choose it before the first deploy: a deployment that
      // holds data refuses every request once its jurisdiction changes,
      // since the data would not move. Any other value refuses every
      // request but /health. It also turns the read cache off. Not
      // supported locally or by the tests (workerd has no jurisdictions),
      // which run with it empty.
      JURISDICTION: bindings.text(""),
      // Secrets the Worker cannot run without. Values are never stored
      // here: locally they come from .dev.vars, in deployments from the
      // Worker's secrets.
      API_TOKEN: bindings.secret(),
      ADMIN_TOKEN: bindings.secret(),
      // METRICS (Analytics Engine): one data point per request and
      // transfer.
      METRICS: bindings.analyticsEngineDataset({ name: "stratadb_requests" }),
      // EXPORT (optional, off unless added): every committed key-value
      // version and ledger change, sent to a Basin Pipelines stream of your
      // own, which writes it to Iceberg tables in your R2 (src/backup/export.ts;
      // docs/deploying.md, "Export to Basin"). Create the stream first, then
      // uncomment this and put in its id:
      // EXPORT: bindings.pipeline({ streamId: "<STREAM_ID>" }),
      // With a JURISDICTION set, the export is refused unless
      // EXPORT_LEAVES_JURISDICTION repeats it (the stream is not bound to
      // the jurisdiction):
      // EXPORT_LEAVES_JURISDICTION: bindings.text("eu"),
      // Search (optional): POST /search finds keys by the words in their
      // values with a full-text index in each shard's own SQLite, which
      // needs no binding and nothing created; an operator turns it on per
      // prefix (PUT /admin/search/<prefix>). Semantic and hybrid search also
      // need Workers AI (the embeddings) and a Vectorize index of 768
      // dimensions, cosine, with a string metadata index on `key`
      // (docs/deploying.md, "Enable search"). Both cost money: create the
      // index first, then uncomment these and put in its name:
      // AI: bindings.ai(),
      // SEARCH_VECTORS: bindings.vectorize({ name: "<INDEX_NAME>" }),
      // Change push (optional): committed key-value changes under the
      // prefixes an operator enables (PUT /admin/push/<prefix>) are sent to
      // a Cloudflare Queue of your own (src/backup/push.ts; docs/deploying.md,
      // "Enable change push"). Create the queue first and name it here: a
      // queue binding without a name would be created on deploy.
      // CHANGES_QUEUE: bindings.queue({ name: "<QUEUE_NAME>" }),
      // With a JURISDICTION set, the vectors and the push are refused
      // unless FEEDS_LEAVE_JURISDICTION repeats it (neither Vectorize nor
      // Queues is bound to the jurisdiction):
      // FEEDS_LEAVE_JURISDICTION: bindings.text("eu"),
      // The operator console (optional, off unless added): a web page at
      // /admin/console over the /admin API, for which the operator pastes
      // in ADMIN_TOKEN, kept in the page's memory only (src/routes/console.ts;
      // docs/runbook.md, "Operator console"). Off, nothing but JSON is
      // served there; to serve it, uncomment:
      // ADMIN_CONSOLE: bindings.text("on"),
      // SHARD_MAP: the shard map is published here as a routing hint.
      // CONFIG: runtime settings an operator can change without a deploy.
      // No KV `id`: each namespace is created on the first deploy
      // (automatic provisioning) and found again through the deployed
      // Worker. To bind namespaces you created yourself, pass
      // `{ id: "<namespace id>" }` to each.
      SHARD_MAP: bindings.kv({}),
      CONFIG: bindings.kv({}),
      // BACKUPS (R2): change log segments and snapshots of every shard, and
      // large values. The bucket is created on the first deploy if it does
      // not exist; it is named so that a deploy to an account without R2
      // enabled fails with a clear error.
      BACKUPS: bindings.r2({ name: "stratadb-backups" }),
      SHARD: bindings.durableObject({
        worker: NAME,
        exportName: "Shard",
      }),
      DIRECTORY: bindings.durableObject({
        worker: NAME,
        exportName: "Directory",
      }),
      COORDINATOR: bindings.durableObject({
        worker: NAME,
        exportName: "Coordinator",
      }),
      // BUDGET: one object per client with a budget (policy.budget),
      // counting its spend and writes (src/budget/budget.ts).
      BUDGET: bindings.durableObject({
        worker: NAME,
        exportName: "Budget",
      }),
      // The running version's id and upload time, reported by /health.
      CF_VERSION_METADATA: bindings.versionMetadata(),
      // RATE_LIMITER: requests from the internet, per client for an
      // authenticated request (the client its token names, "default" for
      // API_TOKEN) and per client address for one that failed
      // authentication (src/worker/rate-limit.ts). The limit is set here and
      // changes with a deploy. A namespace must be unique in the account,
      // or two Workers share one counter.
      RATE_LIMITER: bindings.rateLimit({
        namespace: "1000",
        simple: { limit: 600, period: 60 },
      }),
      // CALLER_RATE_LIMITER: service-binding calls, per caller name (which
      // the caller chooses). Size it at a few times the busiest caller's
      // busiest minute. The tests raise it (vitest.config.ts): the suite
      // makes far more calls a minute than any one application.
      CALLER_RATE_LIMITER: bindings.rateLimit({
        namespace: "1001",
        simple: { limit: 6000, period: 60 },
      }),
    },
    // Declarative Durable Object class lifecycle (no `migrations` list).
    // Because of it, every deploy is a whole `cf deploy`: uploading a
    // version on its own and gradual rollouts are rejected, and a rollback
    // cannot cross a deploy that changed this block.
    exports: {
      Shard: exports.durableObject({ storage: "sqlite" }),
      Directory: exports.durableObject({ storage: "sqlite" }),
      Coordinator: exports.durableObject({ storage: "sqlite" }),
      Budget: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
