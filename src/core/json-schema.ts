/**
 * JSON Schemas for values under a key prefix (worker/schemas.ts): a
 * small, documented subset of JSON Schema (draft 2020-12), implemented
 * here by hand (no runtime dependencies).
 *
 * Supported keywords: `type` (a name or a list of names: null, boolean,
 * object, array, number, integer, string), `properties`, `required`,
 * `additionalProperties` (a boolean or a schema), `items` (one schema for
 * every item), `enum`, `const`, `minimum`, `maximum`, `exclusiveMinimum`,
 * `exclusiveMaximum` (numbers), `minLength`, `maxLength`, `pattern`
 * (core/safe-regex.ts: linear-time, a backtracking-free subset),
 * `minItems`, `maxItems`; and the annotations `$schema`, `$comment`,
 * `title`, `description`, `default`, `examples`, which change nothing.
 * A schema may also be `true` or `false`. Any other keyword (`$ref`,
 * `anyOf`, `format`, `prefixItems`...) is refused when the schema is
 * stored, never silently ignored: a schema that looks stricter than it
 * is would be worse than none.
 *
 * Lengths are counted in Unicode code points, as JSON Schema says
 * (RFC 8259 characters): "é" and an emoji outside the BMP are each one.
 *
 * The cost of validating is bounded by construction: the schema has at
 * most MAX_SCHEMA_NODES nodes and MAX_SCHEMA_DEPTH levels, and no
 * keyword combines schemas, so each node of a value is checked against
 * at most one node of the schema; `enum` and `const` compare in step
 * with the (small) constant, and patterns share a budget of
 * MAX_PATTERN_WORK steps per value (code points times NFA states), and
 * the values of one request a `PatternBudget` of MAX_REQUEST_PATTERN_WORK.
 * Violations are reported by JSON Pointer and keyword, never with the
 * value itself; at most MAX_VIOLATIONS of them.
 */

import { DomainError } from "./errors";
import { isObject } from "./validation";
import { compilePattern, type SafePattern } from "./safe-regex";

/** Most levels of nested schemas. */
export const MAX_SCHEMA_DEPTH = 32;
/** Most schema objects in one schema. */
export const MAX_SCHEMA_NODES = 1_000;
/** Most entries an `enum` may list. */
export const MAX_ENUM_ENTRIES = 256;
/** Most violations reported for one value. */
export const MAX_VIOLATIONS = 20;
/** Most pattern steps (code points times states) one value may take. */
export const MAX_PATTERN_WORK = 20_000_000;
/** Most pattern steps the values of one request may take together. */
export const MAX_REQUEST_PATTERN_WORK = 4 * MAX_PATTERN_WORK;

/** The pattern steps the values of one request have left. */
export interface PatternBudget {
  left: number;
}

/** A request's budget of pattern steps, unspent. */
export function patternBudget(): PatternBudget {
  return { left: MAX_REQUEST_PATTERN_WORK };
}

const TYPES = [
  "null",
  "boolean",
  "object",
  "array",
  "number",
  "integer",
  "string",
] as const;
type TypeName = (typeof TYPES)[number];

const ANNOTATIONS: ReadonlySet<string> = new Set([
  "$schema",
  "$comment",
  "title",
  "description",
  "default",
  "examples",
]);

const KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
]);

/** The keywords a schema may use, for error messages and docs. */
export const SUPPORTED_KEYWORDS: readonly string[] = [...KEYWORDS];

/** A compiled schema node. */
export type SchemaNode =
  | { readonly kind: "bool"; readonly allow: boolean }
  | {
      readonly kind: "schema";
      readonly types: readonly TypeName[] | null;
      readonly properties: ReadonlyMap<string, SchemaNode>;
      readonly required: readonly string[];
      /** null: any other property is allowed. */
      readonly additional: SchemaNode | null;
      readonly items: SchemaNode | null;
      readonly enumValues: readonly unknown[] | null;
      readonly constValue: { readonly value: unknown } | null;
      readonly minimum: number | null;
      readonly maximum: number | null;
      readonly exclusiveMinimum: number | null;
      readonly exclusiveMaximum: number | null;
      readonly minLength: number | null;
      readonly maxLength: number | null;
      readonly pattern: SafePattern | null;
      readonly minItems: number | null;
      readonly maxItems: number | null;
    };

/** One way a value fails its schema. */
export interface Violation {
  /** JSON Pointer (RFC 6901) to the failing part of the value; "" the whole. */
  readonly path: string;
  /** The keyword that failed (`json` when the value is not JSON at all). */
  readonly keyword: string;
  /** What is wrong, without the value. */
  readonly message: string;
}

/** Escapes one reference token of a JSON Pointer. */
export function pointerToken(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

function invalidSchema(at: string, reason: string): DomainError {
  return new DomainError(
    "invalid_request",
    `schema${at === "" ? "" : ` at ${at}`}: ${reason}`,
  );
}

/** A count keyword: a non-negative integer. */
function count(raw: unknown, at: string, name: string): number | null {
  if (raw === undefined) {
    return null;
  }
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw invalidSchema(at, `${name} must be a non-negative integer`);
  }
  return raw;
}

function bound(raw: unknown, at: string, name: string): number | null {
  if (raw === undefined) {
    return null;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw invalidSchema(at, `${name} must be a number`);
  }
  return raw;
}

/** Counts schema nodes while compiling. */
interface Budget {
  nodes: number;
}

/**
 * Compiles a schema as an operator gives it.
 * @throws DomainError `invalid_request` naming the place (a JSON Pointer
 *   into the schema) and what is wrong or not supported.
 */
export function compileSchema(raw: unknown): SchemaNode {
  return compileNode(raw, "", 0, { nodes: 0 });
}

function compileNode(
  raw: unknown,
  at: string,
  depth: number,
  budget: Budget,
): SchemaNode {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw invalidSchema(at, `nests more than ${MAX_SCHEMA_DEPTH} levels`);
  }
  budget.nodes++;
  if (budget.nodes > MAX_SCHEMA_NODES) {
    throw invalidSchema(at, `has more than ${MAX_SCHEMA_NODES} schemas`);
  }
  if (typeof raw === "boolean") {
    return { kind: "bool", allow: raw };
  }
  if (!isObject(raw)) {
    throw invalidSchema(at, "a schema must be an object, true or false");
  }
  for (const keyword of Object.keys(raw)) {
    if (!KEYWORDS.has(keyword) && !ANNOTATIONS.has(keyword)) {
      throw invalidSchema(
        at,
        `the keyword "${keyword.slice(0, 64)}" is not supported (supported: ${SUPPORTED_KEYWORDS.join(", ")})`,
      );
    }
  }
  const types = compileTypes(raw["type"], at);
  const properties = new Map<string, SchemaNode>();
  const rawProperties = raw["properties"];
  if (rawProperties !== undefined) {
    if (!isObject(rawProperties)) {
      throw invalidSchema(at, "properties must be an object");
    }
    for (const [name, child] of Object.entries(rawProperties)) {
      properties.set(
        name,
        compileNode(
          child,
          `${at}/properties/${pointerToken(name)}`,
          depth + 1,
          budget,
        ),
      );
    }
  }
  const rawRequired = raw["required"];
  let required: string[] = [];
  if (rawRequired !== undefined) {
    if (
      !Array.isArray(rawRequired) ||
      !rawRequired.every((name): name is string => typeof name === "string") ||
      new Set(rawRequired).size !== rawRequired.length
    ) {
      throw invalidSchema(at, "required must be an array of distinct strings");
    }
    required = rawRequired;
  }
  const rawAdditional = raw["additionalProperties"];
  const additional =
    rawAdditional === undefined
      ? null
      : compileNode(
          rawAdditional,
          `${at}/additionalProperties`,
          depth + 1,
          budget,
        );
  const rawItems = raw["items"];
  if (Array.isArray(rawItems)) {
    throw invalidSchema(
      at,
      "items must be one schema for every item (tuples are not supported)",
    );
  }
  const items =
    rawItems === undefined
      ? null
      : compileNode(rawItems, `${at}/items`, depth + 1, budget);
  const rawEnum = raw["enum"];
  let enumValues: unknown[] | null = null;
  if (rawEnum !== undefined) {
    if (
      !Array.isArray(rawEnum) ||
      rawEnum.length === 0 ||
      rawEnum.length > MAX_ENUM_ENTRIES
    ) {
      throw invalidSchema(
        at,
        `enum must be an array of 1 to ${MAX_ENUM_ENTRIES} values`,
      );
    }
    enumValues = rawEnum;
  }
  const rawPattern = raw["pattern"];
  let pattern: SafePattern | null = null;
  if (rawPattern !== undefined) {
    if (typeof rawPattern !== "string") {
      throw invalidSchema(at, "pattern must be a string");
    }
    try {
      pattern = compilePattern(rawPattern);
    } catch (error) {
      if (error instanceof DomainError) {
        throw invalidSchema(at, error.message);
      }
      throw error;
    }
  }
  return {
    kind: "schema",
    types,
    properties,
    required,
    additional,
    items,
    enumValues,
    constValue: "const" in raw ? { value: raw["const"] } : null,
    minimum: bound(raw["minimum"], at, "minimum"),
    maximum: bound(raw["maximum"], at, "maximum"),
    exclusiveMinimum: bound(raw["exclusiveMinimum"], at, "exclusiveMinimum"),
    exclusiveMaximum: bound(raw["exclusiveMaximum"], at, "exclusiveMaximum"),
    minLength: count(raw["minLength"], at, "minLength"),
    maxLength: count(raw["maxLength"], at, "maxLength"),
    pattern,
    minItems: count(raw["minItems"], at, "minItems"),
    maxItems: count(raw["maxItems"], at, "maxItems"),
  };
}

function compileTypes(raw: unknown, at: string): TypeName[] | null {
  if (raw === undefined) {
    return null;
  }
  const names = typeof raw === "string" ? [raw] : raw;
  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    !names.every((name) => TYPES.some((type) => type === name)) ||
    new Set(names).size !== names.length
  ) {
    throw invalidSchema(
      at,
      `type must be one of ${TYPES.join(", ")}, or a list of distinct ones`,
    );
  }
  return names as TypeName[];
}

/** Whether `value` is of the JSON type `type`. */
function hasType(value: unknown, type: TypeName): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isObject(value);
    case "array":
      return Array.isArray(value);
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "string":
      return typeof value === "string";
  }
}

/**
 * Whether two JSON values are equal (numbers by value, objects by their
 * members whatever their order). Walks in step with `constant`, so the
 * work is bounded by the constant's size, not the value's.
 */
export function jsonEqual(value: unknown, constant: unknown): boolean {
  const pending: [unknown, unknown][] = [[value, constant]];
  for (let pair = pending.pop(); pair !== undefined; pair = pending.pop()) {
    const [a, b] = pair;
    if (Array.isArray(b)) {
      if (!Array.isArray(a) || a.length !== b.length) {
        return false;
      }
      b.forEach((item, index) => pending.push([a[index], item]));
    } else if (isObject(b)) {
      if (!isObject(a)) {
        return false;
      }
      const keys = Object.keys(b);
      let size = 0;
      for (const key in a) {
        if (Object.hasOwn(a, key)) {
          size++;
          if (size > keys.length) {
            return false;
          }
        }
      }
      if (size !== keys.length) {
        return false;
      }
      for (const key of keys) {
        if (!Object.hasOwn(a, key)) {
          return false;
        }
        pending.push([a[key], b[key]]);
      }
    } else if (a !== b) {
      return false;
    }
  }
  return true;
}

/** Counts code points without building an array of them. */
function codePointLength(text: string): number {
  let length = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index++;
      }
    }
    length++;
  }
  return length;
}

/** The state of one validation. */
interface Check {
  readonly violations: Violation[];
  patternWork: number;
  /** What the request's values share, when one checks several. */
  readonly budget: PatternBudget | null;
}

function report(
  check: Check,
  path: string,
  keyword: string,
  message: string,
): void {
  if (check.violations.length < MAX_VIOLATIONS) {
    check.violations.push({ path, keyword, message });
  }
}

/**
 * Validates a parsed JSON value. Returns its violations, at most
 * MAX_VIOLATIONS, none when it is valid. Pattern steps are taken from
 * `budget`, when given: a value it cannot pay for violates `pattern`.
 */
export function validateJson(
  schema: SchemaNode,
  value: unknown,
  budget: PatternBudget | null = null,
): Violation[] {
  const check: Check = { violations: [], patternWork: 0, budget };
  validateNode(schema, value, "", check);
  return check.violations;
}

/**
 * Takes a pattern's steps from the value's allowance and the request's.
 * Returns why the pattern is not run, when either is spent.
 */
function patternRefusal(check: Check, work: number): string | null {
  check.patternWork += work;
  if (check.patternWork > MAX_PATTERN_WORK) {
    return "the value has too much text under patterns to check; shorten it or relax the schema";
  }
  if (check.budget === null) {
    return null;
  }
  if (work > check.budget.left) {
    // Spent: no later pattern of the request is run either.
    check.budget.left = 0;
    return "the request has too much text under patterns to check; send fewer values at once";
  }
  check.budget.left -= work;
  return null;
}

function validateNode(
  node: SchemaNode,
  value: unknown,
  path: string,
  check: Check,
): void {
  if (check.violations.length >= MAX_VIOLATIONS) {
    return;
  }
  if (node.kind === "bool") {
    if (!node.allow) {
      report(check, path, "false", "no value is allowed here");
    }
    return;
  }
  if (node.types !== null && !node.types.some((type) => hasType(value, type))) {
    report(check, path, "type", `must be of type ${node.types.join(" or ")}`);
    return;
  }
  if (
    node.enumValues !== null &&
    !node.enumValues.some((allowed) => jsonEqual(value, allowed))
  ) {
    report(check, path, "enum", "is not one of the allowed values");
  }
  if (node.constValue !== null && !jsonEqual(value, node.constValue.value)) {
    report(check, path, "const", "is not the required constant");
  }
  if (typeof value === "number") {
    validateNumber(node, value, path, check);
  } else if (typeof value === "string") {
    validateString(node, value, path, check);
  } else if (Array.isArray(value)) {
    if (node.minItems !== null && value.length < node.minItems) {
      report(check, path, "minItems", `has fewer than ${node.minItems} items`);
    }
    if (node.maxItems !== null && value.length > node.maxItems) {
      report(check, path, "maxItems", `has more than ${node.maxItems} items`);
    }
    if (node.items !== null) {
      for (let index = 0; index < value.length; index++) {
        if (check.violations.length >= MAX_VIOLATIONS) {
          return;
        }
        validateNode(node.items, value[index], `${path}/${index}`, check);
      }
    }
  } else if (isObject(value)) {
    validateObject(node, value, path, check);
  }
}

type Schema = Extract<SchemaNode, { kind: "schema" }>;

function validateNumber(
  node: Schema,
  value: number,
  path: string,
  check: Check,
): void {
  if (node.minimum !== null && value < node.minimum) {
    report(check, path, "minimum", `is less than ${node.minimum}`);
  }
  if (node.maximum !== null && value > node.maximum) {
    report(check, path, "maximum", `is more than ${node.maximum}`);
  }
  if (node.exclusiveMinimum !== null && value <= node.exclusiveMinimum) {
    report(
      check,
      path,
      "exclusiveMinimum",
      `is not more than ${node.exclusiveMinimum}`,
    );
  }
  if (node.exclusiveMaximum !== null && value >= node.exclusiveMaximum) {
    report(
      check,
      path,
      "exclusiveMaximum",
      `is not less than ${node.exclusiveMaximum}`,
    );
  }
}

function validateString(
  node: Schema,
  value: string,
  path: string,
  check: Check,
): void {
  if (node.minLength !== null || node.maxLength !== null) {
    const length = codePointLength(value);
    if (node.minLength !== null && length < node.minLength) {
      report(
        check,
        path,
        "minLength",
        `is shorter than ${node.minLength} characters`,
      );
    }
    if (node.maxLength !== null && length > node.maxLength) {
      report(
        check,
        path,
        "maxLength",
        `is longer than ${node.maxLength} characters`,
      );
    }
  }
  if (node.pattern !== null) {
    const refused = patternRefusal(
      check,
      (value.length + 1) * node.pattern.size,
    );
    if (refused !== null) {
      report(check, path, "pattern", refused);
    } else if (!node.pattern.test(value)) {
      report(check, path, "pattern", "does not match the pattern");
    }
  }
}

function validateObject(
  node: Schema,
  value: Record<string, unknown>,
  path: string,
  check: Check,
): void {
  for (const name of node.required) {
    if (!Object.hasOwn(value, name)) {
      report(
        check,
        path,
        "required",
        `is missing the required property ${JSON.stringify(name)}`,
      );
    }
  }
  for (const name in value) {
    if (check.violations.length >= MAX_VIOLATIONS) {
      return;
    }
    if (!Object.hasOwn(value, name)) {
      continue;
    }
    const own = node.properties.get(name);
    const child = own ?? node.additional;
    if (own === undefined && child?.kind === "bool" && !child.allow) {
      report(
        check,
        `${path}/${pointerToken(name)}`,
        "additionalProperties",
        "is a property the schema does not allow",
      );
    } else if (child !== null) {
      validateNode(child, value[name], `${path}/${pointerToken(name)}`, check);
    }
  }
}

/** Most lines a schema's summary has. */
export const MAX_SUMMARY_LINES = 40;
/** Longest line of a summary, in characters. */
const MAX_SUMMARY_LINE = 240;

/** `text` cut to at most `max` characters, never inside a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  let end = max - 3;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end--;
  }
  return `${text.slice(0, end)}...`;
}

/** A JSON constant as a summary quotes it, bounded. */
function shortJson(value: unknown): string {
  return clip(JSON.stringify(value) ?? "null", 40);
}

/** What one schema node asks of its own value, as phrases. */
function nodePhrases(node: SchemaNode): string[] {
  if (node.kind === "bool") {
    return [node.allow ? "anything" : "nothing (always refused)"];
  }
  const phrases: string[] = [];
  if (node.types !== null) {
    phrases.push(node.types.join(" or "));
  }
  if (node.constValue !== null) {
    phrases.push(`exactly ${shortJson(node.constValue.value)}`);
  }
  if (node.enumValues !== null) {
    const shown = node.enumValues.slice(0, 10).map(shortJson);
    const more = node.enumValues.length > shown.length ? ", ..." : "";
    phrases.push(`one of ${shown.join(", ")}${more}`);
  }
  const range = (
    low: number | null,
    high: number | null,
    unit: string,
  ): void => {
    if (low !== null && high !== null) {
      phrases.push(`${low} to ${high} ${unit}`);
    } else if (low !== null) {
      phrases.push(`at least ${low} ${unit}`);
    } else if (high !== null) {
      phrases.push(`at most ${high} ${unit}`);
    }
  };
  if (node.minimum !== null) {
    phrases.push(`>= ${node.minimum}`);
  }
  if (node.exclusiveMinimum !== null) {
    phrases.push(`> ${node.exclusiveMinimum}`);
  }
  if (node.maximum !== null) {
    phrases.push(`<= ${node.maximum}`);
  }
  if (node.exclusiveMaximum !== null) {
    phrases.push(`< ${node.exclusiveMaximum}`);
  }
  range(node.minLength, node.maxLength, "characters");
  if (node.pattern !== null) {
    phrases.push(`matching /${node.pattern.source}/`);
  }
  range(node.minItems, node.maxItems, "items");
  if (node.required.length > 0) {
    phrases.push(`requires ${node.required.join(", ")}`);
  }
  if (node.additional !== null && node.additional.kind === "bool") {
    if (!node.additional.allow) {
      phrases.push(
        node.properties.size === 0
          ? "no properties"
          : `no properties but ${[...node.properties.keys()].join(", ")}`,
      );
    }
  }
  return phrases.length === 0 ? ["anything"] : phrases;
}

/**
 * A schema in plain lines, one per part of the value it constrains (JSON
 * Pointer, then what it asks), breadth first: so an agent (MCP
 * `schema_get`, GET /schemas) can shape a value without reading JSON
 * Schema. At most MAX_SUMMARY_LINES lines, the last saying that more was
 * left out. Generated from the compiled schema, so it says only what is
 * enforced.
 */
export function summarizeSchema(schema: SchemaNode): string[] {
  const lines: string[] = [];
  const queue: { path: string; node: SchemaNode }[] = [
    { path: "", node: schema },
  ];
  for (let index = 0; index < queue.length; index++) {
    const entry = queue[index];
    if (entry === undefined) {
      break;
    }
    if (lines.length >= MAX_SUMMARY_LINES - 1) {
      lines.push(`... ${queue.length - index} more parts not shown`);
      break;
    }
    const { path, node } = entry;
    const line = `${path === "" ? "(value)" : path}: ${nodePhrases(node).join("; ")}`;
    lines.push(clip(line, MAX_SUMMARY_LINE));
    if (node.kind !== "schema") {
      continue;
    }
    for (const [name, child] of node.properties) {
      queue.push({ path: `${path}/${pointerToken(name)}`, node: child });
    }
    if (node.additional !== null && node.additional.kind === "schema") {
      queue.push({ path: `${path}/*`, node: node.additional });
    }
    if (node.items !== null) {
      queue.push({ path: `${path}/<index>`, node: node.items });
    }
  }
  return lines;
}
