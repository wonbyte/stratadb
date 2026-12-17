import { describe, expect, it } from "vitest";
import npmrcText from "../.npmrc?raw";
import packageText from "../package.json?raw";
import wranglerText from "../wrangler.jsonc?raw";

// Settings outside the code that a security invariant rests on, checked so
// that removing one fails the suite instead of passing unnoticed.

/**
 * Parses JSON with comments and trailing commas (wrangler.jsonc): strips
 * `//` and block comments outside strings, and a comma before a closing
 * bracket outside strings.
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
    } else if (c === "}" || c === "]") {
      // What is already out ends outside a string, and comments are gone,
      // so a comma that ends it, before blanks, is a trailing one.
      out = `${out.replace(/,(\s*)$/, "$1")}${c}`;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out);
}

describe("parseJsonc", () => {
  it("keeps strings that look like comments", () => {
    expect(
      parseJsonc('{ "a": "x // y", /* c */ "b": [1, 2,], // d\n }'),
    ).toEqual({ a: "x // y", b: [1, 2] });
  });

  it("leaves commas inside strings alone", () => {
    expect(parseJsonc('{"a":"x,]"}')).toEqual({ a: "x,]" });
    expect(parseJsonc('{"a":"x, }", "b": ["y,]",], }')).toEqual({
      a: "x, }",
      b: ["y,]"],
    });
  });
});

describe("wrangler.jsonc", () => {
  const config = parseJsonc(wranglerText) as {
    observability?: {
      enabled?: boolean;
      redact_query_string?: boolean;
      logs?: { enabled?: boolean; invocation_logs?: boolean };
      traces?: { enabled?: boolean };
      issues?: { enabled?: boolean };
    };
    logpush?: boolean;
    tail_consumers?: unknown;
    durable_objects?: {
      code_update_strategy?: { mode?: string; max_delay?: number };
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

  // Real-time Issues keep the context of the invocation that raised one;
  // query strings hold prefixes and cursors.
  it("turns Issues off and redacts query strings", () => {
    expect(config.observability?.issues?.enabled).toBe(false);
    expect(config.observability?.redact_query_string).toBe(true);
  });

  // Logpush and Tail Workers receive every invocation's trace event: its
  // request's URL and headers, the token among them.
  it("sends invocations to no Logpush job or Tail Worker", () => {
    expect(config.logpush).not.toBe(true);
    expect(config).not.toHaveProperty("tail_consumers");
  });

  // The longest a busy object keeps running the version it started on
  // (a Coordinator, its two-phase commit): docs/runbook.md ("Deploying")
  // gives operators this bound.
  it("defers Durable Object code updates by at most 300 seconds", () => {
    expect(config.durable_objects?.code_update_strategy).toEqual({
      mode: "deferred",
      max_delay: 300,
    });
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

/**
 * Whether permissions grant `id-token: write`: by name (quoted or not, in
 * a block or a flow mapping) or with everything else (`write-all`).
 */
function hasIdToken(text: string): boolean {
  return (
    /["']?id-token["']?\s*:\s*["']?write\b/.test(text) ||
    /^\s*permissions\s*:\s*["']?write-all\b/m.test(text)
  );
}

/**
 * The commands an id-token job may run through `npx` / `npm exec`: bins
 * of devDependencies that `npm ci` installed. Any other name is fetched
 * from the registry and run, install scripts and all.
 */
const INSTALLED_BINS: Readonly<Record<string, string>> = {
  tsc: "typescript",
  wrangler: "wrangler",
  vitest: "vitest",
  prettier: "prettier",
};

/** `npm` subcommands (and aliases) that install packages and run scripts. */
const INSTALLS =
  /\bnpm\s+(install|i|in|ins|inst|insta|instal|isnt|isnta|isntal|isntall|add|install-test|it|rebuild|rb|update|up|upgrade|udpate|link|ln)\b(?!-)/;
const CLEAN_INSTALLS =
  /\bnpm\s+(ci|clean-install|ic|install-clean|isntall-clean)\b(?!-)/;
const IGNORE_SCRIPTS = /(?:^|\s)--ignore-scripts(?=\s|$)/;
const EXECS = /(?:\bnpm\s+(?:exec|x)|\bnpx)\s+((?:-\S+\s+)*)(\S+)/;

/**
 * The `npm` commands in a job that holds `id-token: write` that can run a
 * package's install scripts: every clean install must carry
 * `--ignore-scripts` (as a token of its own, not `--ignore-scripts=false`),
 * no `npm install`, `npm rebuild` or the like at all, and `npx` /
 * `npm exec` only of a bin `npm ci` installed.
 */
function unsafeInstalls(text: string): string[] {
  const { topIdToken, jobs } = workflowJobs(text);
  const found: string[] = [];
  for (const job of jobs) {
    if (!topIdToken && !hasIdToken(job.text)) continue;
    for (const line of job.text.split("\n")) {
      const exec = EXECS.exec(line);
      if (
        INSTALLS.test(line) ||
        (CLEAN_INSTALLS.test(line) && !IGNORE_SCRIPTS.test(line)) ||
        (exec !== null &&
          (exec[1] !== "" || !Object.hasOwn(INSTALLED_BINS, exec[2] ?? "")))
      ) {
        found.push(`${job.name}: ${line.trim()}`);
      }
    }
  }
  return found;
}

describe("npm", () => {
  // npm does not enforce package.json's allowScripts (npm 10 ignores it,
  // npm 11 only warns), so every install ran every dependency's install
  // script (found by the security audit).
  it("runs no dependency's install script on any install", () => {
    const settings = npmrcText
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    expect(settings).toContain("ignore-scripts=true");
    expect(
      settings.filter((line) => line.startsWith("ignore-scripts")),
    ).toEqual(["ignore-scripts=true"]);
    expect(JSON.parse(packageText)).not.toHaveProperty("allowScripts");
  });
});

describe("workflows", () => {
  const files = import.meta.glob<string>("../.github/workflows/*.{yml,yaml}", {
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

  // The npm cache is written by ci.yml's jobs, which run install scripts;
  // restored in a job that holds id-token, a poisoned entry would reach
  // the publish (found by the security audit).
  it("restores no cache in a job that holds id-token", () => {
    for (const [path, text] of Object.entries(files)) {
      const { topIdToken, jobs } = workflowJobs(text);
      for (const job of jobs) {
        if (!topIdToken && !hasIdToken(job.text)) continue;
        expect(
          /^\s*cache(?:-dependency-path)?\s*:|actions\/cache[@/]/m.test(
            job.text,
          ),
          `${path} ${job.name}`,
        ).toBe(false);
      }
    }
  });

  it("lets npx run only bins of devDependencies", () => {
    const { devDependencies } = JSON.parse(packageText) as {
      devDependencies: Record<string, string>;
    };
    for (const pkg of Object.values(INSTALLED_BINS)) {
      expect(devDependencies, pkg).toHaveProperty([pkg]);
    }
  });

  it("catches an install that runs scripts", () => {
    const job = (permissions: string, run: string) =>
      `on: push\n${permissions}jobs:\n  publish:\n    permissions:\n      id-token: write\n    steps:\n      - run: ${run}\n  other:\n    steps:\n      - run: npm ci\n`;
    expect(unsafeInstalls(job("", "npm ci"))).toEqual([
      "publish: - run: npm ci",
    ]);
    expect(unsafeInstalls(job("", "npm install"))).toHaveLength(1);
    expect(unsafeInstalls(job("", "npm ci --ignore-scripts"))).toEqual([]);
    for (const run of [
      "npm ci --ignore-scripts=false",
      "npm ci --ignore-scripts-x",
      "npm clean-install",
      "npm ic",
      "npm install-clean",
      "npm rebuild",
      "npm i",
      "npm exec some-tool",
      "npx some-tool",
      "npx --yes tsc",
      "npm x some-tool",
    ]) {
      expect(unsafeInstalls(job("", run)), run).toHaveLength(1);
    }
    expect(
      unsafeInstalls(job("", "npm clean-install --ignore-scripts")),
    ).toEqual([]);
    expect(unsafeInstalls(job("", "npx tsc -p client"))).toEqual([]);
    expect(unsafeInstalls(job("", "npm run check"))).toEqual([]);
    // id-token granted quoted, in a flow mapping, or with write-all.
    const granted = (permissions: string) =>
      `on: push\njobs:\n  publish:\n${permissions}    steps:\n      - run: npm ci\n`;
    for (const permissions of [
      '    permissions:\n      "id-token": write\n',
      "    permissions:\n      'id-token': 'write'\n",
      "    permissions: { id-token: write }\n",
      "    permissions: write-all\n",
    ]) {
      expect(unsafeInstalls(granted(permissions)), permissions).toHaveLength(1);
    }
    expect(
      unsafeInstalls(granted("    permissions:\n      contents: read\n")),
    ).toEqual([]);
    expect(
      unsafeInstalls(
        "on: push\npermissions: write-all\njobs:\n  a:\n    steps:\n      - run: npm ci\n",
      ),
    ).toHaveLength(1);
    // Granted to the whole workflow, it reaches every job.
    expect(
      unsafeInstalls(
        job("permissions:\n  id-token: write\n", "npm ci --ignore-scripts"),
      ),
    ).toEqual(["other: - run: npm ci"]);
  });
});
