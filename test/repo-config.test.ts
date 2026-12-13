import { describe, expect, it } from "vitest";
import wranglerText from "../wrangler.jsonc?raw";

// Settings outside the code that a security invariant rests on, checked so
// that removing one fails the suite instead of passing unnoticed.

/**
 * Parses JSON with comments and trailing commas (wrangler.jsonc): strips
 * `//` and block comments outside strings, then commas before a closing
 * bracket.
 */
function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        j += text[j] === "\\" ? 2 : 1;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

describe("parseJsonc", () => {
  it("keeps strings that look like comments", () => {
    expect(
      parseJsonc('{ "a": "x // y", /* c */ "b": [1, 2,], // d\n }'),
    ).toEqual({ a: "x // y", b: [1, 2] });
  });
});

describe("wrangler.jsonc", () => {
  const config = parseJsonc(wranglerText) as {
    observability?: {
      enabled?: boolean;
      logs?: { enabled?: boolean; invocation_logs?: boolean };
      traces?: { enabled?: boolean };
    };
  };

  // Invocation logs are on by default and record each request's URL (its
  // path: keys, account ids, prefixes, cursors) and headers; traces record
  // URLs too. No log line may carry those (THREAT-MODEL.md, G1).
  it("turns invocation logs and traces off and keeps console logs", () => {
    expect(config.observability?.enabled).toBe(true);
    expect(config.observability?.logs?.enabled).toBe(true);
    expect(config.observability?.logs?.invocation_logs).toBe(false);
    expect(config.observability?.traces?.enabled).toBe(false);
  });
});

/**
 * The jobs of a workflow file, each with its text, and whether the
 * workflow's own top-level `permissions` grant `id-token: write` (which
 * then reaches every job). A line-based reading of the shape GitHub
 * workflows have: `jobs:` at column 0, each job a key two spaces in.
 */
function workflowJobs(text: string): {
  topIdToken: boolean;
  jobs: { name: string; text: string }[];
} {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  const head = start < 0 ? lines : lines.slice(0, start);
  const jobs: { name: string; text: string }[] = [];
  if (start >= 0) {
    for (const line of lines.slice(start + 1)) {
      if (/^\S/.test(line)) break;
      const name = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)?.[1];
      if (name !== undefined) {
        jobs.push({ name, text: "" });
      } else if (jobs.length > 0) {
        const job = jobs[jobs.length - 1]!;
        job.text += `${line}\n`;
      }
    }
  }
  return { topIdToken: hasIdToken(head.join("\n")), jobs };
}

function hasIdToken(text: string): boolean {
  return /^\s*id-token:\s*write\b/m.test(text);
}

/**
 * The `npm` installs in a job that holds `id-token: write` and run
 * install scripts: every `npm ci` must be `npm ci --ignore-scripts`, and
 * no `npm install` / `npm i` at all.
 */
function unsafeInstalls(text: string): string[] {
  const { topIdToken, jobs } = workflowJobs(text);
  const found: string[] = [];
  for (const job of jobs) {
    if (!topIdToken && !hasIdToken(job.text)) continue;
    for (const line of job.text.split("\n")) {
      if (/\bnpm\s+(install|i|add)\b/.test(line)) {
        found.push(`${job.name}: ${line.trim()}`);
      } else if (
        /\bnpm\s+ci\b/.test(line) &&
        !/\bnpm\s+ci\b.*\s--ignore-scripts\b/.test(line)
      ) {
        found.push(`${job.name}: ${line.trim()}`);
      }
    }
  }
  return found;
}

describe("workflows", () => {
  const files = import.meta.glob<string>("../.github/workflows/*.yml", {
    query: "?raw",
    import: "default",
    eager: true,
  });

  it("finds the workflows", () => {
    expect(Object.keys(files).sort()).toEqual([
      "../.github/workflows/ci.yml",
      "../.github/workflows/client.yml",
    ]);
  });

  // A job that holds id-token can publish the client (trusted publishing);
  // a dependency's install script would run with it.
  it("runs no install scripts in a job that holds id-token", () => {
    for (const [path, text] of Object.entries(files)) {
      expect(unsafeInstalls(text), path).toEqual([]);
    }
    // client.yml's publish job holds it: the check above looked at it.
    const client = files["../.github/workflows/client.yml"] ?? "";
    const publish = workflowJobs(client).jobs.find((j) => j.name === "publish");
    expect(publish !== undefined && hasIdToken(publish.text)).toBe(true);
  });

  it("catches an install that runs scripts", () => {
    const job = (permissions: string, run: string) =>
      `on: push\n${permissions}jobs:\n  publish:\n    permissions:\n      id-token: write\n    steps:\n      - run: ${run}\n  other:\n    steps:\n      - run: npm ci\n`;
    expect(unsafeInstalls(job("", "npm ci"))).toEqual([
      "publish: - run: npm ci",
    ]);
    expect(unsafeInstalls(job("", "npm install"))).toHaveLength(1);
    expect(unsafeInstalls(job("", "npm ci --ignore-scripts"))).toEqual([]);
    // Granted to the whole workflow, it reaches every job.
    expect(
      unsafeInstalls(
        job("permissions:\n  id-token: write\n", "npm ci --ignore-scripts"),
      ),
    ).toEqual(["other: - run: npm ci"]);
  });
});
