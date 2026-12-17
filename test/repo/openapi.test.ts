import { describe, expect, it } from "vitest";
import apiDoc from "../../docs/api.md?raw";
import openapiText from "../../docs/openapi.json?raw";
import buildDocs from "../../scripts/build-docs.mjs?raw";
import { ERROR_CODES } from "../../src/core/errors";
import { routeNameOf } from "../../src/core/observability";
import { LIMITS } from "../../src/routes/whoami";
import { call, unique } from "../support/helpers";

// docs/openapi.json is written by hand from docs/api.md and the code; these
// checks fail when either moves without it.

interface Operation {
  parameters?: { name?: string; schema?: Record<string, unknown> }[];
  requestBody?: unknown;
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

/** A path of the document with an example in each parameter. */
function example(path: string): string {
  return path
    .replace("{key}", encodeURIComponent(`${unique("openapi")}/a b`))
    .replace("{accountId}", unique("openapi"));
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

  // Each operation's method and path reach a route of the Worker: not a
  // 405, and not the 404 of a path no route serves.
  it.each(operations())("$route is served", async ({ method, path }) => {
    const response = await call(example(path), { method });
    const text = await response.text();
    expect(response.status, text).not.toBe(405);
    if (response.status === 404) {
      expect(JSON.parse(text).reason, text).not.toBe("no such route");
    }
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
