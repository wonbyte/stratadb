/**
 * The server's version and the features it serves: the one place both
 * are defined.
 *
 * `SERVER_VERSION` is bumped by hand, with the CHANGELOG's "Server"
 * section (test/repo/server-version.test.ts holds the two together):
 *
 * - While the section starts with `### Unreleased`, `SERVER_VERSION` is
 *   the version those changes will be released as, above every numbered
 *   heading below it.
 * - A release renames `### Unreleased` to `### <SERVER_VERSION>
 *   (<YYYY-MM-DD>)`; the first change after it adds `### Unreleased`
 *   again and bumps `SERVER_VERSION` (minor for a new feature or route,
 *   patch for a fix).
 *
 * package.json's `version` and the MCP server's `serverInfo.version` are
 * the same string. Deploys of `main` between releases report the version
 * they will be released as; `/health`'s `version` (the Worker version id)
 * tells two deploys apart.
 *
 * `SERVER_FEATURES` names what this code serves, so that a client or an
 * agent can tell before it calls (`GET /whoami` `features`). It depends on
 * the code only, never on the runtime configuration or the bindings: a
 * feature an operator has not turned on (search of a prefix no one
 * indexed) still answers its own error, not 404. A name, once listed,
 * keeps its meaning; a new route or tool family adds a name.
 * Servers before 0.2.0 report neither (their MCP `serverInfo.version` is
 * 0.1.0); client/README.md, "Server compatibility", says what a client
 * assumes of them.
 */

/** The server's version: Semantic Versioning, without a `v`. */
export const SERVER_VERSION = "0.2.1";

/**
 * Features this server serves, by stable name, sorted. docs/api.md, "Who
 * am I", says what each one covers.
 */
export const SERVER_FEATURES = [
  "activity",
  "approvals",
  "branches",
  "changes",
  "changesets",
  "dry-run",
  "leases",
  "mcp",
  "placements",
  "queues",
  "sagas",
  "schemas",
  "search",
  "tokens",
  "undo",
] as const;

/** A feature's name. */
export type ServerFeature = (typeof SERVER_FEATURES)[number];
