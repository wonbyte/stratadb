/**
 * Regular expressions for JSON Schema `pattern` (core/json-schema.ts),
 * matched in time linear in the text: no catastrophic backtracking.
 *
 * A pattern an operator puts in a schema is tested against every string
 * an agent writes under its prefix. JavaScript's own engine backtracks,
 * so a pattern such as `(a+)+$` takes exponential time on a string of a
 * few dozen characters, and `\d*\d*\d*\d*x` polynomial time of a high
 * degree: one write could hold the Worker for seconds or more. So a
 * pattern is parsed here, into a Thompson NFA (a state machine with
 * empty moves), and matched by following every state at once: each
 * character of the text is looked at once, against at most
 * MAX_PATTERN_STATES states, whatever the pattern.
 *
 * The syntax is the common subset of ECMA-262 that needs no
 * backtracking: literals; `.`; character classes `[...]`, `[^...]` with
 * ranges; the escapes `\d \D \w \W \s \S`, `\t \n \r \f \v \0`, `\xHH`,
 * `\uHHHH` and an escaped punctuation character; groups `(...)` and
 * `(?:...)` (capturing makes no difference to a match); alternation `|`;
 * the quantifiers `* + ? {n} {n,} {n,m}` (a lazy `?` after one is
 * accepted and changes nothing for a yes-or-no match); and the anchors
 * `^` and `$` (of the whole string: no flags). Refused, loudly, when the
 * schema is stored: backreferences, lookaround, named groups, word
 * boundaries, Unicode property escapes, and anything else. As in JSON
 * Schema, a pattern is not anchored: it matches when it matches anywhere
 * in the string. Matching is by code point, so `.` is one character
 * however JavaScript stores it.
 */

import { DomainError } from "./errors";

/** Longest pattern accepted, in UTF-16 code units. */
export const MAX_PATTERN_LENGTH = 512;

/** Most NFA states a pattern may compile to (repetitions count each copy). */
export const MAX_PATTERN_STATES = 512;

/** Largest count a `{n,m}` quantifier may name. */
const MAX_REPEAT = 256;

/** A set of characters: ranges of code points, and the class escapes. */
interface CharSet {
  readonly negated: boolean;
  /** Inclusive code point ranges, sorted and disjoint (mergeRanges). */
  readonly ranges: readonly (readonly [number, number])[];
  /** Class escapes in it: d, D, w, W, s, S. */
  readonly classes: readonly string[];
}

type Node =
  | { readonly kind: "char"; readonly set: CharSet }
  | { readonly kind: "any" }
  | { readonly kind: "bol" }
  | { readonly kind: "eol" }
  | { readonly kind: "seq"; readonly items: readonly Node[] }
  | { readonly kind: "alt"; readonly options: readonly Node[] }
  | {
      readonly kind: "repeat";
      readonly item: Node;
      readonly min: number;
      /** null: no upper bound. */
      readonly max: number | null;
    };

function refuse(reason: string): DomainError {
  return new DomainError("invalid_request", `pattern: ${reason}`);
}

/** Whitespace as ECMA-262's `\s` has it. */
function isSpace(code: number): boolean {
  return (
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isWord(code: number): boolean {
  return (
    isDigit(code) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

function inClass(name: string, code: number): boolean {
  switch (name) {
    case "d":
      return isDigit(code);
    case "D":
      return !isDigit(code);
    case "w":
      return isWord(code);
    case "W":
      return !isWord(code);
    case "s":
      return isSpace(code);
    default:
      return !isSpace(code);
  }
}

/**
 * A class's ranges sorted and merged, so that a character is looked up
 * in them by halving (inSet): a class of many separate characters, copied
 * into every state of a counted repeat, would otherwise cost its length
 * at every step, far past what the work budget counts (states).
 */
function mergeRanges(
  ranges: readonly (readonly [number, number])[],
): [number, number][] {
  const sorted = ranges
    .map(([low, high]): [number, number] => [low, high])
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [low, high] of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && low <= last[1] + 1) {
      last[1] = Math.max(last[1], high);
    } else {
      merged.push([low, high]);
    }
  }
  return merged;
}

/** Whether `code` is in one of `ranges`, which mergeRanges ordered. */
function inRanges(
  ranges: readonly (readonly [number, number])[],
  code: number,
): boolean {
  let from = 0;
  let to = ranges.length - 1;
  while (from <= to) {
    const middle = (from + to) >> 1;
    const range = ranges[middle];
    if (range === undefined) {
      return false;
    }
    if (code < range[0]) {
      to = middle - 1;
    } else if (code > range[1]) {
      from = middle + 1;
    } else {
      return true;
    }
  }
  return false;
}

function inSet(set: CharSet, code: number): boolean {
  const found =
    inRanges(set.ranges, code) ||
    set.classes.some((name) => inClass(name, code));
  return found !== set.negated;
}

/** `.`: anything but a line terminator. */
function isLineTerminator(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

const SYNTAX_CHARACTERS = "^$\\.*+?()[]{}|/-";

/** A recursive-descent parser over the pattern's code points. */
class Parser {
  private index = 0;
  private readonly chars: readonly number[];

  constructor(pattern: string) {
    this.chars = Array.from(pattern, (char) => char.codePointAt(0) ?? 0);
  }

  parse(): Node {
    const node = this.alternation(0);
    if (this.index < this.chars.length) {
      throw refuse("unbalanced parenthesis");
    }
    return node;
  }

  private peek(): number | undefined {
    return this.chars[this.index];
  }

  private eat(char: string): boolean {
    if (this.peek() === char.codePointAt(0)) {
      this.index++;
      return true;
    }
    return false;
  }

  private alternation(depth: number): Node {
    if (depth > 32) {
      throw refuse("groups nest more than 32 deep");
    }
    const options = [this.sequence(depth)];
    while (this.eat("|")) {
      options.push(this.sequence(depth));
    }
    return options.length === 1 && options[0] !== undefined
      ? options[0]
      : { kind: "alt", options };
  }

  private sequence(depth: number): Node {
    const items: Node[] = [];
    for (;;) {
      const code = this.peek();
      if (
        code === undefined ||
        code === 0x7c /* | */ ||
        code === 0x29 /* ) */
      ) {
        break;
      }
      const atom = this.atom(depth);
      items.push(this.quantified(atom));
    }
    return { kind: "seq", items };
  }

  private quantified(atom: Node): Node {
    let min: number;
    let max: number | null;
    if (this.eat("*")) {
      [min, max] = [0, null];
    } else if (this.eat("+")) {
      [min, max] = [1, null];
    } else if (this.eat("?")) {
      [min, max] = [0, 1];
    } else if (this.peek() === 0x7b /* { */) {
      const bounds = this.braces();
      if (bounds === null) {
        return atom;
      }
      [min, max] = bounds;
    } else {
      return atom;
    }
    if (atom.kind === "bol" || atom.kind === "eol") {
      throw refuse("an anchor cannot be repeated");
    }
    // A lazy quantifier matches the same strings.
    this.eat("?");
    const next = this.peek();
    if (next === 0x2a || next === 0x2b || next === 0x3f || next === 0x7b) {
      throw refuse("a quantifier must follow something to repeat");
    }
    return { kind: "repeat", item: atom, min, max };
  }

  /** `{n}`, `{n,}` or `{n,m}`; null when the brace is a literal. */
  private braces(): [number, number | null] | null {
    const start = this.index;
    this.index++;
    const number = (): number | null => {
      let digits = "";
      while (this.peek() !== undefined && isDigit(this.peek() ?? 0)) {
        digits += String.fromCodePoint(this.peek() ?? 0);
        this.index++;
      }
      return digits === "" ? null : Number(digits);
    };
    const min = number();
    let max: number | null = min;
    if (min !== null && this.eat(",")) {
      max = number();
    }
    if (min === null || !this.eat("}")) {
      // As ECMA-262 without the u flag reads it: a literal brace. Refused
      // here instead, so that a typo is not taken for a literal.
      this.index = start;
      throw refuse("a { must start a quantifier {n}, {n,} or {n,m}");
    }
    if (min > MAX_REPEAT || (max !== null && max > MAX_REPEAT)) {
      throw refuse(`a quantifier may count to ${MAX_REPEAT} at most`);
    }
    if (max !== null && max < min) {
      throw refuse("a quantifier's {n,m} needs n <= m");
    }
    return [min, max];
  }

  private atom(depth: number): Node {
    const code = this.peek();
    if (code === undefined) {
      throw refuse("ends too soon");
    }
    this.index++;
    switch (code) {
      case 0x28 /* ( */: {
        if (this.eat("?")) {
          if (!this.eat(":")) {
            throw refuse(
              "lookaround and named groups are not supported; use (...) or (?:...)",
            );
          }
        }
        const inner = this.alternation(depth + 1);
        if (!this.eat(")")) {
          throw refuse("unbalanced parenthesis");
        }
        return inner;
      }
      case 0x5b /* [ */:
        return { kind: "char", set: this.charClass() };
      case 0x2e /* . */:
        return { kind: "any" };
      case 0x5e /* ^ */:
        return { kind: "bol" };
      case 0x24 /* $ */:
        return { kind: "eol" };
      case 0x5c /* \ */: {
        const escaped = this.escape(false);
        return { kind: "char", set: escaped };
      }
      case 0x2a:
      case 0x2b:
      case 0x3f:
        throw refuse("a quantifier must follow something to repeat");
      case 0x7b /* { */:
        throw refuse("a { must start a quantifier {n}, {n,} or {n,m}");
      case 0x7d /* } */:
      case 0x5d /* ] */:
        throw refuse(`escape a literal ${String.fromCodePoint(code)}`);
      default:
        return { kind: "char", set: single(code) };
    }
  }

  /** After a backslash: one character, or a class escape. */
  private escape(inClassBody: boolean): CharSet {
    const code = this.peek();
    if (code === undefined) {
      throw refuse("ends with a backslash");
    }
    this.index++;
    const char = String.fromCodePoint(code);
    if ("dDwWsS".includes(char)) {
      return { negated: false, ranges: [], classes: [char] };
    }
    const simple: Readonly<Record<string, number>> = {
      t: 0x09,
      n: 0x0a,
      v: 0x0b,
      f: 0x0c,
      r: 0x0d,
    };
    const mapped = simple[char];
    if (mapped !== undefined) {
      return single(mapped);
    }
    if (char === "0" && !isDigit(this.peek() ?? 0)) {
      return single(0);
    }
    if (char === "x" || char === "u") {
      const length = char === "x" ? 2 : 4;
      const hex = String.fromCodePoint(
        ...this.chars.slice(this.index, this.index + length),
      );
      if (hex.length !== length || !/^[0-9a-fA-F]+$/.test(hex)) {
        throw refuse(`\\${char} needs ${length} hex digits`);
      }
      this.index += length;
      const code = parseInt(hex, 16);
      // Text is matched by code point, so half a surrogate pair matches
      // nothing: `\uD83D\uDE00` would refuse every value.
      if (code >= 0xd800 && code <= 0xdfff) {
        throw refuse(
          "\\u names half of a surrogate pair: write the character itself",
        );
      }
      return single(code);
    }
    if (char === "b" && inClassBody) {
      return single(0x08);
    }
    if (SYNTAX_CHARACTERS.includes(char)) {
      return single(code);
    }
    if (isDigit(code)) {
      throw refuse("backreferences are not supported");
    }
    throw refuse(
      `the escape \\${char} is not supported (word boundaries, Unicode properties and control escapes are not)`,
    );
  }

  /** After `[`: the class up to its `]`. */
  private charClass(): CharSet {
    const negated = this.eat("^");
    const ranges: [number, number][] = [];
    const classes: string[] = [];
    for (;;) {
      const code = this.peek();
      if (code === undefined) {
        throw refuse("unterminated character class");
      }
      if (code === 0x5d /* ] */) {
        this.index++;
        return {
          negated,
          ranges: mergeRanges(ranges),
          classes: [...new Set(classes)],
        };
      }
      const low = this.classAtom();
      if (
        this.peek() === 0x2d /* - */ &&
        this.chars[this.index + 1] !== undefined &&
        this.chars[this.index + 1] !== 0x5d
      ) {
        this.index++;
        const high = this.classAtom();
        if (typeof low !== "number" || typeof high !== "number") {
          throw refuse("a class escape cannot bound a range");
        }
        if (high < low) {
          throw refuse("a range goes from the lower character to the higher");
        }
        ranges.push([low, high]);
      } else if (typeof low === "number") {
        ranges.push([low, low]);
      } else {
        classes.push(...low.classes);
        ranges.push(...low.ranges.map(([a, b]): [number, number] => [a, b]));
      }
    }
  }

  /** One member of a class: a code point, or a class escape's set. */
  private classAtom(): number | CharSet {
    const code = this.peek();
    if (code === undefined) {
      throw refuse("unterminated character class");
    }
    this.index++;
    if (code !== 0x5c) {
      return code;
    }
    const set = this.escape(true);
    if (set.classes.length > 0) {
      return set;
    }
    const [range] = set.ranges;
    return range === undefined ? 0 : range[0];
  }
}

function single(code: number): CharSet {
  return { negated: false, ranges: [[code, code]], classes: [] };
}

// The NFA.

/** A state: what it consumes or tests, and where it goes. -1: nowhere yet. */
type State =
  | { kind: "char"; set: CharSet; out: number }
  | { kind: "any"; out: number }
  | { kind: "split"; out: number; out2: number }
  | { kind: "bol"; out: number }
  | { kind: "eol"; out: number }
  | { kind: "match" };

/** A piece of NFA: its start, and the dangling exits to patch. */
interface Fragment {
  readonly start: number;
  /** [state, which exit] pairs: 1 for `out`, 2 for `out2`. */
  readonly exits: readonly (readonly [number, 1 | 2])[];
}

class Builder {
  readonly states: State[] = [];

  private add(state: State): number {
    if (this.states.length >= MAX_PATTERN_STATES) {
      throw refuse(
        `the pattern is too large once its repetitions are expanded (more than ${MAX_PATTERN_STATES} states)`,
      );
    }
    this.states.push(state);
    return this.states.length - 1;
  }

  private patch(exits: Fragment["exits"], to: number): void {
    for (const [index, which] of exits) {
      const state = this.states[index];
      if (state === undefined || state.kind === "match") {
        continue;
      }
      if (which === 2 && state.kind === "split") {
        state.out2 = to;
      } else {
        state.out = to;
      }
    }
  }

  /** An empty fragment: a split whose both exits dangle together. */
  private empty(): Fragment {
    const start = this.add({ kind: "split", out: -1, out2: -1 });
    return {
      start,
      exits: [
        [start, 1],
        [start, 2],
      ],
    };
  }

  build(node: Node): Fragment {
    switch (node.kind) {
      case "char": {
        const start = this.add({ kind: "char", set: node.set, out: -1 });
        return { start, exits: [[start, 1]] };
      }
      case "any":
      case "bol":
      case "eol": {
        const start = this.add({ kind: node.kind, out: -1 });
        return { start, exits: [[start, 1]] };
      }
      case "seq": {
        if (node.items.length === 0) {
          return this.empty();
        }
        let first: Fragment | null = null;
        let exits: Fragment["exits"] = [];
        for (const item of node.items) {
          const piece = this.build(item);
          if (first === null) {
            first = piece;
          } else {
            this.patch(exits, piece.start);
          }
          exits = piece.exits;
        }
        return { start: first?.start ?? -1, exits };
      }
      case "alt": {
        const pieces = node.options.map((option) => this.build(option));
        let [current, ...rest] = pieces;
        if (current === undefined) {
          return this.empty();
        }
        for (const piece of rest) {
          const split = this.add({
            kind: "split",
            out: current.start,
            out2: piece.start,
          });
          current = { start: split, exits: [...current.exits, ...piece.exits] };
        }
        return current;
      }
      case "repeat":
        return this.repeat(node.item, node.min, node.max);
    }
  }

  private repeat(item: Node, min: number, max: number | null): Fragment {
    const pieces: Fragment[] = [];
    for (let count = 0; count < min; count++) {
      pieces.push(this.build(item));
    }
    if (max === null) {
      // item*: a split that loops back through the item.
      const loop = this.add({ kind: "split", out: -1, out2: -1 });
      const body = this.build(item);
      const state = this.states[loop];
      if (state?.kind === "split") {
        state.out = body.start;
      }
      this.patch(body.exits, loop);
      pieces.push({ start: loop, exits: [[loop, 2]] });
    } else {
      // Each optional copy may be skipped, which skips the rest too.
      const optional: Fragment[] = [];
      for (let count = min; count < max; count++) {
        const split = this.add({ kind: "split", out: -1, out2: -1 });
        const body = this.build(item);
        const state = this.states[split];
        if (state?.kind === "split") {
          state.out = body.start;
        }
        optional.push({ start: split, exits: [...body.exits, [split, 2]] });
      }
      for (let index = optional.length - 1; index > 0; index--) {
        const outer = optional[index - 1];
        const inner = optional[index];
        if (outer === undefined || inner === undefined) {
          continue;
        }
        // The outer copy's body leads on to the inner copy; its skip
        // skips every copy after it.
        const body = outer.exits.slice(0, -1);
        const skip = outer.exits.slice(-1);
        this.patch(body, inner.start);
        optional[index - 1] = {
          start: outer.start,
          exits: [...skip, ...inner.exits],
        };
      }
      const [chain] = optional;
      if (chain !== undefined) {
        pieces.push(chain);
      }
    }
    if (pieces.length === 0) {
      return this.empty();
    }
    let [current, ...rest] = pieces;
    if (current === undefined) {
      return this.empty();
    }
    for (const piece of rest) {
      this.patch(current.exits, piece.start);
      current = { start: current.start, exits: piece.exits };
    }
    return current;
  }

  finish(fragment: Fragment): number {
    const match = this.add({ kind: "match" });
    this.patch(fragment.exits, match);
    return fragment.start;
  }
}

/** A compiled pattern. */
export interface SafePattern {
  readonly source: string;
  /** How many states it has: the cost of each character matched. */
  readonly size: number;
  /** Whether the pattern matches anywhere in `text`. */
  test(text: string): boolean;
}

/**
 * Compiles a pattern of the supported syntax.
 * @throws DomainError `invalid_request` saying what is not supported.
 */
export function compilePattern(source: string): SafePattern {
  if (source.length > MAX_PATTERN_LENGTH) {
    throw refuse(`longer than ${MAX_PATTERN_LENGTH} characters`);
  }
  const ast = new Parser(source).parse();
  const builder = new Builder();
  const start = builder.finish(builder.build(ast));
  const states = builder.states;
  return {
    source,
    size: states.length,
    test: (text) => run(states, start, text),
  };
}

/**
 * Follows every state at once (Thompson's simulation): the set of states
 * after each character, starting afresh at each position (an unanchored
 * search). Time: characters times states.
 */
function run(states: readonly State[], start: number, text: string): boolean {
  const count = states.length;
  let current = new Int32Array(count);
  let next = new Int32Array(count);
  let currentSize = 0;
  let nextSize = 0;
  // The generation a state was last added in, to add each once per step.
  const mark = new Int32Array(count).fill(-1);
  const stack = new Int32Array(count * 2 + 2);
  const codes = Array.from(text, (char) => char.codePointAt(0) ?? 0);
  const length = codes.length;
  let generation = 0;

  /** Adds `from` and every state an empty move reaches, at `position`. */
  const addClosure = (
    list: Int32Array,
    size: number,
    from: number,
    position: number,
  ): { size: number; matched: boolean } => {
    let top = 0;
    let matched = false;
    stack[top++] = from;
    while (top > 0) {
      const index = stack[--top] ?? -1;
      if (index < 0 || mark[index] === generation) {
        continue;
      }
      mark[index] = generation;
      const state = states[index];
      if (state === undefined) {
        continue;
      }
      switch (state.kind) {
        case "split":
          stack[top++] = state.out2;
          stack[top++] = state.out;
          break;
        case "bol":
          if (position === 0) {
            stack[top++] = state.out;
          }
          break;
        case "eol":
          if (position === length) {
            stack[top++] = state.out;
          }
          break;
        case "match":
          matched = true;
          break;
        default:
          list[size++] = index;
      }
    }
    return { size, matched };
  };

  for (let position = 0; ; position++) {
    // A new attempt starts at every position (the search is unanchored).
    const added = addClosure(current, currentSize, start, position);
    currentSize = added.size;
    if (added.matched) {
      return true;
    }
    if (position === length) {
      return false;
    }
    const code = codes[position] ?? 0;
    generation++;
    nextSize = 0;
    for (let item = 0; item < currentSize; item++) {
      const state = states[current[item] ?? 0];
      if (state === undefined) {
        continue;
      }
      const passes =
        (state.kind === "any" && !isLineTerminator(code)) ||
        (state.kind === "char" && inSet(state.set, code));
      if (passes && (state.kind === "any" || state.kind === "char")) {
        const step = addClosure(next, nextSize, state.out, position + 1);
        nextSize = step.size;
        if (step.matched) {
          return true;
        }
      }
    }
    [current, next] = [next, current];
    currentSize = nextSize;
  }
}
