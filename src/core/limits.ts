/**
 * Limits of change sets and sagas that the routes, the coordinator and
 * the MCP tool schemas (src/routes/mcp-tools.ts) share. A leaf module: the MCP
 * endpoint names no coordinator module (semguard
 * `mcp-reaches-data-routes-only`), and its tools' schemas must state the
 * numbers the coordinator enforces.
 */

/** How long a change set waits when the request names no time. */
export const DEFAULT_CHANGESET_TTL_SECONDS = 24 * 60 * 60;
/** The shortest and longest a change set may wait, in seconds. */
export const MIN_CHANGESET_TTL_SECONDS = 60;
export const MAX_CHANGESET_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Most steps one saga has. */
export const MAX_SAGA_STEPS = 16;
/** How long a saga may run when the request names no time, in seconds. */
export const DEFAULT_SAGA_TTL_SECONDS = 60 * 60;
/** The shortest and longest a saga may run before it is compensated. */
export const MIN_SAGA_TTL_SECONDS = 60;
export const MAX_SAGA_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * The most transfers waiting for approval, or change sets waiting for
 * review, one coordinator lists, and an operator's listing of them all
 * answers: the oldest.
 */
export const PENDING_LIST_LIMIT = 100;
