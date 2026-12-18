import { describe, expect, it } from "vitest";
import apiDoc from "../../docs/api.md?raw";
import openapiText from "../../docs/openapi.json?raw";
import buildDocs from "../../scripts/build-docs.mjs?raw";
import { ERROR_CODES, type ErrorCode } from "../../src/core/errors";
import { STATUS_BY_CODE } from "../../src/worker/http";
import { routeNameOf } from "../../src/core/observability";
import { LIMITS } from "../../src/routes/whoami";
import { call, unique } from "../support/helpers";

// docs/openapi.json is written by hand from docs/api.md and the code; these
// checks fail when either moves without it.

interface Operation {
  parameters?: { name?: string; schema?: Record<string, unknown> }[];
  requestBody?: unknown;
  responses?: Record<string, unknown>;
}
type PathItem = Record<string, Operation | unknown>;
interface OpenApi {
  openapi: string;
  info: { title: string; version: string; description: string };
  paths: Record<string, PathItem>;
  components: Record<string, Record<string, unknown>>;
}

const doc = JSON.parse(openapiText) as OpenApi;
const METHODS = ["get", "put", "post", "delete", "patch", "head", "options"];

/** A path with its parameters blanked: `/kv/<key>` and `/kv/{key}` alike. */
function shape(path: string): string {
  return path.split("?")[0]!.replace(/<[^>]+>|\{[^}]+\}/g, "{}");
}

/** Every `METHOD /path` docs/api.md names, outside /admin. */
function documentedRoutes(): Set<string> {
  const routes = new Set<string>();
  for (const [, method, path] of apiDoc.matchAll(
    /`(GET|HEAD|PUT|POST|DELETE|PATCH) (\/[^`\s]*)`/g,
  )) {
    if (!path!.startsWith("/admin")) {
      routes.add(`${method} ${shape(path!)}`);
    }
  }
  return routes;
}

/** Every operation of the document, as `METHOD /path` with the real path. */
function operations(): { route: string; method: string; path: string }[] {
  return Object.entries(doc.paths).flatMap(([path, item]) =>
    METHODS.filter((method) => method in item).map((method) => ({
      route: `${method.toUpperCase()} ${shape(path)}`,
      method: method.toUpperCase(),
      path,
    })),
  );
}

/** A well-formed id of each kind of path that takes one, that no record has. */
const ABSENT_IDS: readonly [RegExp, string][] = [
  [/^\/branches\//, `br_${"0".repeat(24)}`],
  [/^\/changesets\//, `cs_0_${"0".repeat(24)}`],
  [/^\/sagas\//, `sg_0_${"0".repeat(24)}`],
];

/** A path of the document with an example in each parameter. */
function example(path: string): string {
  const id =
    ABSENT_IDS.find(([pattern]) => pattern.test(path))?.[1] ??
    unique("openapi");
  return path
    .replace("{key}", encodeURIComponent(`${unique("openapi")}/a b`))
    .replace("{accountId}", unique("openapi"))
    .replace("{id}", id);
}

/** The statuses an operation lists. */
function statusesOf(path: string, method: string): string[] {
  const operation = doc.paths[path]?.[method.toLowerCase()] as
    Operation | undefined;
  return Object.keys(operation?.responses ?? {});
}

/** The operation of the document a `METHOD /path` of docs/api.md names. */
function operationOf(route: string): { path: string; method: string } {
  const found = operations().find((op) => op.route === route);
  expect(found, route).toBeDefined();
  return found!;
}

/**
 * The error codes a route answers beyond those of every data route
 * (`invalid_request`, `unauthorized`, `forbidden`, `rate_limited`,
 * `internal`, `unavailable`), from docs/api.md's text and the code, for
 * the routes whose own refusals the document must list: each one's
 * status must be among the operation's responses.
 */
const ROUTE_ERRORS: Readonly<Record<string, readonly ErrorCode[]>> = {
  "POST /branches": ["branch_full", "idempotency_conflict"],
  "GET /branches/{}": ["branch_not_found"],
  "DELETE /branches/{}": ["branch_closed"],
  "POST /branches/{}/changeset": [
    "branch_not_found",
    "branch_closed",
    "transaction_conflict",
    "schema_violation",
  ],
  "GET /branches/{}/kv/{}": ["branch_not_found"],
  "PUT /branches/{}/kv/{}": [
    "branch_not_found",
    "branch_closed",
    "branch_full",
    "precondition_failed",
    "schema_violation",
    "payload_too_large",
  ],
  "DELETE /branches/{}/kv/{}": [
    "branch_not_found",
    "branch_closed",
    "branch_full",
    "precondition_failed",
  ],
  "GET /branches/{}/kv": ["branch_not_found", "cursor_expired"],
  "POST /branches/{}/batch/get": ["branch_not_found", "payload_too_large"],
  "POST /changesets": [
    "idempotency_conflict",
    "schema_violation",
    "payload_too_large",
  ],
  "GET /changesets/{}": ["not_found"],
  "POST /sagas": [
    "idempotency_conflict",
    "schema_violation",
    "payload_too_large",
  ],
  "GET /sagas/{}": ["not_found"],
  "POST /sagas/{}/cancel": ["not_found"],
};

/**
 * Each row of docs/api.md's route tables (`| \`METHOD /path\` | 201/200 |
 * ... |`), outside /admin, with the statuses its "Success" cell names and
 * those its notes give (a 4xx or 5xx).
 */
function documentedStatuses(): { route: string; statuses: string[] }[] {
  const rows: { route: string; statuses: string[] }[] = [];
  for (const [, method, path, success, notes] of apiDoc.matchAll(
    /^\| `(GET|HEAD|PUT|POST|DELETE|PATCH) (\/[^`\s]*)` *\|([^|\n]*)\|?([^\n]*)$/gm,
  )) {
    if (path!.startsWith("/admin")) {
      continue;
    }
    rows.push({
      route: `${method} ${shape(path!)}`,
      statuses: [
        ...(success!.match(/\b[1-5]\d\d\b/g) ?? []),
        ...(notes!.match(/\b[45]\d\d\b/g) ?? []),
      ],
    });
  }
  return rows;
}

/** The value at a JSON pointer (`#/components/schemas/Error`). */
function resolve(pointer: string): unknown {
  let node: unknown = doc;
  for (const part of pointer.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    node =
      typeof node === "object" && node !== null
        ? (node as Record<string, unknown>)[key]
        : undefined;
  }
  return node;
}

/** Every `$ref` in the document. */
function refs(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    node.forEach((child) => refs(child, found));
  } else if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") {
        found.push(value);
      } else {
        refs(value, found);
      }
    }
  }
  return found;
}

/** An operation's parameter, or a schema's property, by a path of names. */
function schemaAt(...path: string[]): Record<string, unknown> {
  let node = resolve(`#/${path.join("/")}`) as Record<string, unknown>;
  while (typeof node?.["$ref"] === "string") {
    node = resolve(node["$ref"]) as Record<string, unknown>;
  }
  return node;
}

function queryParameter(
  path: string,
  method: string,
  name: string,
): Record<string, unknown> {
  const operation = doc.paths[path]?.[method] as Operation;
  const parameter = operation.parameters?.find((p) => p.name === name);
  expect(parameter, `${method} ${path} ${name}`).toBeDefined();
  return parameter!.schema!;
}

describe("docs/openapi.json", () => {
  it("is an OpenAPI 3.1 document", () => {
    expect(doc.openapi).toMatch(/^3\.1\.\d+$/);
    expect(doc.info.title).toBe("stratadb");
    expect(doc.info.version).toEqual(expect.any(String));
    expect(Object.keys(doc.paths).length).toBeGreaterThan(0);
    expect(doc.components["securitySchemes"]).toHaveProperty("bearer");
  });

  it("resolves every $ref", () => {
    const all = refs(doc);
    expect(all.length).toBeGreaterThan(0);
    for (const ref of all) {
      expect(ref, ref).toMatch(/^#\//);
      expect(resolve(ref), ref).toBeDefined();
    }
  });

  it("has every data route of docs/api.md, and no other", () => {
    const documented = documentedRoutes();
    // The parse found the routes, not nothing.
    expect(documented).toContain("GET /kv/{}");
    expect(documented).toContain("POST /mcp");
    expect(new Set(operations().map((op) => op.route))).toEqual(documented);
  });

  it("leaves the operator routes out", () => {
    for (const path of Object.keys(doc.paths)) {
      expect(path.startsWith("/admin"), path).toBe(false);
    }
    expect(doc.info.description).toContain("/admin");
  });

  it("names every error code, as ERROR_CODES does", () => {
    const error = schemaAt("components", "schemas", "Error");
    const properties = error["properties"] as Record<
      string,
      { enum?: string[] }
    >;
    expect(properties["error"]?.enum).toEqual([...ERROR_CODES]);
    expect(error["required"]).toEqual([
      "error",
      "reason",
      "requestId",
      "retryable",
      "hint",
    ]);
  });

  it("gives every path a metrics name of its own", () => {
    for (const { path } of operations()) {
      const name = routeNameOf(example(path));
      expect(name, path).not.toBe("other");
      expect(name, path).not.toBe("/admin");
    }
  });

  it("has the limits GET /whoami answers", () => {
    const limits = schemaAt("components", "schemas", "Limits");
    expect(Object.keys(limits["properties"] as object)).toEqual(
      Object.keys(LIMITS),
    );
    const body = (path: string) =>
      schemaAt(
        "paths",
        path.replaceAll("/", "~1"),
        "post",
        "requestBody",
        "content",
        "application~1json",
        "schema",
        "properties",
      ) as Record<string, Record<string, unknown>>;
    expect(body("/batch/get")["keys"]?.["maxItems"]).toBe(LIMITS.maxBatchKeys);
    expect(body("/transactions/read")["keys"]?.["maxItems"]).toBe(
      LIMITS.maxReadKeys,
    );
    expect(body("/transactions/commit")["reads"]?.["maxItems"]).toBe(
      LIMITS.maxCommitReads,
    );
    expect(body("/transactions/commit")["writes"]?.["maxItems"]).toBe(
      LIMITS.maxCommitWrites,
    );
    expect(queryParameter("/kv", "get", "limit")["maximum"]).toBe(
      LIMITS.maxListLimit,
    );
    expect(queryParameter("/kv-changes", "get", "limit")["maximum"]).toBe(
      LIMITS.maxChangesLimit,
    );
    expect(
      queryParameter("/ledger/accounts/{accountId}/entries", "get", "limit")[
        "maximum"
      ],
    ).toBe(LIMITS.maxEntryPageSize);
    expect(
      queryParameter("/kv/{key}", "put", "X-Stratadb-Ttl")["maximum"],
    ).toBe(LIMITS.maxTtlSeconds);
    const id = schemaAt("components", "schemas", "Id");
    expect(id["maxLength"]).toBe(LIMITS.maxIdBytes);
    expect(schemaAt("components", "schemas", "Amount")["maximum"]).toBe(
      LIMITS.maxTransferMinor,
    );
  });

  it("lists every status docs/api.md's route tables give", () => {
    const rows = documentedStatuses();
    // The parse found the tables, not nothing.
    expect(rows.map((row) => row.route)).toContain("DELETE /branches/{}/kv/{}");
    expect(rows.length).toBeGreaterThan(40);
    for (const { route, statuses } of rows) {
      const { path, method } = operationOf(route);
      for (const status of statuses) {
        expect(statusesOf(path, method), `${route} ${status}`).toContain(
          status,
        );
      }
    }
  });

  it("lists the status of each refusal a route answers", () => {
    for (const [route, codes] of Object.entries(ROUTE_ERRORS)) {
      const { path, method } = operationOf(route);
      for (const code of codes) {
        expect(statusesOf(path, method), `${route} ${code}`).toContain(
          String(STATUS_BY_CODE[code]),
        );
      }
    }
  });

  it("documents a write on a branch as it answers", async () => {
    const prefix = `{${unique("openapi-branch")}}:`;
    const made = await call("/branches", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prefix }),
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const { id } = await made.json<{ id: string }>();
    const path = `/branches/${id}/kv/${encodeURIComponent(`${prefix}k`)}`;
    for (const [method, body] of [
      ["PUT", "v"],
      ["DELETE", null],
      ["DELETE", null],
    ] as const) {
      const response = await call(path, { method, body });
      const text = await response.text();
      expect(
        statusesOf("/branches/{id}/kv/{key}", method),
        `${method} ${text}`,
      ).toContain(String(response.status));
      expect(response.headers.get("etag"), text).toMatch(/^"b\d+"$/);
      expect(JSON.parse(text)).toMatchObject({ branch: id });
    }
  });

  // Each operation's method and path reach a route of the Worker: not a
  // 405, and not the 404 of a path no route serves; and what it answers
  // is among the statuses the document lists for it.
  it.each(operations())("$route is served", async ({ method, path }) => {
    const response = await call(example(path), { method });
    const text = await response.text();
    expect(response.status, text).not.toBe(405);
    if (response.status === 404) {
      expect(JSON.parse(text).reason, text).not.toBe("no such route");
    }
    expect(statusesOf(path, method), text).toContain(String(response.status));
  });
});

describe("docs site", () => {
  const docs = import.meta.glob<string>("../../docs/*.md", {
    query: "?raw",
    import: "default",
    eager: true,
  });

  // A page the site does not build is missing from llms.txt too, which
  // the build makes from the same list.
  it("builds every page of docs/", () => {
    expect(Object.keys(docs)).toContain("../../docs/agents.md");
    for (const path of Object.keys(docs)) {
      const source = path.slice("../../".length);
      expect(buildDocs, source).toContain(`source: "${source}"`);
    }
  });

  it("publishes the OpenAPI document and llms.txt", () => {
    expect(buildDocs).toContain('["docs/openapi.json", "openapi.json"]');
    expect(buildDocs).toContain('"llms.txt"');
    expect(buildDocs).toContain('"llms-full.txt"');
    expect(apiDoc).toContain("](openapi.json)");
  });
});
