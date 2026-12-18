/**
 * A bounded, field-level diff of two JSON values, for a change set's
 * review (coordinator/changesets.ts): which parts of a value an agent's
 * write adds, removes or changes, by JSON Pointer, never with the values
 * themselves (a reviewer reads those in the previews, or whole in
 * GET /admin/changesets/<id>).
 *
 * Bounded: at most MAX_FIELD_CHANGES changes are listed and at most
 * MAX_DIFF_STEPS nodes visited (iteratively, so depth costs no stack);
 * past either, `truncated` says the list is not complete. Objects are
 * compared by property, arrays by index.
 */

import { pointerToken } from "./json-schema";

/** Most changes one diff lists. */
export const MAX_FIELD_CHANGES = 32;
/** Most nodes one diff visits. */
export const MAX_DIFF_STEPS = 10_000;

/** One changed part of a value. */
export interface FieldChange {
  /** JSON Pointer (RFC 6901) into the value. */
  readonly path: string;
  readonly op: "added" | "removed" | "changed";
}

/** A diff: the changes found, and whether there may be more. */
export interface FieldDiff {
  readonly changes: readonly FieldChange[];
  readonly truncated: boolean;
}

type Kind = "object" | "array" | "scalar";

function kindOf(value: unknown): Kind {
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value === "object" && value !== null ? "object" : "scalar";
}

/** Parses JSON text; undefined when it is not JSON. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The field-level diff of two JSON texts; null unless both parse as JSON
 * objects or both as arrays (a scalar, or text that is not JSON, has no
 * fields: the previews show it).
 */
export function jsonFieldDiff(before: string, after: string): FieldDiff | null {
  const a = parsed(before);
  const b = parsed(after);
  const kind = kindOf(a);
  if (a === undefined || b === undefined || kind === "scalar") {
    return null;
  }
  if (kind !== kindOf(b)) {
    return null;
  }
  const changes: FieldChange[] = [];
  let steps = 0;
  let truncated = false;
  const stack: { path: string; a: unknown; b: unknown }[] = [
    { path: "", a, b },
  ];
  const note = (path: string, op: FieldChange["op"]): void => {
    if (changes.length >= MAX_FIELD_CHANGES) {
      truncated = true;
      return;
    }
    changes.push({ path, op });
  };
  while (stack.length > 0 && !truncated) {
    steps++;
    if (steps > MAX_DIFF_STEPS) {
      truncated = true;
      break;
    }
    const entry = stack.pop();
    if (entry === undefined) {
      break;
    }
    const left = kindOf(entry.a);
    const right = kindOf(entry.b);
    if (left !== right) {
      note(entry.path, "changed");
      continue;
    }
    if (left === "scalar") {
      if (entry.a !== entry.b) {
        note(entry.path, "changed");
      }
      continue;
    }
    // Children are pushed in reverse so they are visited in order.
    const children: { path: string; a: unknown; b: unknown }[] = [];
    if (left === "array") {
      const x = entry.a as unknown[];
      const y = entry.b as unknown[];
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const path = `${entry.path}/${i}`;
        if (i >= x.length) {
          note(path, "added");
        } else if (i >= y.length) {
          note(path, "removed");
        } else {
          children.push({ path, a: x[i], b: y[i] });
        }
      }
    } else {
      const x = entry.a as Record<string, unknown>;
      const y = entry.b as Record<string, unknown>;
      for (const name of Object.keys(x)) {
        const path = `${entry.path}/${pointerToken(name)}`;
        if (!Object.hasOwn(y, name)) {
          note(path, "removed");
        } else {
          children.push({ path, a: x[name], b: y[name] });
        }
      }
      for (const name of Object.keys(y)) {
        if (!Object.hasOwn(x, name)) {
          note(`${entry.path}/${pointerToken(name)}`, "added");
        }
      }
    }
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }
  return { changes, truncated };
}
