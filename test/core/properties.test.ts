/**
 * Property tests of the parsers and validators an agent's input meets
 * first: the JSON Schema subset against a reference written here, safe
 * patterns against JavaScript's own RegExp (and a time bound on the
 * inputs that make RegExp backtrack), and the key, prefix, id and path
 * validators against what URLs and UTF-8 can carry. Inputs come from
 * test/support/fuzz.ts: fixed seeds, and a failure names its seed, case
 * and input. (compareKeys against SQLite: test/kv/key-order.test.ts.)
 */

import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/core/errors";
import { compileSchema, validateJson } from "../../src/core/json-schema";
import { compilePattern, type SafePattern } from "../../src/core/safe-regex";
import {
  MAX_ID_BYTES,
  MAX_KEY_BYTES,
  validateId,
  validateKey,
  validatePrefix,
} from "../../src/core/validation";
import { decodePath } from "../../src/routes/data";
import { stopwatch } from "../support/clock";
import { forAll, type Gen } from "../support/fuzz";

const SEEDS = [1, 2, 3, 20261218];

/** Whether `action` throws the DomainError `invalid_request`. */
function refuses(action: () => void): boolean {
  try {
    action();
  } catch (error) {
    if (error instanceof DomainError && error.code === "invalid_request") {
      return true;
    }
    throw error;
  }
  return false;
}

// Patterns.

/** Characters a pattern names and a text is made of. */
const CHARS = ["a", "b", "c", "1", "_", " ", "é", "😀", "-", "."];
/** And the ones only a text has: line ends and odd spaces. */
const TEXT_CHARS = [...CHARS, "\n", "\t", "\u00a0", "\u2028", "Z", "9"];
const ESCAPES = [
  "\\d",
  "\\D",
  "\\w",
  "\\W",
  "\\s",
  "\\S",
  "\\t",
  "\\n",
  "\\x61",
  "\\u00e9",
  "\\.",
  "\\*",
  "\\(",
  "\\)",
  "\\[",
  "\\]",
  "\\{",
  "\\}",
  "\\|",
  "\\/",
  "\\^",
  "\\$",
  "\\\\",
  "\\+",
  "\\?",
];
const CLASS_ITEMS = [
  "a",
  "b",
  "é",
  "😀",
  "a-c",
  "0-9",
  "\\d",
  "\\s",
  "\\w",
  "_",
  "\\-",
  "\\]",
  ".",
];
const QUANTIFIERS = ["*", "+", "?", "{2}", "{0,}", "{1,}", "{0,2}", "{1,3}"];

/** A pattern of the supported syntax, which RegExp reads the same way. */
function pattern(gen: Gen, depth = 0): string {
  const alternatives = gen.chance(0.2) ? 2 : 1;
  const options: string[] = [];
  for (let option = 0; option < alternatives; option++) {
    options.push(
      gen.join(gen.between(depth === 0 ? 1 : 0, 4), () => {
        if (gen.chance(0.08)) {
          return gen.pick(["^", "$"]);
        }
        const atom = (() => {
          const kind = gen.int(10);
          if (kind < 4) {
            return gen.pick(CHARS.filter((char) => char !== "."));
          }
          if (kind < 5) {
            return ".";
          }
          if (kind < 7) {
            return gen.pick(ESCAPES);
          }
          if (kind < 8 || depth >= 2) {
            return `[${gen.chance(0.3) ? "^" : ""}${gen.join(gen.between(1, 3), () => gen.pick(CLASS_ITEMS))}]`;
          }
          return `(${gen.chance(0.5) ? "?:" : ""}${pattern(gen, depth + 1)})`;
        })();
        if (!gen.chance(0.35)) {
          return atom;
        }
        return atom + gen.pick(QUANTIFIERS) + (gen.chance(0.2) ? "?" : "");
      }),
    );
  }
  return options.join("|");
}

function text(gen: Gen, max = 8): string {
  return gen.join(gen.int(max + 1), () => gen.pick(TEXT_CHARS));
}

describe("safe patterns", () => {
  it("match exactly what RegExp matches, on the supported syntax", async () => {
    let matched = 0;
    let missed = 0;
    await forAll(
      "pattern vs RegExp",
      { seeds: SEEDS, cases: 400 },
      (gen) => ({
        source: pattern(gen),
        texts: Array.from({ length: 6 }, () => text(gen)),
      }),
      ({ source, texts }) => {
        const safe = compilePattern(source);
        const reference = new RegExp(source, "u");
        for (const sample of texts) {
          const expected = reference.test(sample);
          expect(safe.test(sample), JSON.stringify(sample)).toBe(expected);
          if (expected) {
            matched++;
          } else {
            missed++;
          }
        }
      },
    );
    // The generator reaches both answers often, or it tests nothing.
    expect(Math.min(matched, missed)).toBeGreaterThan(1_000);
  });

  it("take time linear in the text, where RegExp backtracks", async () => {
    // Each of these takes RegExp exponential or high-polynomial time on
    // a few dozen characters ending in a mismatch (do not run them
    // there). The stopwatch crosses I/O on each side, so it measures.
    const adversarial = [
      "(a+)+$",
      "(a|aa)+$",
      "(a|a?)+b",
      "(\\d*)*x",
      "\\d*\\d*\\d*\\d*\\d*x",
      "(.*a){12}$",
      "^(\\w+\\s?)*$",
      "(a*)*(b*)*c",
    ];
    for (const source of adversarial) {
      const safe = compilePattern(source);
      for (const sample of [
        `${"a".repeat(20_000)}!`,
        `${"1".repeat(20_000)}!`,
        `${"ab ".repeat(7_000)}!`,
      ]) {
        const elapsed = await stopwatch();
        safe.test(sample);
        // 20,000 characters times at most 512 states: a fraction of a
        // second, and far under this on the busiest runner; a
        // backtracking engine would not finish at all.
        expect(await elapsed(), source).toBeLessThan(30_000);
      }
    }
  });

  it("looks a character up in a large class without scanning it", async () => {
    // 248 separate characters, out of order and with repeats, in a
    // negated class copied into every state of a counted repeat.
    const members = Array.from({ length: 248 }, (_, index) =>
      String.fromCodePoint(0x4e00 + ((index * 37) % 248) * 2),
    );
    const source = `[^${members.join("")}${members[0]}]{0,250}$`;
    const safe = compilePattern(source);
    const reference = new RegExp(source, "u");
    for (const sample of ["plain", members[5] ?? "", `ok${members[200]}`, ""]) {
      expect(safe.test(sample), sample).toBe(reference.test(sample));
    }
    // The largest value the work budget admits for a pattern this size,
    // against the same repeat over a class of one character: as many
    // states, and nothing to scan. Scanning the class at each step took
    // ten times as long (review); the two are timed side by side, the
    // best of three, so a busy machine slows both alike.
    const small = compilePattern("[^b]{0,250}$");
    const text = "a".repeat(39_000);
    const best = async (pattern: SafePattern): Promise<number> => {
      let least = Infinity;
      for (let round = 0; round < 3; round++) {
        // semguard: -typescript/no-await-in-loop -- timed one after another
        const elapsed = await stopwatch();
        pattern.test(text);
        // semguard: -typescript/no-await-in-loop -- timed one after another
        least = Math.min(least, await elapsed());
      }
      return least;
    };
    const plain = await best(small);
    expect(await best(safe)).toBeLessThan(Math.max(plain, 50) * 4);
  });
});

describe("the stopwatch", () => {
  it("sees synchronous work, which workerd's clock alone does not", async () => {
    // Without crossing I/O, Date.now() reads the same before and after
    // this loop, and every time bound above would pass vacuously.
    const elapsed = await stopwatch();
    let sum = 0;
    for (let index = 0; index < 20_000_000; index++) {
      sum = (sum + index) % 1_000_003;
    }
    expect(sum).toBeGreaterThanOrEqual(0);
    expect(await elapsed()).toBeGreaterThan(0);
  });
});

// JSON Schema.

const NAMES = ["a", "b", "é", "", "__proto__", "constructor", "a/b~c"];
const NUMBERS = [-1, 0, 0.5, 1, 2, 3, 1e21, -2.5];
const TYPE_NAMES = [
  "null",
  "boolean",
  "object",
  "array",
  "number",
  "integer",
  "string",
] as const;

/** Builds an object with own properties, "__proto__" included. */
function objectOf(entries: [string, unknown][]): Record<string, unknown> {
  return Object.fromEntries(entries);
}

function jsonValue(gen: Gen, depth = 0): unknown {
  const kind = gen.int(depth >= 2 ? 4 : 6);
  switch (kind) {
    case 0:
      return gen.pick([null, true, false]);
    case 1:
      return gen.pick(NUMBERS);
    case 2:
    case 3:
      return gen.join(gen.int(4), () =>
        gen.pick(["a", "b", "1", "é", "😀", "\ud800"]),
      );
    case 4:
      return gen.list(3, () => jsonValue(gen, depth + 1));
    default:
      return objectOf(
        gen.list(3, () => [gen.pick(NAMES), jsonValue(gen, depth + 1)]),
      );
  }
}

function distinct<T>(gen: Gen, items: readonly T[], max: number): T[] {
  return [...new Set(gen.list(max, () => gen.pick(items)))];
}

function schema(gen: Gen, depth = 0): unknown {
  if (gen.chance(0.1)) {
    return gen.chance(0.7);
  }
  const entries: [string, unknown][] = [];
  const add = (keyword: string, p: number, make: () => unknown) => {
    if (gen.chance(p)) {
      entries.push([keyword, make()]);
    }
  };
  add("type", 0.4, () => {
    const names = distinct(gen, TYPE_NAMES, 2);
    return names.length === 1 && gen.chance(0.5)
      ? names[0]
      : names.length === 0
        ? "string"
        : names;
  });
  if (depth < 3) {
    add("properties", 0.3, () =>
      objectOf(
        distinct(gen, NAMES, 3).map((name) => [name, schema(gen, depth + 1)]),
      ),
    );
    add("additionalProperties", 0.2, () => schema(gen, depth + 1));
    add("items", 0.2, () => schema(gen, depth + 1));
  }
  add("required", 0.2, () => distinct(gen, NAMES, 2));
  add("enum", 0.1, () => [
    jsonValue(gen),
    ...gen.list(2, () => jsonValue(gen)),
  ]);
  add("const", 0.05, () => jsonValue(gen));
  for (const keyword of [
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
  ]) {
    add(keyword, 0.1, () => gen.pick(NUMBERS));
  }
  for (const keyword of ["minLength", "maxLength", "minItems", "maxItems"]) {
    add(keyword, 0.1, () => gen.int(4));
  }
  add("pattern", 0.15, () => pattern(gen, 1));
  add("title", 0.05, () => "a title");
  return objectOf(entries);
}

/** Equal as JSON: objects whatever their order, numbers by value. */
function referenceEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => referenceEqual(item, b[index]))
    );
  }
  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) {
      return false;
    }
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every(
        (key) => Object.hasOwn(b, key) && referenceEqual(a[key], b[key]),
      )
    );
  }
  return a === b;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasTypeName(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    default:
      return typeof value === "string";
  }
}

/** The subset's meaning, as draft 2020-12 states it, written plainly. */
function referenceValid(raw: unknown, value: unknown): boolean {
  if (typeof raw === "boolean") {
    return raw;
  }
  const s = raw as Record<string, unknown>;
  const has = (keyword: string) => Object.hasOwn(s, keyword);
  if (has("type")) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((type) => hasTypeName(value, type as string))) {
      return false;
    }
  }
  if (
    has("enum") &&
    !(s.enum as unknown[]).some((item) => referenceEqual(value, item))
  ) {
    return false;
  }
  if (has("const") && !referenceEqual(value, s.const)) {
    return false;
  }
  if (typeof value === "number") {
    const bound = (keyword: string) => s[keyword] as number;
    if (
      (has("minimum") && value < bound("minimum")) ||
      (has("maximum") && value > bound("maximum")) ||
      (has("exclusiveMinimum") && value <= bound("exclusiveMinimum")) ||
      (has("exclusiveMaximum") && value >= bound("exclusiveMaximum"))
    ) {
      return false;
    }
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (
      (has("minLength") && length < (s.minLength as number)) ||
      (has("maxLength") && length > (s.maxLength as number)) ||
      (has("pattern") && !new RegExp(s.pattern as string, "u").test(value))
    ) {
      return false;
    }
  }
  if (Array.isArray(value)) {
    if (
      (has("minItems") && value.length < (s.minItems as number)) ||
      (has("maxItems") && value.length > (s.maxItems as number)) ||
      (has("items") && !value.every((item) => referenceValid(s.items, item)))
    ) {
      return false;
    }
  }
  if (isPlainObject(value)) {
    const properties = (s.properties ?? {}) as Record<string, unknown>;
    if (
      has("required") &&
      !(s.required as string[]).every((name) => Object.hasOwn(value, name))
    ) {
      return false;
    }
    for (const name of Object.keys(value)) {
      const child = Object.hasOwn(properties, name)
        ? properties[name]
        : s.additionalProperties;
      if (child !== undefined && !referenceValid(child, value[name])) {
        return false;
      }
    }
  }
  return true;
}

/** Resolves a JSON Pointer in `value`: each violation's path must. */
function resolves(value: unknown, pointer: string): boolean {
  if (pointer === "") {
    return true;
  }
  let at: unknown = value;
  for (const token of pointer.slice(1).split("/")) {
    const name = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (
      (typeof at !== "object" || at === null || !Object.hasOwn(at, name)) &&
      !(Array.isArray(at) && /^(0|[1-9]\d*)$/.test(name) && +name < at.length)
    ) {
      return false;
    }
    at = (at as Record<string, unknown>)[name];
  }
  return true;
}

describe("JSON Schema subset", () => {
  it("accepts exactly what the reference accepts, and points at real parts", async () => {
    let valid = 0;
    let invalid = 0;
    await forAll(
      "schema vs reference",
      { seeds: SEEDS, cases: 500 },
      (gen) => {
        const raw = schema(gen);
        // What a client sends goes through JSON: so do both here.
        return {
          schema: JSON.parse(JSON.stringify(raw)) as unknown,
          values: Array.from(
            { length: 4 },
            () => JSON.parse(JSON.stringify(jsonValue(gen))) as unknown,
          ),
        };
      },
      ({ schema: raw, values }) => {
        const compiled = compileSchema(raw);
        for (const value of values) {
          const violations = validateJson(compiled, value);
          const expected = referenceValid(raw, value);
          expect(violations.length === 0, JSON.stringify(value)).toBe(expected);
          for (const violation of violations) {
            expect(resolves(value, violation.path), violation.path).toBe(true);
          }
          if (expected) {
            valid++;
          } else {
            invalid++;
          }
        }
      },
    );
    expect(Math.min(valid, invalid)).toBeGreaterThan(500);
  });
});

// Validators.

/** Pieces of keys, chosen around each rule's edges. */
const KEY_PIECES = [
  "a",
  "Z",
  "0",
  "/",
  ".",
  "..",
  "%",
  "%2e",
  "%2F",
  "?",
  "#",
  " ",
  "+",
  "é",
  "\u0800",
  "\uffff",
  "😀",
  "\ud800",
  "\udfff",
  "\udc00\ud800",
  "\u0000",
  "\\",
  "{",
  "}",
];

function key(gen: Gen): string {
  if (gen.chance(0.1)) {
    // Near the byte limit: 3-byte characters, a few either side of it.
    return "\u0800".repeat(gen.between(168, 172));
  }
  if (gen.chance(0.1)) {
    return "a".repeat(gen.between(MAX_KEY_BYTES - 2, MAX_KEY_BYTES + 2));
  }
  return gen.join(gen.int(7), () => gen.pick(KEY_PIECES));
}

/** Whether `text` is well-formed UTF-16: encodeURIComponent says so. */
function wellFormed(text: string): boolean {
  try {
    encodeURIComponent(text);
    return true;
  } catch {
    return false;
  }
}

/** A key's URL path as a client writes it: segments encoded, "/" kept. */
function pathOf(key: string): string {
  return `/kv/${key.split("/").map(encodeURIComponent).join("/")}`;
}

/** What the URL parser leaves of a key's path, decoded back. */
function throughUrl(key: string): string {
  const { pathname } = new URL(`https://stratadb.invalid${pathOf(key)}`);
  return decodeURIComponent(pathname.slice("/kv/".length));
}

describe("validators", () => {
  it("take a key exactly when it can be addressed by URL", async () => {
    await forAll(
      "validateKey",
      { seeds: SEEDS, cases: 2_000 },
      key,
      (candidate) => {
        const expected =
          candidate.length > 0 &&
          wellFormed(candidate) &&
          new TextEncoder().encode(candidate).length <= MAX_KEY_BYTES &&
          throughUrl(candidate) === candidate;
        expect(!refuses(() => validateKey(candidate))).toBe(expected);
        if (expected) {
          expect(decodePath(encodeURIComponent(candidate))).toBe(candidate);
        }
      },
    );
  });

  it("take a prefix exactly when it is well-formed and short enough", async () => {
    await forAll(
      "validatePrefix",
      { seeds: SEEDS, cases: 2_000 },
      key,
      (candidate) => {
        const expected =
          wellFormed(candidate) &&
          new TextEncoder().encode(candidate).length <= MAX_KEY_BYTES;
        expect(!refuses(() => validatePrefix(candidate))).toBe(expected);
      },
    );
  });

  it("take an id exactly when it is a short, URL-safe, plain segment", async () => {
    const safe = new Set(
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.:@-",
    );
    await forAll(
      "validateId",
      { seeds: SEEDS, cases: 2_000 },
      (gen) =>
        gen.chance(0.1)
          ? "a".repeat(gen.between(MAX_ID_BYTES - 1, MAX_ID_BYTES + 1))
          : gen.join(gen.int(4), () =>
              gen.pick([...KEY_PIECES, "_", ":", "@", "-", "A"]),
            ),
      (candidate) => {
        const expected =
          candidate.length > 0 &&
          candidate.length <= MAX_ID_BYTES &&
          [...candidate].every((char) => safe.has(char)) &&
          candidate !== "." &&
          candidate !== "..";
        expect(!refuses(() => validateId(candidate, "id"))).toBe(expected);
        if (expected) {
          // An id is a path segment the URL parser leaves alone.
          expect(
            new URL(`https://stratadb.invalid/ledger/accounts/${candidate}`)
              .pathname,
          ).toBe(`/ledger/accounts/${candidate}`);
        }
      },
    );
  });

  it("decode a path piece exactly when it is valid percent-encoding", async () => {
    const pieces = [
      "a",
      "%",
      "%2",
      "%2F",
      "%2f",
      "%G0",
      "%C3%A9",
      "%C3",
      "%E0%A0%80",
      "%ED%A0%80",
      "%F0%9F%98%80",
      "%F4%90%80%80",
      "%FF",
      "%00",
      "é",
    ];
    await forAll(
      "decodePath",
      { seeds: SEEDS, cases: 1_000 },
      (gen) => gen.join(gen.int(4), () => gen.pick(pieces)),
      (encoded) => {
        let expected: string | null;
        try {
          expected = decodeURIComponent(encoded);
        } catch {
          expected = null;
        }
        if (expected === null) {
          expect(refuses(() => decodePath(encoded))).toBe(true);
        } else {
          expect(decodePath(encoded)).toBe(expected);
          // Nothing decodes to a lone surrogate.
          expect(wellFormed(expected)).toBe(true);
        }
      },
    );
  });
});
