/**
 * GET /schemas[?prefix=]: the JSON Schemas (worker/schemas.ts) that apply
 * to keys this token may touch, so an agent learns what its values must
 * look like before it writes. A schema is listed when its prefix and one
 * of the token's key prefixes overlap (one starts with the other); a
 * token with every key sees every schema. With `prefix` (which must be
 * in the token's scope), only those that bear on keys under it: the
 * stored prefixes it starts with (the longest of which applies), and
 * those under it. Each comes with a `summary`: the schema in plain
 * lines, per JSON Pointer (core/json-schema.ts summarizeSchema), and a
 * prefix's candidate (warn mode) with its own. Read from the
 * Worker's copy of CONFIG (about a minute behind a change); reaches no
 * Durable Object.
 */

import { DomainError } from "../core/errors";
import { dispatch, jsonResponse, type RequestContext } from "../worker/http";
import {
  describedSchemas,
  loadSchemas,
  schemaVisible,
} from "../worker/schemas";
import { validatePrefix } from "../core/validation";
import { requirePrefix } from "../worker/scope";

async function getSchemas(ctx: RequestContext): Promise<Response> {
  const raw = ctx.url.searchParams.get("prefix");
  if (raw !== null) {
    validatePrefix(raw);
  }
  const prefix = raw === null || raw === "" ? null : raw;
  if (prefix !== null) {
    requirePrefix(ctx, prefix);
  }
  const all = describedSchemas(await loadSchemas(ctx.env));
  const schemas = all.filter(
    (entry) =>
      schemaVisible(ctx.scope.keys, entry.prefix) &&
      (prefix === null ||
        entry.prefix.startsWith(prefix) ||
        prefix.startsWith(entry.prefix)),
  );
  return jsonResponse(200, { schemas });
}

/** Handles /schemas. */
export function handleSchemas(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response {
  if (segments.length > 0) {
    throw new DomainError("not_found", "no such route");
  }
  return dispatch(ctx, { GET: getSchemas });
}
