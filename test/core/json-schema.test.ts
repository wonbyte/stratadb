/**
 * The JSON Schema subset (src/core/json-schema.ts), its linear-time
 * patterns (src/core/safe-regex.ts), the schema summaries agents read,
 * and the field-level diff of a change set's review (src/core/json-diff.ts).
 */
import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/core/errors";
import { jsonFieldDiff, MAX_FIELD_CHANGES } from "../../src/core/json-diff";
import {
  compileSchema,
  jsonEqual,
  MAX_SCHEMA_DEPTH,
  MAX_SUMMARY_LINES,
  MAX_REQUEST_PATTERN_WORK,
  MAX_VIOLATIONS,
  patternBudget,
  summarizeSchema,
  validateJson,
} from "../../src/core/json-schema";
import {
  compilePattern,
  MAX_PATTERN_LENGTH,
  MAX_PATTERN_STATES,
} from "../../src/core/safe-regex";
import { stopwatch } from "../support/clock";

function errors(schema: unknown, value: unknown): string[] {
  return validateJson(compileSchema(schema), value).map(
    (violation) => `${violation.path} ${violation.keyword}`,
  );
}

function refused(schema: unknown): string {
  try {
    compileSchema(schema);
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe("invalid_request");
    return (error as DomainError).message;
  }
  throw new Error("the schema compiled");
}

describe("validateJson", () => {
  // [schema, value, the violations as "path keyword"]
  const cases: [string, unknown, unknown, string[]][] = [
    ["true accepts anything", true, { a: [1] }, []],
    ["false refuses everything", false, 1, [" false"]],
    ["empty schema accepts anything", {}, null, []],
    ["type string", { type: "string" }, "x", []],
    ["type string, a number", { type: "string" }, 1, [" type"]],
    ["type list", { type: ["string", "null"] }, null, []],
    ["integer accepts 1.0", { type: "integer" }, 1.0, []],
    ["integer refuses 1.5", { type: "integer" }, 1.5, [" type"]],
    ["number accepts an integer", { type: "number" }, 3, []],
    ["array is not an object", { type: "object" }, [], [" type"]],
    ["null is not an object", { type: "object" }, null, [" type"]],
    ["boolean", { type: "boolean" }, false, []],
    [
      "required",
      { type: "object", required: ["a", "b"] },
      { a: 1 },
      [" required"],
    ],
    [
      "properties checked where present",
      { properties: { a: { type: "string" } } },
      { a: 1, b: 2 },
      ["/a type"],
    ],
    [
      "additionalProperties false",
      { properties: { a: {} }, additionalProperties: false },
      { a: 1, b: 2 },
      ["/b additionalProperties"],
    ],
    [
      "additionalProperties schema",
      { properties: { a: {} }, additionalProperties: { type: "number" } },
      { a: "x", b: 2, c: "y" },
      ["/c type"],
    ],
    [
      "items",
      { type: "array", items: { type: "integer" } },
      [1, "2", 3, null],
      ["/1 type", "/3 type"],
    ],
    ["minItems", { minItems: 2 }, [1], [" minItems"]],
    ["maxItems", { maxItems: 1 }, [1, 2], [" maxItems"]],
    ["items ignore non-arrays", { items: false }, "x", []],
    ["enum", { enum: ["a", 1, null] }, 1, []],
    ["enum miss", { enum: ["a", 1, null] }, "b", [" enum"]],
    ["enum compares deeply", { enum: [{ a: [1, 2] }] }, { a: [1, 2] }, []],
    [
      "enum object order does not matter",
      { enum: [{ a: 1, b: 2 }] },
      { b: 2, a: 1 },
      [],
    ],
    ["const", { const: { x: 1 } }, { x: 1 }, []],
    ["const miss", { const: { x: 1 } }, { x: 1, y: 2 }, [" const"]],
    ["const 1 equals 1.0", { const: 1 }, 1.0, []],
    ["minimum", { minimum: 0 }, -1, [" minimum"]],
    ["minimum inclusive", { minimum: 0 }, 0, []],
    ["exclusiveMinimum", { exclusiveMinimum: 0 }, 0, [" exclusiveMinimum"]],
    ["maximum", { maximum: 10 }, 11, [" maximum"]],
    ["exclusiveMaximum", { exclusiveMaximum: 10 }, 10, [" exclusiveMaximum"]],
    ["number bounds ignore strings", { minimum: 5 }, "1", []],
    ["minLength", { minLength: 2 }, "a", [" minLength"]],
    ["maxLength", { maxLength: 2 }, "abc", [" maxLength"]],
    ["pattern", { pattern: "^[a-z]+$" }, "abc", []],
    ["pattern miss", { pattern: "^[a-z]+$" }, "ab1", [" pattern"]],
    ["pattern is not anchored", { pattern: "b" }, "abc", []],
    [
      "pointers escape ~ and /",
      { properties: { "a/b": { properties: { "c~d": { type: "string" } } } } },
      { "a/b": { "c~d": 1 } },
      ["/a~1b/c~0d type"],
    ],
    [
      "nested",
      {
        type: "object",
        required: ["user"],
        properties: {
          user: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", minLength: 1 },
              tags: { type: "array", items: { enum: ["a", "b"] } },
            },
          },
        },
      },
      { user: { name: "", tags: ["a", "c"] } },
      ["/user/name minLength", "/user/tags/1 enum"],
    ],
    [
      "annotations change nothing",
      {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        $comment: "c",
        title: "t",
        description: "d",
        default: 1,
        examples: [1],
        type: "integer",
      },
      2,
      [],
    ],
  ];
  it.each(cases)("%s", (_name, schema, value, expected) => {
    expect(errors(schema, value)).toEqual(expected);
  });

  it("counts lengths in code points, not UTF-16 units", () => {
    const emoji = "\u{1F600}";
    expect(emoji.length).toBe(2);
    expect(errors({ maxLength: 1 }, emoji)).toEqual([]);
    expect(errors({ minLength: 2 }, emoji)).toEqual([" minLength"]);
    expect(errors({ maxLength: 3 }, "é\u{1F600}x")).toEqual([]);
    expect(errors({ maxLength: 2 }, "é\u{1F600}x")).toEqual([" maxLength"]);
  });

  it("matches patterns by code point", () => {
    expect(errors({ pattern: "^.$" }, "\u{1F600}")).toEqual([]);
    expect(errors({ pattern: "^..$" }, "\u{1F600}")).toEqual([" pattern"]);
  });

  it("reports at most MAX_VIOLATIONS, without the value", () => {
    const value = Array.from({ length: 100 }, () => "secret-value");
    const found = validateJson(
      compileSchema({ items: { type: "integer" } }),
      value,
    );
    expect(found).toHaveLength(MAX_VIOLATIONS);
    expect(JSON.stringify(found)).not.toContain("secret-value");
  });

  it("takes the patterns of a request's values from one budget", () => {
    const schema = compileSchema({ type: "string", pattern: "^[a-z]*$" });
    const { size } = compilePattern("^[a-z]*$");
    // Each value is well within a value's own allowance; four of five
    // fit the request's.
    const length = Math.floor(MAX_REQUEST_PATTERN_WORK / 4.5 / size);
    const value = "a".repeat(length);
    const budget = patternBudget();
    const outcomes = [1, 2, 3, 4, 5, 6].map(() =>
      validateJson(schema, value, budget),
    );
    expect(outcomes.slice(0, 4)).toEqual([[], [], [], []]);
    for (const refused of outcomes.slice(4)) {
      expect(refused).toEqual([
        {
          path: "",
          keyword: "pattern",
          message:
            "the request has too much text under patterns to check; send fewer values at once",
        },
      ]);
    }
    // Spent for good: a short value is not let through unchecked after.
    expect(validateJson(schema, "a", budget)).toHaveLength(1);
    // And without a shared budget each value is checked on its own.
    expect(validateJson(schema, value)).toEqual([]);
  });

  it("validates a deep value without recursion limits", () => {
    let value: unknown = 1;
    for (let i = 0; i < 10_000; i++) {
      value = [value];
    }
    expect(errors({ type: "array" }, value)).toEqual([]);
    expect(jsonEqual(value, value)).toBe(true);
  });
});

describe("compileSchema refuses loudly", () => {
  it.each([
    ["$ref", { $ref: "#/x" }],
    ["anyOf", { anyOf: [{}] }],
    ["format", { type: "string", format: "email" }],
    ["prefixItems", { prefixItems: [{}] }],
    ["a nested unknown keyword", { properties: { a: { oneOf: [] } } }],
    ["an unknown type", { type: "date" }],
    ["items as a list", { items: [{}] }],
    ["a negative count", { minLength: -1 }],
    ["a fractional count", { maxItems: 1.5 }],
    ["a non-numeric bound", { minimum: "1" }],
    ["required not strings", { required: [1] }],
    ["null", null],
    ["a number", 3],
    ["a backreference", { pattern: "(a)\\1" }],
    ["half a surrogate pair as an escape", { pattern: "\\uD83D\\uDE00" }],
    ["a lookahead", { pattern: "a(?=b)" }],
    ["a lookbehind", { pattern: "(?<=a)b" }],
    ["a named group", { pattern: "(?<n>a)" }],
    ["a word boundary", { pattern: "\\bword" }],
    ["a property escape", { pattern: "\\p{L}" }],
    ["an unbalanced group", { pattern: "(a" }],
    ["a stray brace", { pattern: "a{" }],
    ["a dangling quantifier", { pattern: "*a" }],
  ])("%s", (_name, schema) => {
    expect(refused(schema).length).toBeGreaterThan(0);
  });

  it("names an unsupported keyword", () => {
    expect(refused({ properties: { a: { allOf: [] } } })).toContain("allOf");
  });

  it("bounds depth and size", () => {
    let deep: unknown = {};
    for (let i = 0; i < MAX_SCHEMA_DEPTH + 2; i++) {
      deep = { items: deep };
    }
    refused(deep);
    const wide = {
      properties: Object.fromEntries(
        Array.from({ length: 2_000 }, (_, i) => [`p${i}`, {}]),
      ),
    };
    refused(wide);
    refused({ enum: Array.from({ length: 1_000 }, (_, i) => i) });
  });
});

describe("safe patterns", () => {
  const patterns = [
    "^abc$",
    "a|b|cd",
    "^(ab)*c?$",
    "^[a-z0-9_-]{3,16}$",
    "^\\d{4}-\\d{2}-\\d{2}$",
    "^[^@\\s]+@[^@\\s]+\\.[a-z]{2,}$",
    "\\w+\\s\\W",
    "^(?:x|yz)+$",
    "colou?r",
    "^a{2}b{1,}c{0,2}$",
    "\\x41\\u0042",
    "[\\]\\-]",
    "^.*$",
    "a+?b",
  ];
  const texts = [
    "",
    "abc",
    "ababc",
    "user_name-1",
    "2024-01-31",
    "a@b.co",
    "hello world!",
    "xyzx",
    "color",
    "colour",
    "aabbbcc",
    "AB",
    "]",
    "-",
    "aab",
    "\u{1F600}",
  ];
  it("agree with JavaScript's own engine", () => {
    for (const source of patterns) {
      const ours = compilePattern(source);
      const theirs = new RegExp(source, "u");
      for (const text of texts) {
        expect(ours.test(text), `/${source}/ on ${JSON.stringify(text)}`).toBe(
          theirs.test(text),
        );
      }
    }
  });

  it("match catastrophic patterns in linear time", async () => {
    const evil = "a".repeat(5_000) + "!";
    for (const source of [
      "^(a+)+$",
      "^(a|a)*$",
      "^(a|aa)+$",
      "(\\w*)*x",
      "\\d*\\d*\\d*\\d*\\d*x",
      "^(.*a){12}$",
    ]) {
      const elapsed = await stopwatch();
      const pattern = compilePattern(source);
      expect(pattern.test(evil)).toBe(false);
      // Milliseconds; a backtracking engine would not finish at all.
      expect(await elapsed()).toBeLessThan(30_000);
    }
  });

  it("bounds a pattern's size", () => {
    expect(() => compilePattern("a".repeat(MAX_PATTERN_LENGTH + 1))).toThrow(
      DomainError,
    );
    // Repetitions count every copy.
    expect(() =>
      compilePattern(`(a{200}){${Math.ceil(MAX_PATTERN_STATES / 200) + 1}}`),
    ).toThrow(DomainError);
  });
});

describe("summarizeSchema", () => {
  it("says what a schema asks, by JSON Pointer", () => {
    const lines = summarizeSchema(
      compileSchema({
        type: "object",
        required: ["name"],
        additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 64 },
          age: { type: "integer", minimum: 0 },
          role: { enum: ["admin", "user"] },
          tags: { type: "array", maxItems: 5, items: { pattern: "^[a-z]+$" } },
        },
      }),
    );
    expect(lines).toEqual([
      "(value): object; requires name; no properties but name, age, role, tags",
      "/name: string; 1 to 64 characters",
      "/age: integer; >= 0",
      '/role: one of "admin", "user"',
      "/tags: array; at most 5 items",
      "/tags/<index>: matching /^[a-z]+$/",
    ]);
  });

  it("is bounded", () => {
    const lines = summarizeSchema(
      compileSchema({
        properties: Object.fromEntries(
          Array.from({ length: 200 }, (_, i) => [`p${i}`, { type: "string" }]),
        ),
      }),
    );
    expect(lines).toHaveLength(MAX_SUMMARY_LINES);
    expect(lines.at(-1)).toMatch(/more parts not shown/);
    expect(summarizeSchema(compileSchema(true))).toEqual(["(value): anything"]);
    expect(summarizeSchema(compileSchema(false))).toEqual([
      "(value): nothing (always refused)",
    ]);
  });
});

describe("jsonFieldDiff", () => {
  it("lists added, removed and changed parts by JSON Pointer", () => {
    expect(
      jsonFieldDiff(
        JSON.stringify({ a: 1, b: { c: [1, 2, 3], d: "x" }, "e/f": true }),
        JSON.stringify({ a: 1, b: { c: [1, 5], d: { z: 1 } }, g: null }),
      ),
    ).toEqual({
      changes: [
        { path: "/e~1f", op: "removed" },
        { path: "/g", op: "added" },
        { path: "/b/c/2", op: "removed" },
        { path: "/b/c/1", op: "changed" },
        { path: "/b/d", op: "changed" },
      ],
      truncated: false,
    });
  });

  it("has no fields for scalars, text, or a change of kind", () => {
    expect(jsonFieldDiff("1", "2")).toBeNull();
    expect(jsonFieldDiff("not json", "{}")).toBeNull();
    expect(jsonFieldDiff("{}", "[]")).toBeNull();
    expect(jsonFieldDiff("{}", "{}")).toEqual({
      changes: [],
      truncated: false,
    });
  });

  it("is bounded", () => {
    const many = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`k${i}`, i]),
    );
    const diff = jsonFieldDiff("{}", JSON.stringify(many));
    expect(diff?.changes).toHaveLength(MAX_FIELD_CHANGES);
    expect(diff?.truncated).toBe(true);
    const wide = JSON.stringify(Array.from({ length: 20_000 }, () => 1));
    expect(jsonFieldDiff(wide, wide)?.truncated).toBe(true);
  });
});
