/**
 * What this client must do against every server it supports. Runs in
 * the suite against this release's Worker, and in the compatibility
 * check (scripts/compat-check.mjs) against older servers' Workers, so it
 * uses nothing of the server's code: only its fetch, its test tokens and
 * the client. client/README.md, "Server compatibility".
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  BASELINE_FEATURES,
  Strata,
  // semguard: -typescript/no-deep-package-imports -- imported by its package name; vitest.config.ts maps that name to the source on purpose
  StrataError,
} from "@wonbyte/stratadb-client";

const SEMVER = /^\d+\.\d+\.\d+$/;

function worker(request: Request): Promise<Response> {
  return exports.default.fetch(request);
}

/** A key of its own for each test: storage is shared by the file. */
function unique(prefix: string): string {
  return `{compat-${prefix}-${crypto.randomUUID().slice(0, 8)}}:k`;
}

function client(fetch: (request: Request) => Promise<Response> = worker) {
  return new Strata({
    url: "https://stratadb.test",
    token: env.API_TOKEN,
    fetch,
    retryBaseMs: 1,
  });
}

/**
 * The real Worker, with its /whoami answer listing `features` instead
 * (as a server without them would), and every path counted.
 */
function withFeatures(features: readonly string[]): {
  fetch: (request: Request) => Promise<Response>;
  paths: string[];
} {
  const paths: string[] = [];
  return {
    paths,
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      paths.push(path);
      const response = await worker(request);
      if (path !== "/whoami" || !response.ok) {
        return response;
      }
      const body = await response.json<Record<string, unknown>>();
      return Response.json({ ...body, serverVersion: "9.9.9", features });
    },
  };
}

describe("the client against a supported server", () => {
  it("writes, reads and deletes a key, and commits", async () => {
    const db = client();
    const key = unique("kv");
    const put = await db.kv.put(key, "one", { ifAbsent: true });
    expect(put.created).toBe(true);
    expect(await db.kv.get(key)).toMatchObject({
      value: "one",
      version: put.version,
    });
    const commit = await db.transactions.commit({
      reads: [{ key, version: put.version }],
      writes: [{ key, value: "two" }],
    });
    expect(commit.versions[key]).toBeGreaterThan(put.version);
    await db.kv.delete(key);
    expect(await db.kv.get(key)).toBeNull();
  });

  it("moves money once per transfer id", async () => {
    const db = client();
    const from = `compat-sys-${crypto.randomUUID().slice(0, 8)}`;
    const to = `compat-user-${crypto.randomUUID().slice(0, 8)}`;
    await db.ledger.openAccount(from, "system");
    await db.ledger.openAccount(to, "user");
    const id = crypto.randomUUID();
    await db.ledger.transfer({ id, from, to, amount: 5 });
    await db.ledger.transfer({ id, from, to, amount: 5 });
    expect((await db.ledger.account(to))?.balance).toBe(5);
  });

  it("learns the server with one whoami, and keeps it", async () => {
    let whoamis = 0;
    const db = client((request) => {
      if (new URL(request.url).pathname === "/whoami") {
        whoamis += 1;
      }
      return worker(request);
    });
    const server = await db.server();
    expect(await db.server()).toBe(server);
    expect(whoamis).toBe(1);
    if (server.reported) {
      expect(server.version).toMatch(SEMVER);
      expect(server.features.length).toBeGreaterThan(0);
    } else {
      // A server before 0.2.0: no version, the baseline assumed.
      expect(server.version).toBeNull();
      expect(server.features).toEqual(BASELINE_FEATURES);
    }
    // A supported server serves at least the baseline.
    for (const feature of BASELINE_FEATURES) {
      expect(server.features, feature).toContain(feature);
    }
    await db.server({ refresh: true });
    expect(whoamis).toBe(2);
  });

  it("refuses a feature the server is known to lack, without sending it", async () => {
    const lacking = withFeatures(
      BASELINE_FEATURES.filter((feature) => feature !== "search"),
    );
    const db = client(lacking.fetch);
    await db.whoami();
    const error = await db.search("anything").then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(StrataError);
    expect(error).toMatchObject({
      code: "unsupported",
      status: 0,
      retryable: false,
      outcomeUnknown: false,
    });
    expect(lacking.paths).toEqual(["/whoami"]);
    // A dry run is never sent to a server without them.
    const noDryRun = withFeatures(
      BASELINE_FEATURES.filter((feature) => feature !== "dry-run"),
    );
    const careful = client(noDryRun.fetch);
    await careful.server();
    await expect(
      careful.kv.put(unique("dry"), "v", { dryRun: true }),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(noDryRun.paths).toEqual(["/whoami"]);
  });

  it("tells a missing route from a missing id after a 404, with one whoami", async () => {
    // A route the server lacks: 404, then whoami says why.
    const lacking = withFeatures(
      BASELINE_FEATURES.filter((feature) => feature !== "changesets"),
    );
    const db = client(async (request) =>
      new URL(request.url).pathname.startsWith("/changesets")
        ? Response.json(
            { error: "not_found", reason: "no such route" },
            { status: 404 },
          )
        : lacking.fetch(request),
    );
    await expect(db.changesets.status("cs_missing")).rejects.toMatchObject({
      code: "unsupported",
    });
    // A server that has it: a missing change set is still null, and the
    // server, now known, is not asked again.
    let whoamis = 0;
    const full = client((request) => {
      if (new URL(request.url).pathname === "/whoami") {
        whoamis += 1;
      }
      return worker(request);
    });
    for (let i = 0; i < 2; i++) {
      expect(await full.changesets.status(`cs_${crypto.randomUUID()}`)).toBe(
        null,
      );
    }
    expect(whoamis).toBe(1);
  });

  it("never sends a dry run of a route with its own feature to a server without dry runs", async () => {
    // undo and change sets have features of their own: dry-run is
    // checked as well, or the undo would be applied.
    const noDryRun = withFeatures(
      BASELINE_FEATURES.filter((feature) => feature !== "dry-run"),
    );
    const db = client(noDryRun.fetch);
    await db.server();
    const key = unique("undo");
    await expect(
      db.kv.undo({ cursors: ["c"], keys: [key] }, { dryRun: true }),
    ).rejects.toMatchObject({ code: "unsupported" });
    await expect(
      db.changesets.propose([{ key, value: "v" }], { dryRun: true }),
    ).rejects.toMatchObject({ code: "unsupported" });
    expect(noDryRun.paths).toEqual(["/whoami"]);
  });

  it("never sends a branch call, or a key-value call on a branch, to a server without branches", async () => {
    const lacking = withFeatures(BASELINE_FEATURES);
    const db = client(lacking.fetch);
    await db.server();
    const key = unique("branch");
    const prefix = key.slice(0, key.indexOf(":") + 1);
    const branch = "br_000000000000000000000000";
    for (const call of [
      () => db.branches.create(prefix),
      () => db.kv.get(key, { branch }),
      () => db.kv.put(key, "v", { branch }),
      () => db.kv.delete(key, { branch }),
      () => db.kv.list(prefix, { branch }),
    ]) {
      // semguard: -typescript/no-await-in-loop -- each refusal is checked in turn
      await expect(call()).rejects.toMatchObject({ code: "unsupported" });
    }
    expect(lacking.paths).toEqual(["/whoami"]);
    // Off a branch, the same calls are sent.
    await db.kv.put(key, "v");
    expect(await db.kv.get(key)).toMatchObject({ value: "v" });
  });

  it("never sends a saga call to a server without sagas", async () => {
    const lacking = withFeatures(BASELINE_FEATURES);
    const db = client(lacking.fetch);
    await db.server();
    const key = unique("saga");
    for (const call of [
      () => db.sagas.start([{ kv: { writes: [{ key, value: "v" }] } }]),
      () => db.sagas.status(`sg_0_${"0".repeat(24)}`),
      () => db.sagas.list(),
      () => db.sagas.cancel(`sg_0_${"0".repeat(24)}`),
    ]) {
      // semguard: -typescript/no-await-in-loop -- each refusal is checked in turn
      await expect(call()).rejects.toMatchObject({ code: "unsupported" });
    }
    expect(lacking.paths).toEqual(["/whoami"]);
  });

  it("finds out about branches from a 404, then refuses or serves them", async () => {
    // Against a server before branches, the route's 404 is told from a
    // missing branch by one whoami; against this one, branches work.
    const db = client();
    const key = unique("branch-live");
    const prefix = key.slice(0, key.indexOf(":") + 1);
    const created = await db.branches.create(prefix).then(
      (branch) => branch,
      (caught: unknown) => caught,
    );
    const info = await db.server();
    if (info.features.includes("branches")) {
      expect(created).toMatchObject({ prefix });
    } else {
      expect(created).toMatchObject({ code: "unsupported" });
    }
  });

  it("probes the server once after a 404, never retried, and remembers a failure", async () => {
    let whoamis = 0;
    const db = client(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/whoami") {
        whoamis += 1;
        return Response.json(
          { error: "unavailable", reason: "down" },
          { status: 503, headers: { "retry-after": "1" } },
        );
      }
      if (path.startsWith("/changesets")) {
        return Response.json(
          { error: "not_found", reason: "no such route" },
          { status: 404 },
        );
      }
      return worker(request);
    });
    for (let i = 0; i < 3; i++) {
      expect(await db.changesets.status(`cs_0_${"0".repeat(24)}`)).toBeNull();
    }
    // One whoami: not retried after its 503, and not sent again while
    // its failure is remembered.
    expect(whoamis).toBe(1);
  });

  it("keeps only a well-formed version and feature names", async () => {
    const db = client(async (request) => {
      const response = await worker(request);
      if (new URL(request.url).pathname !== "/whoami") {
        return response;
      }
      const body = await response.json<Record<string, unknown>>();
      return Response.json({
        ...body,
        serverVersion: "1.2",
        features: [7, "x".repeat(100), "Search", "search", null],
      });
    });
    expect(await db.server()).toEqual({
      version: null,
      features: ["search"],
      reported: true,
    });
  });

  it("does not abort one caller's server() when another gives up", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const db = client(async (request) => {
      if (new URL(request.url).pathname === "/whoami") {
        await gate;
      }
      return worker(request);
    });
    const impatient = new AbortController();
    const first = db.server({ signal: impatient.signal });
    const second = db.server();
    impatient.abort(new Error("gave up"));
    release();
    await expect(first).rejects.toThrow("gave up");
    expect((await second).features.length).toBeGreaterThan(0);
  });
});
