/**
 * The rollback check's workload: realistic data written through the
 * Worker into every kind of object (Shards, the Directory, Coordinators,
 * Budgets), the KV namespaces and R2, then read back and written to by
 * another release of the code (scripts/rollback-check.mjs).
 *
 * `populate` writes it and answers a manifest of what must be read back;
 * `verify` reads it all back; `exercise` writes again on every path, as
 * a release serving traffic would; `runEveryAlarm` runs the alarm of
 * every object there is.
 *
 * This file is copied into the other release's tree as it is, so it
 * imports nothing from src/ and speaks only HTTP to the Worker. A step
 * that needs a feature (`Feature`) the release running it does not have
 * is skipped, not sent, and said so; which features a release has is
 * read from its tree by scripts/rollback-check.mjs (`FEATURE_MARKERS`),
 * never guessed from an answer. Every other step is strict: an answer
 * other than the one it expects fails it, a 404 or a 400 included. This
 * release has every feature, so its phases skip nothing.
 */
import {
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, inject } from "vitest";
import "./provided";
import { OBJECT_BINDINGS } from "./snapshot";

const ORIGIN = "https://stratadb.test";

export interface Manifest {
  /** Every key written and what it must read as (null: absent). */
  readonly kv: Record<string, string | null>;
  /** A key whose value is above the row limit, kept in R2. */
  readonly large: { readonly key: string; readonly size: number } | null;
  /** Account balances. */
  readonly accounts: Record<string, number>;
  readonly clients: Record<string, string>;
  /** A suspended client: none of its writes is admitted. */
  readonly suspended: string | null;
  readonly minted: string | null;
  readonly lease: { readonly name: string; readonly holder: string } | null;
  readonly queue: {
    readonly name: string;
    readonly items: number;
    readonly claimed: number;
  } | null;
  readonly changesets: Record<
    string,
    {
      readonly state: string;
      readonly token: string;
      readonly key: string;
      readonly value: string;
    }
  >;
  readonly approvals: readonly string[];
  /** Sagas run to their end, by id: the status each must read as. */
  readonly sagas: Record<string, string>;
  readonly search: { readonly prefix: string; readonly keys: string[] } | null;
  /**
   * An open branch with a key written on it (`key`, which the base must
   * read as absent: kv), and one proposed as a change set (in
   * changesets, pending until `exercise` approves it).
   */
  readonly branch: {
    readonly id: string;
    readonly prefix: string;
    readonly key: string;
    readonly value: string;
  } | null;
  /**
   * A tenant placement whose migration was stopped mid-way (one slot's
   * carve frozen, its tracking on, the guard triggers made) and aborted,
   * every move of it ended, no slot placed: what docs/runbook.md "Tenant
   * placement" lets an operator roll back from. `keys`: keys of that
   * slot, under the prefix and outside it, which a release before
   * placements must read and write again. (A placement holding keys is
   * past the release floor, and not here.)
   */
  readonly placement: {
    readonly id: number;
    readonly prefix: string;
    readonly keys: readonly string[];
  } | null;
  /** Steps a release without their routes skipped. */
  readonly skipped: string[];
}

type Json = Record<string, unknown>;

/** Sends a request through the Worker's fetch handler. */
export function send(
  method: string,
  path: string,
  options: {
    token?: string | null;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const token =
    options.token === undefined
      ? path.startsWith("/admin/")
        ? env.ADMIN_TOKEN
        : env.API_TOKEN
      : options.token;
  const headers: Record<string, string> = { ...options.headers };
  if (token !== null) {
    headers["authorization"] = `Bearer ${token}`;
  }
  let body: string | undefined;
  if (typeof options.body === "string") {
    body = options.body;
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers["content-type"] = "application/json";
  }
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    }),
  );
}

/**
 * Sends something to the check's own server (test/rollback/global-setup.mjs),
 * when there is one: the read and write phases, not the contract test.
 */
export async function report(path: string, body: unknown): Promise<void> {
  const sink = inject("rollbackSink");
  if (sink === undefined || sink === "") {
    return;
  }
  const answer = await fetch(`${sink}${path}`, {
    method: "PUT",
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  expect(answer.status).toBe(204);
}

/** What a step may need beyond keys, transactions and the ledger. */
export const FEATURES = [
  "clients",
  "budgets",
  "approvals",
  "exactSuspension",
  "killSwitch",
  "leases",
  "queues",
  "changesets",
  "schemas",
  "search",
  "whoami",
  "placements",
  "shardSuspensions",
  "branches",
  "sagas",
] as const;
export type Feature = (typeof FEATURES)[number];

/** The features of the release running this phase: all, outside the check. */
export function releaseFeatures(): ReadonlySet<Feature> {
  const listed: readonly string[] = inject("rollbackFeatures") ?? FEATURES;
  return new Set(FEATURES.filter((feature) => listed.includes(feature)));
}

/** One step's failure, kept instead of thrown (`Steps` with `soft`). */
export interface StepFailure {
  readonly step: string;
  readonly message: string;
}

/** The steps of the workload: each answer must be one it expects. */
export class Steps {
  readonly skipped: string[] = [];
  readonly failures: StepFailure[] = [];
  /** The step running now, for whoever records calls (rpc.ts). */
  static current = "";

  /**
   * `soft`: a failure is kept in `failures`, and the step answers null,
   * instead of failing the test (the mixed-version run, rpc.ts).
   */
  constructor(
    private readonly has: ReadonlySet<Feature> = releaseFeatures(),
    private readonly soft = false,
  ) {}

  /** Whether the release has `feature`. */
  hasFeature(feature: Feature): boolean {
    return this.has.has(feature);
  }

  /**
   * Sends it and checks the answer; null when the release lacks the
   * feature it needs (it is then not sent), or, `soft`, when it failed.
   */
  async run(
    name: string,
    statuses: readonly number[],
    request: () => Promise<Response>,
    needs?: Feature,
  ): Promise<Response | null> {
    if (needs !== undefined && !this.has.has(needs)) {
      this.skipped.push(`${name} (no ${needs})`);
      return null;
    }
    Steps.current = name;
    let answer: Response;
    try {
      answer = await request();
    } catch (error) {
      return this.fail(name, `threw ${String(error)}`, error);
    } finally {
      Steps.current = "";
    }
    if (!statuses.includes(answer.status)) {
      const text = await answer.text();
      return this.fail(
        name,
        `answered ${answer.status} ${text.slice(0, 300)}, expected ${statuses.join(" or ")}`,
      );
    }
    return answer;
  }

  async json(
    name: string,
    statuses: readonly number[],
    request: () => Promise<Response>,
    needs?: Feature,
  ): Promise<Json | null> {
    const answer = await this.run(name, statuses, request, needs);
    return answer === null ? null : answer.json<Json>();
  }

  /** Checks `actual` against `expected`; soft, keeps the difference. */
  equal(name: string, actual: unknown, expected: unknown): void {
    if (!this.soft) {
      expect(actual, name).toEqual(expected);
    } else if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      this.failures.push({
        step: name,
        message: `${JSON.stringify(actual)} is not ${JSON.stringify(expected)}`,
      });
    }
  }

  private fail(name: string, message: string, error?: unknown): null {
    if (!this.soft) {
      throw new Error(`${name}: ${message}`, { cause: error });
    }
    this.failures.push({ step: name, message });
    return null;
  }
}

/** A value above the row limit, kept as an R2 object. */
const LARGE_VALUE = "large value ".repeat(20_000);
/** A key read through the cache, its value above SMALL_VALUE_CHARS (1,024). */
const CACHED_KEY = "rb/cached";
const CACHED_VALUE = "cached value ".repeat(100);
const CACHE_HEADER = "x-stratadb-cache";

/** Writes the workload; answers what must be read back. */
export async function populate(steps = new Steps()): Promise<Manifest> {
  const kv: Record<string, string | null> = {};
  const put = async (
    key: string,
    value: string,
    headers = {},
    needs?: Feature,
  ) => {
    const done = await steps.run(
      `PUT /kv ${key}`,
      [200, 201],
      () =>
        send("PUT", `/kv/${encodeURIComponent(key)}`, { body: value, headers }),
      needs,
    );
    await done?.body?.cancel();
    if (done !== null) {
      kv[key] = value;
    }
  };

  // Keys on every shard, several versions, a deleted one, an expiring
  // one, keys that are not ASCII, and a large value.
  for (let i = 0; i < 24; i++) {
    await put(`rb/key-${i}`, `v1-${i}`);
  }
  for (let i = 0; i < 24; i += 3) {
    await put(`rb/key-${i}`, `v2-${i}`);
  }
  await put("rb/é-ключ-🔑", "unicode");
  await put("rb/expiring", "for a day", { "x-stratadb-ttl": "86400" });
  await put("rb/gone", "soon deleted");
  const deleted = await steps.run("DELETE /kv", [204], () =>
    send("DELETE", "/kv/rb%2Fgone"),
  );
  await deleted?.body?.cancel();
  if (deleted !== null) {
    kv["rb/gone"] = null;
  }
  await put("rb/large", LARGE_VALUE);

  // The read cache: a key read twice is served from the cache the second
  // time (a value above SMALL_VALUE_CHARS, which a confirmed read looks
  // up), and its entries are carried to the reading release, whose first
  // read must use them: entries one release wrote, read by the other.
  await put(CACHED_KEY, CACHED_VALUE);
  for (const expected of ["miss", "hit"]) {
    const read = await steps.run(`GET /kv ${CACHED_KEY}`, [200], () =>
      send("GET", `/kv/${encodeURIComponent(CACHED_KEY)}`),
    );
    if (read !== null) {
      steps.equal(
        `GET /kv ${CACHED_KEY} (cache)`,
        { body: await read.text(), cache: read.headers.get(CACHE_HEADER) },
        { body: CACHED_VALUE, cache: expected },
      );
    }
  }

  // Transactions: one slot, and across shards (a coordinator's commit).
  const tagged = { "{rb:t}:a": "ta", "{rb:t}:b": "tb" };
  if (
    (await steps.json("commit, one slot", [200], () =>
      send("POST", "/transactions/commit", {
        body: {
          reads: [],
          writes: Object.entries(tagged).map(([key, value]) => ({
            key,
            value,
          })),
        },
        headers: { "idempotency-key": "rb-txn-one" },
      }),
    )) !== null
  ) {
    Object.assign(kv, tagged);
  }
  const spread = { "rb/x-0": "x0", "rb/x-1": "x1", "rb/x-2": "x2" };
  if (
    (await steps.json("commit, many slots", [200], () =>
      send("POST", "/transactions/commit", {
        body: {
          reads: [],
          writes: Object.entries(spread).map(([key, value]) => ({
            key,
            value,
          })),
        },
        headers: { "idempotency-key": "rb-txn-many" },
      }),
    )) !== null
  ) {
    Object.assign(kv, spread);
  }

  // The ledger: a system account, user accounts, transfers on one shard
  // and across shards.
  const accounts: Record<string, number> = {};
  await steps.json("system account", [200, 201], () =>
    send("PUT", "/ledger/accounts/rb-bank", { body: { kind: "system" } }),
  );
  for (let i = 0; i < 6; i++) {
    if (
      (await steps.json("user account", [200, 201], () =>
        send("PUT", `/ledger/accounts/rb-user-${i}`, { body: {} }),
      )) !== null
    ) {
      accounts[`rb-user-${i}`] = 0;
    }
  }
  const move = (account: string, amount: number) => {
    if (account in accounts) {
      accounts[account] = (accounts[account] ?? 0) + amount;
    }
  };
  for (let i = 0; i < 6; i++) {
    if (
      (await steps.json("funding", [201], () =>
        send("POST", "/ledger/transfers", {
          body: {
            fromAccount: "rb-bank",
            toAccount: `rb-user-${i}`,
            amount: 1_000,
          },
          headers: { "idempotency-key": `rb-fund-${i}` },
        }),
      )) !== null
    ) {
      move(`rb-user-${i}`, 1_000);
    }
  }
  for (let i = 0; i < 5; i++) {
    if (
      (await steps.json("transfer", [201], () =>
        send("POST", "/ledger/transfers", {
          body: {
            fromAccount: `rb-user-${i}`,
            toAccount: `rb-user-${i + 1}`,
            amount: 10 * (i + 1),
          },
          headers: { "idempotency-key": `rb-move-${i}` },
        }),
      )) !== null
    ) {
      move(`rb-user-${i}`, -10 * (i + 1));
      move(`rb-user-${i + 1}`, 10 * (i + 1));
    }
  }

  // Clients and their Budget objects: a budget, the exact path, a
  // policy that holds transfers for approval, a suspended one; a minted
  // token.
  const clients: Record<string, string> = {};
  const client = async (name: string, policy: unknown, needs: Feature) => {
    const created = await steps.json(
      `client ${name}`,
      [201],
      () => send("POST", "/admin/clients", { body: { name, policy } }),
      needs,
    );
    const token = created === null ? null : stringOf(created, "token");
    if (token !== null) {
      clients[name] = token;
    }
    return token;
  };
  const agent = await client(
    "rb-agent",
    {
      budget: { writesPerHour: 10_000, transferMinorPerDay: 100_000 },
      delegation: true,
    },
    "budgets",
  );
  const exact = await client(
    "rb-exact",
    { exactSuspension: true },
    "exactSuspension",
  );
  const holder = await client(
    "rb-holder",
    { approval: { transferOverMinor: 50, ttlSeconds: 86_400 } },
    "approvals",
  );
  const paused = steps.hasFeature("killSwitch")
    ? await client("rb-paused", null, "clients")
    : null;
  for (const [token, i] of [
    [agent, 0],
    [exact, 1],
    [paused, 2],
  ] as const) {
    if (token === null) {
      continue;
    }
    const key = `rb/by-client-${i}`;
    const written = await steps.run("client write", [201], () =>
      send("PUT", `/kv/${encodeURIComponent(key)}`, { token, body: "mine" }),
    );
    await written?.body?.cancel();
    if (written !== null) {
      kv[key] = "mine";
    }
  }
  let suspended: string | null = null;
  if (paused !== null) {
    const answer = await steps.json(
      "suspend",
      [200],
      () =>
        send("POST", "/admin/clients/rb-paused/suspend", {
          body: { reason: "rollback check" },
        }),
      "killSwitch",
    );
    if (answer !== null) {
      steps.equal("suspend answers suspended", answer["suspended"], true);
      suspended = "rb-paused";
    }
    if (answer !== null && steps.hasFeature("shardSuspensions")) {
      // Handed to every shard: each refuses the client's writes itself,
      // and a release without the hand-over still refuses at the gate.
      const shards = answer["shards"] as { pending?: unknown } | null;
      steps.equal("suspend reaches every shard", shards?.pending, 0);
    }
  }
  // Suspended and resumed: the shards hold a lifted record, which must
  // let its writes through in either release (exercise writes by it).
  const resumed = steps.hasFeature("killSwitch")
    ? await client("rb-resumed", null, "clients")
    : null;
  if (resumed !== null) {
    for (const action of ["suspend", "resume"]) {
      const answer = await steps.json(
        action,
        [200],
        () =>
          send("POST", `/admin/clients/rb-resumed/${action}`, {
            body: { reason: "rollback check" },
          }),
        "killSwitch",
      );
      steps.equal(
        `${action} answers`,
        answer?.["suspended"],
        action === "suspend",
      );
    }
  }
  let minted: string | null = null;
  if (agent !== null) {
    const answer = await steps.json(
      "mint",
      [201],
      () =>
        send("POST", "/tokens", {
          token: agent,
          body: { label: "rb", ttlSeconds: 86_400 },
        }),
      "budgets",
    );
    minted = answer === null ? null : stringOf(answer, "token");
  }

  // A transfer held for approval, one approved, one rejected.
  const approvals: string[] = [];
  if (holder !== null) {
    for (const [n, decide] of [
      [0, "approve"],
      [1, "reject"],
      [2, null],
    ] as const) {
      const held = await steps.json(
        "held transfer",
        [202],
        () =>
          send("POST", "/ledger/transfers", {
            token: holder,
            body: {
              fromAccount: "rb-user-5",
              toAccount: "rb-user-0",
              amount: 60,
            },
            headers: { "idempotency-key": `rb-held-${n}` },
          }),
        "approvals",
      );
      const id = held === null ? null : stringOf(held, "approvalId");
      if (id === null) {
        continue;
      }
      if (decide === null) {
        approvals.push(id);
        continue;
      }
      const decided = await steps.json(
        `approval ${decide}`,
        [200],
        () => send("POST", `/admin/approvals/${id}/${decide}`),
        "approvals",
      );
      if (decided !== null && decide === "approve") {
        move("rb-user-5", -60);
        move("rb-user-0", 60);
      }
    }
  }

  // A lease held, a queue with items, one claimed.
  let lease: Manifest["lease"] = null;
  if (
    (await steps.json(
      "lease",
      [200],
      () =>
        send("POST", "/leases/rb-lease/acquire", {
          body: { holder: "rb", ttlMs: 3_600_000 },
        }),
      "leases",
    )) !== null
  ) {
    lease = { name: "rb-lease", holder: "rb" };
  }
  let queue: Manifest["queue"] = null;
  let enqueued = 0;
  for (let i = 0; i < 3; i++) {
    if (
      (await steps.json(
        "enqueue",
        [200, 201],
        () =>
          send("POST", "/queues/rb-queue/items", {
            body: { value: `item-${i}` },
            headers: { "idempotency-key": `rb-item-${i}` },
          }),
        "queues",
      )) !== null
    ) {
      enqueued += 1;
    }
  }
  if (enqueued > 0) {
    const claimed = await steps.json(
      "claim",
      [200],
      () =>
        send("POST", "/queues/rb-queue/claim", {
          body: { max: 1, visibilityTimeoutMs: 3_600_000 },
        }),
      "queues",
    );
    if (claimed !== null) {
      queue = { name: "rb-queue", items: enqueued, claimed: 1 };
    }
  }

  // Change sets: one pending, one applied, one rejected.
  const changesets: Manifest["changesets"] = {};
  for (const [n, decide] of [
    [0, null],
    [1, "approve"],
    [2, "reject"],
  ] as const) {
    const key = `rb/staged-${n}`;
    const staged = await steps.json(
      "stage",
      [201],
      () =>
        send("POST", "/changesets", {
          body: { writes: [{ key, value: `staged-${n}` }] },
          headers: { "idempotency-key": `rb-cs-${n}` },
        }),
      "changesets",
    );
    const id = staged === null ? null : stringOf(staged, "id");
    if (id === null) {
      continue;
    }
    let state = "pending";
    if (decide !== null) {
      const decided = await steps.json(
        `change set ${decide}`,
        [200],
        () => send("POST", `/admin/changesets/${id}/${decide}`, { body: {} }),
        "changesets",
      );
      if (decided === null) {
        continue;
      }
      state = decide === "approve" ? "applied" : "rejected";
      steps.equal(
        `change set ${decide} answers its status`,
        statusOf(decided["changeset"]),
        state,
      );
      if (decide === "approve") {
        kv[key] = `staged-${n}`;
      }
    }
    changesets[id] = { state, token: env.API_TOKEN, key, value: `staged-${n}` };
  }

  // Sagas: one completed, one compensated (its second step's condition
  // fails, and the first step's key is put back: absent).
  const sagas: Manifest["sagas"] = {};
  for (const [n, condition, status, value] of [
    [0, null, "completed", "saga-0"],
    [1, 5, "compensated", null],
  ] as const) {
    const key = `rb/saga-${n}`;
    const started = await steps.json(
      "start a saga",
      [201],
      () =>
        send("POST", "/sagas", {
          body: {
            steps: [
              { kv: { writes: [{ key, value: `saga-${n}` }] } },
              {
                kv: {
                  writes: [{ key: `rb/saga-${n}-next`, value: "next" }],
                  reads: [{ key: `rb/saga-${n}-next`, version: condition }],
                },
                compensation: "none",
              },
            ],
          },
          headers: { "idempotency-key": `rb-saga-${n}` },
        }),
      "sagas",
    );
    const id = started === null ? null : stringOf(started, "id");
    if (id === null || started === null) {
      continue;
    }
    steps.equal(`saga ${n} ends`, started["status"], status);
    kv[key] = value;
    kv[`rb/saga-${n}-next`] = condition === null ? "next" : null;
    sagas[id] = status;
  }

  // Branches: one open with a write on it, which must never reach the
  // base, and one proposed as a change set.
  let branch: Manifest["branch"] = null;
  const prefix = "{rb-branch}:";
  for (const [n, propose] of [
    [0, false],
    [1, true],
  ] as const) {
    const made = await steps.json(
      "make a branch",
      [201],
      () => send("POST", "/branches", { body: { prefix } }),
      "branches",
    );
    const id = made === null ? null : stringOf(made, "id");
    if (id === null) {
      continue;
    }
    const key = `${prefix}k-${n}`;
    const written = await steps.run(
      "write on a branch",
      [201],
      () =>
        send("PUT", `/branches/${id}/kv/${encodeURIComponent(key)}`, {
          body: `branched-${n}`,
        }),
      "branches",
    );
    await written?.body?.cancel();
    kv[key] = null;
    if (!propose) {
      branch = { id, prefix, key, value: `branched-${n}` };
      continue;
    }
    const staged = await steps.json(
      "propose a branch",
      [201],
      () =>
        send(
          "POST",
          `/branches/${id}/changeset?prefix=${encodeURIComponent(prefix)}`,
          { body: {}, headers: { "idempotency-key": `rb-branch-${n}` } },
        ),
      "branches",
    );
    const changeset = staged === null ? null : stringOf(staged, "id");
    if (changeset !== null) {
      changesets[changeset] = {
        state: "pending",
        token: env.API_TOKEN,
        key,
        value: `branched-${n}`,
      };
    }
  }

  // A key schema, and the search index of a prefix.
  if (
    (await steps.json(
      "schema",
      [200],
      () =>
        send("PUT", "/admin/schemas/rb-json%2F", { body: { type: "object" } }),
      "schemas",
    )) !== null
  ) {
    await put("rb-json/doc", '{"a":1}');
    const refused = await steps.run("a value the schema refuses", [422], () =>
      send("PUT", "/kv/rb-json%2Fnot-an-object", { body: "[1]" }),
    );
    await refused?.body?.cancel();
  }
  let search: Manifest["search"] = null;
  if (
    (await steps.json(
      "search on",
      [200],
      () => send("PUT", "/admin/search/rb-doc", { body: {} }),
      "search",
    )) !== null
  ) {
    const keys = ["rb-doc/a", "rb-doc/b"];
    await put("rb-doc/a", "the quick brown fox");
    await put("rb-doc/b", "a quick blue hare");
    await put("rb-doc/c", "nothing to find here");
    search = { prefix: "rb-doc/", keys };
  }
  let placement: Manifest["placement"] = null;
  const placed = await steps.json(
    "placement",
    [201],
    () =>
      send("POST", "/admin/placements", {
        body: { prefix: "rb-tenant/", shards: 1 },
      }),
    "placements",
  );
  if (placed !== null) {
    const id = placed["id"] as number;
    // Both in slot 0 (one hash tag), the first slot a migration moves.
    const keys = ["rb-tenant/{rb-p87}:doc", "rb/{rb-p87}:doc"];
    for (const key of keys) {
      await put(key, `before-${key}`);
    }
    await stopMidMigration(id);
    const midway = await steps.json(
      "placement migration stopped",
      [200],
      () => send("GET", `/admin/placements/${id}`),
      "placements",
    );
    if (midway !== null) {
      steps.equal(
        "one carve frozen",
        (midway["moves"] as Json | undefined)?.["frozen"],
        1,
      );
    }
    const aborted = await steps.run(
      "placement migration aborted",
      [202],
      () => send("DELETE", `/admin/placements/${id}/migrate`),
      "placements",
    );
    await aborted?.body?.cancel();
    await drainPlacementMoves(id, steps);
    placement = { id, prefix: "rb-tenant/", keys };
  }
  await runEveryAlarm();
  return {
    kv,
    large: { key: "rb/large", size: LARGE_VALUE.length },
    accounts,
    clients,
    suspended,
    minted,
    lease,
    queue,
    changesets,
    approvals,
    sagas,
    search,
    branch,
    placement,
    skipped: steps.skipped,
  };
}

/** A string field of an answer, or null. */
function stringOf(body: Json, field: string): string | null {
  const value = body[field];
  return typeof value === "string" ? value : null;
}

/** A change set's status, as its view names it. */
function statusOf(view: unknown): unknown {
  return typeof view === "object" && view !== null
    ? ((view as Json)["status"] ?? (view as Json)["state"])
    : undefined;
}

/**
 * Reads back everything the manifest lists, as the release now serving.
 * Every check here can fail: each compares with the exact value the
 * workload wrote, or the exact field the route answers.
 */
export async function verify(
  manifest: Manifest,
  steps = new Steps(),
): Promise<string[]> {
  for (const [key, value] of Object.entries(manifest.kv)) {
    const answer = await steps.run(
      `GET /kv ${key}`,
      value === null ? [404] : [200],
      () => send("GET", `/kv/${encodeURIComponent(key)}`),
    );
    if (answer === null) {
      continue;
    }
    if (value === null) {
      await answer.body?.cancel();
    } else {
      const text = await answer.text();
      if (key === manifest.large?.key) {
        // Compared whole, but shown by its size.
        steps.equal(
          `GET /kv ${key}`,
          { size: text.length, whole: text === LARGE_VALUE },
          { size: manifest.large.size, whole: true },
        );
      } else if (key === CACHED_KEY) {
        // Served from the entries the writing release cached.
        steps.equal(
          `GET /kv ${key} (cache)`,
          { body: text, cache: answer.headers.get(CACHE_HEADER) },
          { body: value, cache: "hit" },
        );
      } else {
        steps.equal(`GET /kv ${key}`, text, value);
      }
    }
  }
  for (const [account, balance] of Object.entries(manifest.accounts)) {
    const answer = await steps.json(`account ${account}`, [200], () =>
      send("GET", `/ledger/accounts/${account}`),
    );
    if (answer !== null) {
      steps.equal(`balance of ${account}`, answer["balance"], balance);
    }
  }
  for (const [name, token] of Object.entries(manifest.clients)) {
    const who = await steps.json(
      `whoami ${name}`,
      [200],
      () => send("GET", "/whoami", { token }),
      "whoami",
    );
    if (who !== null) {
      steps.equal(`whoami ${name}`, who["client"], name);
    }
  }
  if (manifest.suspended !== null) {
    // A release without the kill switch cannot enforce a suspension it
    // does not know of: skipped there, refused everywhere else.
    const token = manifest.clients[manifest.suspended] ?? "";
    const refused = await steps.json(
      "a suspended client's write",
      [403],
      () => send("PUT", "/kv/rb%2Frefused", { token, body: "no" }),
      "killSwitch",
    );
    if (refused !== null) {
      steps.equal(
        "a suspended client's write is refused as suspended",
        refused["error"],
        "client_suspended",
      );
    }
    if (steps.hasFeature("shardSuspensions")) {
      // Whichever release suspended it (one before the shards' check
      // hands nothing over), the client's request just now named it to
      // its object, whose alarm hands the suspension to the shards.
      await runEveryAlarm();
      const scopeIn = async (stub: DurableObjectStub): Promise<unknown> =>
        runInDurableObject(
          stub,
          (_instance, state) =>
            state.storage.sql
              .exec(
                "SELECT scope FROM client_suspensions WHERE client = ?",
                manifest.suspended,
              )
              .toArray()[0]?.["scope"] ?? null,
        );
      steps.equal(
        "a suspended client's suspension is on the Directory",
        await scopeIn(directoryObject()),
        "all",
      );
      steps.equal(
        "a suspended client's suspension is on the shards",
        await scopeIn(env.SHARD.get(env.SHARD.idFromName("shard-0"))),
        "all",
      );
    }
  }
  if (manifest.minted !== null) {
    const who = await steps.json(
      "minted whoami",
      [200],
      () => send("GET", "/whoami", { token: manifest.minted }),
      "whoami",
    );
    if (who !== null) {
      steps.equal("a minted token's client", who["client"], "rb-agent");
    }
  }
  if (manifest.lease !== null) {
    const lease = await steps.json(
      "lease",
      [200],
      () => send("GET", `/leases/${manifest.lease?.name ?? ""}`),
      "leases",
    );
    if (lease !== null) {
      steps.equal(
        "the lease",
        { held: lease["held"], holder: lease["holder"] },
        { held: true, holder: manifest.lease.holder },
      );
    }
  }
  if (manifest.queue !== null) {
    const stats = await steps.json(
      "queue",
      [200],
      () => send("GET", `/queues/${manifest.queue?.name ?? ""}`),
      "queues",
    );
    if (stats !== null) {
      steps.equal(
        "the queue",
        { total: stats["total"], claimed: stats["claimed"] },
        { total: manifest.queue.items, claimed: manifest.queue.claimed },
      );
    }
  }
  for (const [id, { state, token }] of Object.entries(manifest.changesets)) {
    const answer = await steps.json(
      `change set ${id}`,
      [200],
      () => send("GET", `/changesets/${id}`, { token }),
      "changesets",
    );
    if (answer !== null) {
      steps.equal(`change set ${id}`, statusOf(answer), state);
    }
  }
  for (const [id, status] of Object.entries(manifest.sagas)) {
    const answer = await steps.json(
      `saga ${id}`,
      [200],
      () => send("GET", `/sagas/${id}`),
      "sagas",
    );
    if (answer !== null) {
      steps.equal(`saga ${id}`, answer["status"], status);
    }
  }
  if (manifest.branch !== null) {
    const { id, prefix, key, value } = manifest.branch;
    const read = await steps.run(
      "read on the branch",
      [200],
      () => send("GET", `/branches/${id}/kv/${encodeURIComponent(key)}`),
      "branches",
    );
    if (read !== null) {
      steps.equal("read on the branch", await read.text(), value);
    }
    const seen = await steps.json(
      "the branch",
      [200],
      () => send("GET", `/branches/${id}?prefix=${encodeURIComponent(prefix)}`),
      "branches",
    );
    if (seen !== null) {
      steps.equal(
        "the branch",
        // Its key, and the one exercise writes when it ran.
        { status: seen["status"], keys: (seen["keys"] as number) >= 1 },
        { status: "open", keys: true },
      );
    }
  }
  if (manifest.approvals.length > 0) {
    const listed = await steps.json(
      "approvals",
      [200],
      () => send("GET", "/admin/approvals"),
      "approvals",
    );
    if (listed !== null) {
      const pending = (listed["approvals"] as Json[] | undefined) ?? [];
      steps.equal(
        "pending approvals",
        pending
          .map((entry) => entry["approvalId"])
          .filter((id) => manifest.approvals.includes(id as string))
          .sort(),
        [...manifest.approvals].sort(),
      );
    }
  }
  if (manifest.search !== null) {
    const found = await steps.json(
      "search",
      [200],
      () =>
        send("POST", "/search", {
          body: { query: "quick", prefix: manifest.search?.prefix },
        }),
      "search",
    );
    if (found !== null) {
      const results = (found["results"] as Json[] | undefined) ?? [];
      steps.equal(
        "search finds what was indexed",
        results.map((result) => result["key"]).sort(),
        [...manifest.search.keys].sort(),
      );
    }
  }
  if (manifest.placement !== null) {
    const listed = await steps.json(
      "placements",
      [200],
      () => send("GET", "/admin/placements"),
      "placements",
    );
    if (listed !== null) {
      const placements = (listed["placements"] as Json[] | undefined) ?? [];
      steps.equal(
        "placements",
        placements.map((entry) => ({
          id: entry["id"],
          prefix: entry["prefix"],
        })),
        [{ id: manifest.placement.id, prefix: manifest.placement.prefix }],
      );
    }
  }
  await audit(steps);
  return steps.skipped;
}

/** The operator's audit of the whole cluster finds nothing wrong. */
export async function audit(steps = new Steps()): Promise<void> {
  const body = await steps.json("audit", [200], () =>
    send("GET", "/admin/audit?deep=true"),
  );
  if (body !== null) {
    steps.equal("the audit is consistent", body["consistent"], true);
  }
}

/**
 * Writes on every path, as traffic would after a deploy: new keys and
 * updates, deletes, both kinds of commit, transfers, a client's budgeted
 * write, the lease and the queue, an approval of the pending change set
 * and transfer. Updates the manifest's expectations.
 */
export async function exercise(
  manifest: Manifest,
  steps = new Steps(),
): Promise<Manifest> {
  const kv = { ...manifest.kv };
  // The slot an aborted placement migration froze takes writes again,
  // under the prefix and outside it (plain writes: no feature needed).
  for (const key of manifest.placement?.keys ?? []) {
    const done = await steps.run(
      "write after an aborted placement",
      [200],
      () =>
        send("PUT", `/kv/${encodeURIComponent(key)}`, { body: `after-${key}` }),
    );
    await done?.body?.cancel();
    if (done !== null) {
      kv[key] = `after-${key}`;
    }
  }
  for (let i = 0; i < 24; i += 2) {
    const key = `rb/key-${i}`;
    const done = await steps.run("update", [200, 201], () =>
      send("PUT", `/kv/${encodeURIComponent(key)}`, { body: `v3-${i}` }),
    );
    await done?.body?.cancel();
    if (done !== null) {
      kv[key] = `v3-${i}`;
    }
  }
  const removed = await steps.run("delete", [204], () =>
    send("DELETE", "/kv/rb%2Fkey-1"),
  );
  await removed?.body?.cancel();
  if (removed !== null) {
    kv["rb/key-1"] = null;
  }
  if (
    (await steps.json("commit, one slot, again", [200], () =>
      send("POST", "/transactions/commit", {
        body: { reads: [], writes: [{ key: "{rb:t}:a", value: "ta2" }] },
        headers: { "idempotency-key": "rb-txn-one-2" },
      }),
    )) !== null
  ) {
    kv["{rb:t}:a"] = "ta2";
  }
  if (
    (await steps.json("commit, many slots, again", [200], () =>
      send("POST", "/transactions/commit", {
        body: {
          reads: [],
          writes: [
            { key: "rb/x-0", value: "x0b" },
            { key: "rb/x-3", value: "x3" },
          ],
        },
        headers: { "idempotency-key": "rb-txn-many-2" },
      }),
    )) !== null
  ) {
    kv["rb/x-0"] = "x0b";
    kv["rb/x-3"] = "x3";
  }
  const accounts = { ...manifest.accounts };
  const move = (account: string, amount: number) => {
    if (account in accounts) {
      accounts[account] = (accounts[account] ?? 0) + amount;
    }
  };
  for (let i = 0; i < 5; i++) {
    const answer = await steps.json("transfer again", [201], () =>
      send("POST", "/ledger/transfers", {
        body: {
          fromAccount: `rb-user-${i + 1}`,
          toAccount: `rb-user-${i}`,
          amount: 1,
        },
        headers: { "idempotency-key": `rb-back-${i}` },
      }),
    );
    if (answer !== null) {
      move(`rb-user-${i + 1}`, -1);
      move(`rb-user-${i}`, 1);
    }
  }
  // A replayed transfer moves nothing again: verify sees the balances.
  await steps.json("replay", [200, 201], () =>
    send("POST", "/ledger/transfers", {
      body: { fromAccount: "rb-user-0", toAccount: "rb-user-1", amount: 10 },
      headers: { "idempotency-key": "rb-move-0" },
    }),
  );
  for (const [name, token] of Object.entries(manifest.clients)) {
    if (name === manifest.suspended) {
      continue;
    }
    const key = `rb/after-${name}`;
    const done = await steps.run(`write by ${name}`, [200, 201], () =>
      send("PUT", `/kv/${encodeURIComponent(key)}`, { token, body: "after" }),
    );
    await done?.body?.cancel();
    if (done !== null) {
      kv[key] = "after";
    }
  }
  if (manifest.lease !== null) {
    // Held by "rb" for an hour: another holder is refused.
    await steps.json(
      "lease again",
      [409],
      () =>
        send("POST", `/leases/${manifest.lease?.name ?? ""}/acquire`, {
          body: { holder: "other", ttlMs: 1_000 },
        }),
      "leases",
    );
  }
  let queue = manifest.queue;
  if (queue !== null) {
    const claimed = await steps.json(
      "claim again",
      [200],
      () =>
        send("POST", `/queues/${queue?.name ?? ""}/claim`, {
          body: { max: 1, visibilityTimeoutMs: 3_600_000 },
        }),
      "queues",
    );
    if (claimed !== null) {
      queue = { ...queue, claimed: queue.claimed + 1 };
    }
  }
  // The open branch takes a write again; the base still never sees it.
  if (manifest.branch !== null) {
    const { id, prefix } = manifest.branch;
    const key = `${prefix}again`;
    const written = await steps.run(
      "write on the branch again",
      [200, 201],
      () =>
        send("PUT", `/branches/${id}/kv/${encodeURIComponent(key)}`, {
          body: "again",
          headers: { "idempotency-key": "rb-again" },
        }),
      "branches",
    );
    await written?.body?.cancel();
    kv[key] = null;
  }
  const changesets = { ...manifest.changesets };
  for (const [id, entry] of Object.entries(manifest.changesets)) {
    if (entry.state !== "pending") {
      continue;
    }
    const decided = await steps.json(
      "approve the pending change set",
      [200],
      () => send("POST", `/admin/changesets/${id}/approve`, { body: {} }),
      "changesets",
    );
    if (decided !== null) {
      steps.equal(
        "the pending change set, approved",
        statusOf(decided["changeset"]),
        "applied",
      );
      changesets[id] = { ...entry, state: "applied" };
      kv[entry.key] = entry.value;
    }
  }
  let approvals = [...manifest.approvals];
  for (const id of manifest.approvals) {
    const decided = await steps.json(
      "approve the held transfer",
      [200],
      () => send("POST", `/admin/approvals/${id}/approve`),
      "approvals",
    );
    if (decided !== null) {
      move("rb-user-5", -60);
      move("rb-user-0", 60);
      approvals = approvals.filter((other) => other !== id);
    }
  }
  return {
    ...manifest,
    kv,
    accounts,
    queue,
    changesets,
    approvals,
    skipped: [...manifest.skipped, ...steps.skipped],
  };
}

/**
 * Runs the alarm of every object there is, due now, whether or not one
 * is set: an alarm must cope with whatever storage it finds.
 */
/** The Directory, by the name every release gives it. */
function directoryObject(): DurableObjectStub {
  return env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
}

/**
 * Starts placement `id`'s migration and stops it with slot 0's carve
 * frozen: the Directory's state machine stepped (pending, live,
 * freezing), in the object with its alarm removed, so that nothing else
 * moves. Only for a release with placements.
 */
async function stopMidMigration(id: number): Promise<void> {
  await runInDurableObject(directoryObject(), async (instance, state) => {
    const call = async (method: string, ...args: unknown[]) => {
      const fn: unknown = Reflect.get(instance, method);
      if (typeof fn !== "function") {
        throw new Error(`the Directory has no ${method}`);
      }
      return (await Reflect.apply(fn, instance, args)) as unknown;
    };
    const planned = (await call("migratePlacement", id)) as { ok: boolean };
    expect(planned.ok, "placement migration planned").toBe(true);
    await state.storage.deleteAlarm();
    const slotZero = async (): Promise<unknown> => {
      const status = (await call("status")) as {
        moves: { slot: number; state: string }[];
      };
      return status.moves.find((move) => move.slot === 0)?.state;
    };
    for (let step = 0; step < 50 && (await slotZero()) !== "frozen"; step++) {
      await call("stepMoves");
    }
  });
}

/** Runs the Directory's alarm until placement `id` has no move left. */
async function drainPlacementMoves(id: number, steps: Steps): Promise<void> {
  for (let run = 0; run < 1_000; run++) {
    const status = await steps.json(
      "placement status",
      [200],
      () => send("GET", `/admin/placements/${id}`),
      "placements",
    );
    if (status === null) {
      return;
    }
    if (Object.keys((status["moves"] as Json | undefined) ?? {}).length === 0) {
      steps.equal("no placed slot after the abort", status["slotsPlaced"], 0);
      return;
    }
    await runInDurableObject(directoryObject(), async (_instance, state) => {
      if ((await state.storage.getAlarm()) === null) {
        // semguard: -tests-inject-time -- an alarm run by hand below, not due before (test/support/clock.ts alarmRunByHand); this file runs in the other release's tree too, which may have no test/support/clock.ts
        await state.storage.setAlarm(Date.now() + 60_000);
      }
    });
    await runDurableObjectAlarm(directoryObject());
  }
  throw new Error("the placement's aborted moves never ended");
}

export async function runEveryAlarm(): Promise<void> {
  for (const binding of OBJECT_BINDINGS) {
    const ns = (env as unknown as Record<string, DurableObjectNamespace>)[
      binding
    ] as DurableObjectNamespace;
    for (const id of await listDurableObjectIds(ns)) {
      const stub = ns.get(id);
      await runInDurableObject(stub, async (_instance, state) => {
        if ((await state.storage.getAlarm()) === null) {
          // semguard: -tests-inject-time -- an alarm run by hand below, not due before (test/support/clock.ts alarmRunByHand); this file runs in the other release's tree too, which may have no test/support/clock.ts
          await state.storage.setAlarm(Date.now() + 60_000);
        }
      });
      await runDurableObjectAlarm(stub);
    }
  }
}
