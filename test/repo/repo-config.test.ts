import { describe, expect, inject, it } from "vitest";
import npmrcText from "../../.npmrc?raw";
import packageText from "../../package.json?raw";
import runbookText from "../../docs/runbook.md?raw";
import slotMovesProof from "../../specs/proofs/slot-moves.spock?raw";
import slotMovesSpec from "../../specs/slot-moves.spock?raw";

declare module "vitest" {
  interface ProvidedContext {
    /** cloudflare.config.ts as cf parses it (vitest.config.ts). */
    cloudflareConfig: { worker: Record<string, unknown> };
  }
}

// Settings outside the code that a security invariant rests on, checked so
// that removing one fails the suite instead of passing unnoticed.

describe("cloudflare.config.ts", () => {
  const worker = inject("cloudflareConfig").worker as {
    observability?: {
      enabled?: boolean;
      redactQueryString?: boolean;
      logs?: { enabled?: boolean; invocationLogs?: boolean };
      traces?: { enabled?: boolean };
      issues?: { enabled?: boolean };
    };
    logpush?: boolean;
    tailConsumers?: unknown;
    experimental?: { streamingTailConsumers?: unknown };
    durableObjects?: unknown;
    name?: string;
    env?: Record<
      string,
      { type?: string; worker?: unknown; exportName?: string; value?: unknown }
    >;
  };

  // Invocation logs are on by default and record each request's URL (its
  // path: keys, account ids, prefixes, cursors) and headers; traces record
  // URLs too. No log line may carry those (THREAT-MODEL.md, G1).
  it("turns invocation logs and traces off and keeps console logs", () => {
    expect(worker.observability?.enabled).toBe(true);
    expect(worker.observability?.logs?.enabled).toBe(true);
    expect(worker.observability?.logs?.invocationLogs).toBe(false);
    expect(worker.observability?.traces?.enabled).toBe(false);
  });

  // Real-time Issues keep the context of the invocation that raised one;
  // query strings hold prefixes and cursors.
  it("turns Issues off and redacts query strings", () => {
    expect(worker.observability?.issues?.enabled).toBe(false);
    expect(worker.observability?.redactQueryString).toBe(true);
  });

  // Logpush and Tail Workers (streaming ones too) receive every
  // invocation's trace event: its request's URL and headers, the token
  // among them.
  it("sends invocations to no Logpush job or Tail Worker", () => {
    expect(worker.logpush).not.toBe(true);
    expect(worker).not.toHaveProperty("tailConsumers");
    expect(worker.experimental ?? {}).not.toHaveProperty(
      "streamingTailConsumers",
    );
  });

  // A Durable Object binding names the Worker that exports its class. One
  // left naming the first deployment after a second one is renamed would
  // bind the first one's objects and read and write its data.
  it("binds the Durable Objects of this Worker, under its own name", () => {
    const objects = Object.entries(worker.env ?? {}).filter(
      ([, binding]) => binding.type === "durable-object",
    );
    expect(
      objects
        .map(([name]) => name)
        .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)),
    ).toEqual(["BUDGET", "COORDINATOR", "DIRECTORY", "SHARD"]);
    for (const [name, binding] of objects) {
      expect(binding.worker, name).toBe(worker.name);
    }
    expect(worker.env?.DEPLOYMENT?.value).toBe(worker.name);
  });

  // The code update strategy is a deploy option (cloudflare.config.ts
  // cannot hold it): Cloudflare's default, deferred for at most 300
  // seconds, which docs/runbook.md ("Deploying") gives operators as the
  // bound. Nothing here may pretend to set another.
  it("leaves the Durable Object code update strategy to the deploy", () => {
    expect(worker).not.toHaveProperty("durableObjects");
    expect(runbookText).toContain(
      "--durable-objects-code-update-mode deferred --durable-objects-code-update-max-delay 300",
    );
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
      } else {
        const job = jobs.at(-1);
        if (job !== undefined) {
          job.text += `${line}\n`;
        }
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
  cf: "cf",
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
  const files = import.meta.glob<string>(
    "../../.github/workflows/*.{yml,yaml}",
    {
      query: "?raw",
      import: "default",
      eager: true,
    },
  );

  it("finds the workflows", () => {
    expect(Object.keys(files).sort()).toEqual([
      "../../.github/workflows/ci.yml",
      "../../.github/workflows/client.yml",
      "../../.github/workflows/proofs.yml",
      "../../.github/workflows/rollback.yml",
      "../../.github/workflows/sim.yml",
    ]);
  });

  // An action's tag can be moved to other code later; a commit SHA cannot.
  it("pins every action to a full commit SHA", () => {
    for (const [path, text] of Object.entries(files)) {
      for (const line of text.split("\n")) {
        const used = /^\s*-?\s*uses:\s*(\S+)/.exec(line)?.[1];
        if (used !== undefined && !used.startsWith("./")) {
          expect(used, path).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
        }
      }
    }
  });

  // The nightly simulation only reads the code and runs the tests: a
  // read-only token, no secret, no deployment, bounded in time, and no
  // install scripts (the npm ci above checks its jobs too).
  it("keeps the nightly simulation read-only and secret-free", () => {
    const sim = files["../../.github/workflows/sim.yml"] ?? "";
    expect(sim).toMatch(/^on:\n  schedule:\n/m);
    expect(sim).toMatch(/^permissions:\n  contents: read\n\n/m);
    expect(sim).not.toMatch(/secrets\.|id-token|write-all|cf deploy|wrangler/);
    expect(sim).toMatch(/^\s+timeout-minutes: \d+$/m);
    expect(sim).toMatch(/npm run sim --/);
    // One run at a time, and a run by hand reaches the shell only through
    // variables: an input is never text of a script.
    expect(sim).toMatch(/^concurrency:\n  group: \S+\n/m);
    for (const line of sim.split("\n")) {
      if (/\$\{\{\s*inputs\./.test(line)) {
        expect(line).toMatch(/^\s+[A-Z_]+: \$\{\{ inputs\.[\w ||']+ \}\}$/);
      }
    }
  });

  // A job that holds id-token can publish the client (trusted publishing);
  // a dependency's install script would run with it.
  it("runs no install scripts in a job that holds id-token", () => {
    for (const [path, text] of Object.entries(files)) {
      expect(unsafeInstalls(text), path).toEqual([]);
    }
    // client.yml's publish job holds it: the check above looked at it.
    const client = files["../../.github/workflows/client.yml"] ?? "";
    const publish = workflowJobs(client).jobs.find((j) => j.name === "publish");
    expect(publish !== undefined && hasIdToken(publish.text)).toBe(true);
  });

  // The npm cache is written by ci.yml's jobs, which run pull requests' code;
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

  /**
   * What CI's hardening rests on, for every job of every workflow: each
   * action pinned to a full commit SHA, each job bounded in time and on a
   * GitHub-hosted runner, each checkout keeping no credentials (THREAT-MODEL.md,
   * I14). A job that calls a reusable workflow (`uses:` at the job's level)
   * has no steps of its own.
   */
  function hardeningGaps(text: string): string[] {
    const gaps: string[] = [];
    for (const job of workflowJobs(text).jobs) {
      if (/^ {4}uses:/m.test(job.text)) {
        continue;
      }
      if (!/^ {4}timeout-minutes:\s*\d+\s*$/m.test(job.text)) {
        gaps.push(`${job.name}: no timeout-minutes`);
      }
      if (!/^ {4}runs-on:\s*ubuntu-latest\s*$/m.test(job.text)) {
        gaps.push(`${job.name}: not on a GitHub-hosted runner`);
      }
      for (const line of job.text.split("\n")) {
        const action = /^\s*-?\s*uses:\s*(\S+)/.exec(line)?.[1];
        if (action !== undefined && !/@[0-9a-f]{40}$/.test(action)) {
          gaps.push(`${job.name}: ${action} is not pinned to a commit`);
        }
      }
      const checkouts = job.text
        .split(/^\s*- uses: actions\/checkout@/m)
        .slice(1);
      for (const checkout of checkouts) {
        const step = checkout.split(/^\s*- /m)[0] ?? "";
        if (!/persist-credentials:\s*false/.test(step)) {
          gaps.push(`${job.name}: a checkout keeps its credentials`);
        }
      }
    }
    return gaps;
  }

  it("pins every action, bounds every job and keeps no credentials", () => {
    for (const [path, text] of Object.entries(files)) {
      expect(hardeningGaps(text), path).toEqual([]);
    }
  });

  it("catches an unpinned action, an unbounded job and a kept credential", () => {
    const workflow = (
      steps: string,
      head = "    runs-on: ubuntu-latest\n    timeout-minutes: 5\n",
    ) => `on: push\njobs:\n  a:\n${head}    steps:\n${steps}`;
    const pinned =
      "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          persist-credentials: false\n";
    expect(hardeningGaps(workflow(pinned))).toEqual([]);
    expect(
      hardeningGaps(
        workflow(
          "      - uses: actions/checkout@v7\n        with:\n          persist-credentials: false\n",
        ),
      ),
    ).toEqual(["a: actions/checkout@v7 is not pinned to a commit"]);
    expect(
      hardeningGaps(
        workflow(
          "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n      - run: npm ci\n",
        ),
      ),
    ).toEqual(["a: a checkout keeps its credentials"]);
    expect(
      hardeningGaps(workflow(pinned, "    runs-on: self-hosted\n")),
    ).toEqual(["a: no timeout-minutes", "a: not on a GitHub-hosted runner"]);
  });

  it("gives CI and the rollback runs only a read token and no secret", () => {
    for (const name of ["ci.yml", "proofs.yml", "rollback.yml"]) {
      const text = files[`../../.github/workflows/${name}`] ?? "";
      expect(text, name).toMatch(/^permissions:\n {2}contents: read\n\n/m);
      expect(text, name).not.toMatch(/secrets\./);
      expect(text, name).not.toMatch(/^\s+permissions:/m);
    }
  });

  // Expand-then-contract is checked, not only argued (CONTRIBUTING.md,
  // "Rollback check").
  it("runs the rollback check on pull requests, on main and by hand", () => {
    const ci = files["../../.github/workflows/ci.yml"] ?? "";
    const rollback = workflowJobs(ci).jobs.find(
      (job) => job.name === "rollback",
    );
    expect(rollback?.text).toMatch(/npm run rollback\b/);
    expect(rollback?.text).toMatch(/fetch-depth: 0/);
    expect(rollback?.text).toMatch(/github\.event\.pull_request\.base\.sha/);
    expect(JSON.parse(packageText).scripts.rollback).toBe(
      "node scripts/rollback-check.mjs",
    );
    // And against several releases back, on a schedule.
    const nightly = files["../../.github/workflows/rollback.yml"] ?? "";
    expect(nightly).toMatch(/^ {2}schedule:/m);
    expect(nightly).toMatch(/npm run rollback -- --bases [0-9]+/);
    expect(nightly).toMatch(/fetch-depth: 0/);
  });

  // `npm run check` leaves out the proofs under specs/proofs/, so one that
  // no job names would never run.
  it("proves every file of specs/proofs/ when a spec changes", () => {
    const text = files["../../.github/workflows/proofs.yml"] ?? "";
    const named = /^ +proof: \[(.+)\]$/m.exec(text)?.[1]?.split(", ");
    const proofs = Object.keys(
      import.meta.glob<string>("../../specs/proofs/*.spock", {
        query: "?raw",
        import: "default",
        eager: true,
      }),
    ).map((path) => path.replace(/^.*\/|\.spock$/g, ""));
    expect(proofs.length).toBeGreaterThan(0);
    expect(new Set(named)).toEqual(new Set(proofs));
    expect(text.match(/^ {6}- "specs\/\*\*\.spock"$/gm)).toHaveLength(2);
    expect(text).toMatch(/scripts\/spock\.sh proofs "\$PROOF"/);
  });

  // The slot-move proof is one model per part of the spec's `next`: a step
  // added to the spec and not to the proof would go unproved unseen.
  it("proves every part of a slot move's steps", () => {
    const calls = (action: string): string[] => {
      const body = new RegExp(
        `^    action ${action}\\(self\\) -> State \\{\\n([^]*?)^    \\}$`,
        "m",
      ).exec(slotMovesSpec)?.[1];
      return [...(body ?? "").matchAll(/self\.(\w+)\(/g)].map(
        (m) => m[1] ?? "",
      );
    };
    expect(calls("next")).toEqual(["step", "around"]);
    expect(calls("step")).toEqual(["directory", "deliver_any"]);
    const deliveries = calls("deliver_any");
    expect(deliveries).toHaveLength(10);
    const proved = [
      ...slotMovesProof.matchAll(/^    next = slot_moves::State::(\w+);$/gm),
    ].map((m) => m[1]);
    expect(new Set(proved)).toEqual(
      new Set(["directory", "around", ...deliveries]),
    );
    expect(proved).toHaveLength(deliveries.length + 2);
    // Each other model only changes the part it proves.
    expect(slotMovesProof.match(/^model /gm)).toHaveLength(proved.length);
    expect(
      slotMovesProof.match(
        /^model \w+ \{\n    \.\.directory;\n    next = .+;\n\}$/gm,
      ),
    ).toHaveLength(proved.length - 1);
  });

  // The client against the oldest server it supports (client/README.md,
  // "Server compatibility"): on every pull request, bounded, and against
  // more servers nightly.
  it("runs the client's compatibility check on pull requests and nightly", () => {
    const ci = files["../../.github/workflows/ci.yml"] ?? "";
    const compat = workflowJobs(ci).jobs.find((job) => job.name === "compat");
    expect(compat?.text).toMatch(/npm run compat\b/);
    expect(compat?.text).toMatch(/fetch-depth: 0/);
    expect(compat?.text).toMatch(/timeout-minutes: (10|[1-9])$/m);
    expect(JSON.parse(packageText).scripts.compat).toBe(
      "node scripts/compat-check.mjs",
    );
    const nightly = files["../../.github/workflows/rollback.yml"] ?? "";
    expect(nightly).toMatch(/npm run compat -- --servers all/);
  });
});
