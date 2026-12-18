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
 * imports nothing from src/ and speaks only HTTP to the Worker: a route
 * the release serving it does not have ("no such route") is skipped,
 * and said so, only where `lenient` allows it (the newer release writing
 * for an older one to read is strict).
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
  readonly queue: { readonly name: string; readonly items: number } | null;
  readonly changesets: Record<
    string,
    { readonly state: string; readonly token: string }
  >;
  readonly approvals: readonly string[];
  readonly search: { readonly prefix: string; readonly keys: string[] } | null;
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

/** Whether an answer says the release has no such route. */
async function noSuchRoute(response: Response): Promise<boolean> {
  if (response.status !== 404 && response.status !== 405) {
    return false;
  }
  const text = await response.clone().text();
  return response.status === 405 || text.includes("no such route");
}

/** A step of the workload: its answer must be one of `statuses`. */
class Steps {
  readonly skipped: string[] = [];
  constructor(private readonly lenient: boolean) {}

  /**
   * Runs it; null when a release without the route skipped it, or, for
   * a step that names something newer (`newer`: a policy field), one
   * that refused it as an invalid request.
   */
  async run(
    name: string,
    statuses: readonly number[],
    response: Promise<Response>,
    newer = false,
  ): Promise<Response | null> {
    const answer = await response;
    if (
      this.lenient &&
      ((await noSuchRoute(answer)) || (newer && answer.status === 400))
    ) {
      await answer.body?.cancel();
      this.skipped.push(name);
      return null;
    }
    const text = await answer.clone().text();
    expect(statuses, `${name}: ${answer.status} ${text}`).toContain(
      answer.status,
    );
    return answer;
  }

  async json(
    name: string,
    statuses: readonly number[],
    response: Promise<Response>,
    newer = false,
  ): Promise<Json | null> {
    const answer = await this.run(name, statuses, response, newer);
    return answer === null ? null : answer.json<Json>();
  }
}

/** A value above the row limit, kept as an R2 object. */
const LARGE_VALUE = "large value ".repeat(20_000);

/** Writes the workload; answers what must be read back. */
export async function populate(lenient: boolean): Promise<Manifest> {
  const steps = new Steps(lenient);
  const kv: Record<string, string | null> = {};
  const put = async (key: string, value: string, headers = {}) => {
    const done = await steps.run(
      `PUT /kv ${key}`,
      [200, 201],
      send("PUT", `/kv/${encodeURIComponent(key)}`, { body: value, headers }),
    );
    await done?.body?.cancel();
    kv[key] = value;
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
  const deleted = await steps.run(
    "DELETE /kv",
    [204],
    send("DELETE", "/kv/rb%2Fgone"),
  );
  await deleted?.body?.cancel();
  kv["rb/gone"] = null;
  await put("rb/large", LARGE_VALUE);

  // Transactions: one slot, and across shards (a coordinator's commit).
  const tagged = { "{rb:t}:a": "ta", "{rb:t}:b": "tb" };
  await steps.json(
    "commit, one slot",
    [200],
    send("POST", "/transactions/commit", {
      body: {
        reads: [],
        writes: Object.entries(tagged).map(([key, value]) => ({ key, value })),
      },
      headers: { "idempotency-key": "rb-txn-one" },
    }),
  );
  Object.assign(kv, tagged);
  const spread = { "rb/x-0": "x0", "rb/x-1": "x1", "rb/x-2": "x2" };
  await steps.json(
    "commit, many slots",
    [200],
    send("POST", "/transactions/commit", {
      body: {
        reads: [],
        writes: Object.entries(spread).map(([key, value]) => ({ key, value })),
      },
      headers: { "idempotency-key": "rb-txn-many" },
    }),
  );
  Object.assign(kv, spread);

  // The ledger: a system account, user accounts, transfers on one shard
  // and across shards.
  const accounts: Record<string, number> = {};
  await steps.json(
    "system account",
    [200, 201],
    send("PUT", "/ledger/accounts/rb-bank", { body: { kind: "system" } }),
  );
  for (let i = 0; i < 6; i++) {
    await steps.json(
      "user account",
      [200, 201],
      send("PUT", `/ledger/accounts/rb-user-${i}`, { body: {} }),
    );
    accounts[`rb-user-${i}`] = 0;
  }
  for (let i = 0; i < 6; i++) {
    await steps.json(
      "funding",
      [201],
      send("POST", "/ledger/transfers", {
        body: {
          fromAccount: "rb-bank",
          toAccount: `rb-user-${i}`,
          amount: 1_000,
        },
        headers: { "idempotency-key": `rb-fund-${i}` },
      }),
    );
    accounts[`rb-user-${i}`] = 1_000;
  }
  for (let i = 0; i < 5; i++) {
    await steps.json(
      "transfer",
      [201],
      send("POST", "/ledger/transfers", {
        body: {
          fromAccount: `rb-user-${i}`,
          toAccount: `rb-user-${i + 1}`,
          amount: 10 * (i + 1),
        },
        headers: { "idempotency-key": `rb-move-${i}` },
      }),
    );
    accounts[`rb-user-${i}`] = (accounts[`rb-user-${i}`] ?? 0) - 10 * (i + 1);
    accounts[`rb-user-${i + 1}`] =
      (accounts[`rb-user-${i + 1}`] ?? 0) + 10 * (i + 1);
  }

  // Clients and their Budget objects: a budget, the exact path, a
  // policy that holds transfers for approval, a suspended one; a minted
  // token.
  const clients: Record<string, string> = {};
  const client = async (name: string, policy: unknown) => {
    const created = await steps.json(
      `client ${name}`,
      [201],
      send("POST", "/admin/clients", { body: { name, policy } }),
      true,
    );
    if (created !== null) {
      clients[name] = created["token"] as string;
    }
    return created === null ? null : (created["token"] as string);
  };
  const agent = await client("rb-agent", {
    budget: { writesPerHour: 10_000, transferMinorPerDay: 100_000 },
    delegation: true,
  });
  const exact = await client("rb-exact", { exactSuspension: true });
  const holder = await client("rb-holder", {
    approval: { transferOverMinor: 50, ttlSeconds: 86_400 },
  });
  const paused = await client("rb-paused", null);
  for (const [token, i] of [
    [agent, 0],
    [exact, 1],
    [paused, 2],
  ] as const) {
    if (token === null) {
      continue;
    }
    const key = `rb/by-client-${i}`;
    const written = await steps.run(
      "client write",
      [201],
      send("PUT", `/kv/${encodeURIComponent(key)}`, { token, body: "mine" }),
    );
    await written?.body?.cancel();
    kv[key] = "mine";
  }
  let suspended: string | null = null;
  if (paused !== null) {
    const answer = await steps.json(
      "suspend",
      [200],
      send("POST", "/admin/clients/rb-paused/suspend", {
        body: { reason: "rollback check" },
      }),
    );
    suspended = answer === null ? null : "rb-paused";
  }
  let minted: string | null = null;
  if (agent !== null) {
    const answer = await steps.json(
      "mint",
      [201],
      send("POST", "/tokens", {
        token: agent,
        body: { label: "rb", ttlSeconds: 86_400 },
      }),
    );
    minted = answer === null ? null : (answer["token"] as string);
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
        send("POST", "/ledger/transfers", {
          token: holder,
          body: {
            fromAccount: "rb-user-5",
            toAccount: "rb-user-0",
            amount: 60,
          },
          headers: { "idempotency-key": `rb-held-${n}` },
        }),
      );
      if (held === null) {
        continue;
      }
      const id = held["approvalId"] as string;
      if (decide === null) {
        approvals.push(id);
        continue;
      }
      await steps.json(
        `approval ${decide}`,
        [200],
        send("POST", `/admin/approvals/${id}/${decide}`),
      );
      if (decide === "approve") {
        accounts["rb-user-5"] = (accounts["rb-user-5"] ?? 0) - 60;
        accounts["rb-user-0"] = (accounts["rb-user-0"] ?? 0) + 60;
      }
    }
  }

  // A lease held, a queue with items, one claimed.
  let lease: Manifest["lease"] = null;
  if (
    (await steps.json(
      "lease",
      [200],
      send("POST", "/leases/rb-lease/acquire", {
        body: { holder: "rb", ttlMs: 3_600_000 },
      }),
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
        send("POST", "/queues/rb-queue/items", {
          body: { value: `item-${i}` },
          headers: { "idempotency-key": `rb-item-${i}` },
        }),
      )) !== null
    ) {
      enqueued += 1;
    }
  }
  if (enqueued > 0) {
    await steps.json(
      "claim",
      [200],
      send("POST", "/queues/rb-queue/claim", {
        body: { max: 1, visibilityTimeoutMs: 3_600_000 },
      }),
    );
    queue = { name: "rb-queue", items: enqueued };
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
      send("POST", "/changesets", {
        body: { writes: [{ key, value: `staged-${n}` }] },
        headers: { "idempotency-key": `rb-cs-${n}` },
      }),
    );
    if (staged === null) {
      continue;
    }
    const id = staged["id"] as string;
    let state = "pending";
    if (decide !== null) {
      const decided = await steps.json(
        `change set ${decide}`,
        [200],
        send("POST", `/admin/changesets/${id}/${decide}`, { body: {} }),
      );
      state = decide === "approve" ? "applied" : "rejected";
      expect(
        (decided?.["changeset"] as Json | undefined)?.["state"] ?? state,
      ).toBe(state);
      if (decide === "approve") {
        kv[key] = `staged-${n}`;
      }
    }
    changesets[id] = { state, token: env.API_TOKEN };
  }

  // A key schema, and the search index of a prefix.
  await steps.json(
    "schema",
    [200],
    send("PUT", "/admin/schemas/rb-json%2F", { body: { type: "object" } }),
  );
  await put("rb-json/doc", '{"a":1}');
  let search: Manifest["search"] = null;
  if (
    (await steps.json(
      "search on",
      [200],
      send("PUT", "/admin/search/rb-doc", { body: {} }),
    )) !== null
  ) {
    const keys = ["rb-doc/a", "rb-doc/b"];
    await put("rb-doc/a", "the quick brown fox");
    await put("rb-doc/b", "a quick blue hare");
    search = { prefix: "rb-doc/", keys };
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
    search,
    skipped: steps.skipped,
  };
}

/** Reads back everything the manifest lists, as the release now serving. */
export async function verify(manifest: Manifest): Promise<string[]> {
  const steps = new Steps(true);
  for (const [key, value] of Object.entries(manifest.kv)) {
    const answer = await send("GET", `/kv/${encodeURIComponent(key)}`);
    if (value === null) {
      expect(answer.status, key).toBe(404);
      await answer.body?.cancel();
    } else {
      expect(answer.status, key).toBe(200);
      expect(await answer.text(), key).toBe(
        key === manifest.large?.key ? LARGE_VALUE : value,
      );
    }
  }
  for (const [account, balance] of Object.entries(manifest.accounts)) {
    const answer = await steps.json(
      `account ${account}`,
      [200],
      send("GET", `/ledger/accounts/${account}`),
    );
    if (answer !== null) {
      expect(answer["balance"], account).toBe(balance);
    }
  }
  for (const [name, token] of Object.entries(manifest.clients)) {
    const who = await steps.json(
      `whoami ${name}`,
      [200],
      send("GET", "/whoami", { token }),
    );
    if (who !== null) {
      expect(who["client"] ?? who["name"], name).toBe(name);
    }
  }
  // A release without the kill switch (no route to a client's activity)
  // cannot enforce a suspension it does not know of: skipped there.
  const killSwitch =
    manifest.suspended !== null &&
    !(await noSuchRoute(
      await send("GET", `/admin/clients/${manifest.suspended}/activity`),
    ));
  if (manifest.suspended !== null && !killSwitch) {
    steps.skipped.push("suspension");
  }
  if (manifest.suspended !== null && killSwitch) {
    const token = manifest.clients[manifest.suspended] ?? "";
    const refused = await send("PUT", "/kv/rb%2Frefused", {
      token,
      body: "no",
    });
    expect(refused.status, "a suspended client's write").toBe(403);
    await refused.body?.cancel();
  }
  if (manifest.minted !== null) {
    await steps.json(
      "minted whoami",
      [200],
      send("GET", "/whoami", { token: manifest.minted }),
    );
  }
  if (manifest.lease !== null) {
    const lease = await steps.json(
      "lease",
      [200],
      send("GET", `/leases/${manifest.lease.name}`),
    );
    if (lease !== null) {
      expect(JSON.stringify(lease)).toContain(manifest.lease.holder);
    }
  }
  if (manifest.queue !== null) {
    await steps.json(
      "queue",
      [200],
      send("GET", `/queues/${manifest.queue.name}`),
    );
  }
  for (const [id, { state, token }] of Object.entries(manifest.changesets)) {
    const answer = await steps.json(
      `change set ${id}`,
      [200],
      send("GET", `/changesets/${id}`, { token }),
    );
    if (answer !== null) {
      expect(answer["state"] ?? answer["status"], id).toBe(state);
    }
  }
  if (manifest.approvals.length > 0) {
    const listed = await steps.json(
      "approvals",
      [200],
      send("GET", "/admin/approvals"),
    );
    if (listed !== null) {
      const ids = JSON.stringify(listed);
      for (const id of manifest.approvals) {
        expect(ids).toContain(id);
      }
    }
  }
  if (manifest.search !== null) {
    const found = await steps.json(
      "search",
      [200],
      send("POST", "/search", {
        body: { query: "quick", prefix: manifest.search.prefix },
      }),
    );
    if (found !== null) {
      const keys = (found["results"] as { key: string }[]).map((r) => r.key);
      expect([...keys].sort()).toEqual([...manifest.search.keys].sort());
    }
  }
  await audit();
  return steps.skipped;
}

/** The operator's audit of the whole cluster finds nothing wrong. */
export async function audit(): Promise<void> {
  const answer = await send("GET", "/admin/audit?deep=true");
  const text = await answer.text();
  expect(answer.status, text).toBe(200);
  const body = JSON.parse(text) as Json;
  expect(body["ok"] ?? body["healthy"] ?? true, text).toBe(true);
}

/**
 * Writes on every path, as traffic would after a deploy: new keys and
 * updates, deletes, both kinds of commit, transfers, a client's budgeted
 * write, the lease and the queue, an approval of the pending change set
 * and transfer. Updates the manifest's expectations.
 */
export async function exercise(manifest: Manifest): Promise<Manifest> {
  const steps = new Steps(true);
  const kv = { ...manifest.kv };
  for (let i = 0; i < 24; i += 2) {
    const key = `rb/key-${i}`;
    const done = await steps.run(
      "update",
      [200, 201],
      send("PUT", `/kv/${encodeURIComponent(key)}`, { body: `v3-${i}` }),
    );
    await done?.body?.cancel();
    kv[key] = `v3-${i}`;
  }
  const removed = await steps.run(
    "delete",
    [204],
    send("DELETE", "/kv/rb%2Fkey-1"),
  );
  await removed?.body?.cancel();
  kv["rb/key-1"] = null;
  await steps.json(
    "commit, one slot, again",
    [200],
    send("POST", "/transactions/commit", {
      body: { reads: [], writes: [{ key: "{rb:t}:a", value: "ta2" }] },
      headers: { "idempotency-key": "rb-txn-one-2" },
    }),
  );
  kv["{rb:t}:a"] = "ta2";
  await steps.json(
    "commit, many slots, again",
    [200],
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
  );
  kv["rb/x-0"] = "x0b";
  kv["rb/x-3"] = "x3";
  const accounts = { ...manifest.accounts };
  for (let i = 0; i < 5; i++) {
    const answer = await steps.json(
      "transfer again",
      [201],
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
      accounts[`rb-user-${i + 1}`] = (accounts[`rb-user-${i + 1}`] ?? 0) - 1;
      accounts[`rb-user-${i}`] = (accounts[`rb-user-${i}`] ?? 0) + 1;
    }
  }
  // A replayed transfer moves nothing again.
  await steps.json(
    "replay",
    [200, 201],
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
    const done = await steps.run(
      `write by ${name}`,
      [200, 201],
      send("PUT", `/kv/${encodeURIComponent(key)}`, { token, body: "after" }),
    );
    await done?.body?.cancel();
    kv[key] = "after";
  }
  if (manifest.lease !== null) {
    await steps.json(
      "lease again",
      [200, 409],
      send("POST", `/leases/${manifest.lease.name}/acquire`, {
        body: { holder: "other", ttlMs: 1_000 },
      }),
    );
  }
  if (manifest.queue !== null) {
    await steps.json(
      "claim again",
      [200],
      send("POST", `/queues/${manifest.queue.name}/claim`, {
        body: { max: 1 },
      }),
    );
  }
  for (const [id, entry] of Object.entries(manifest.changesets)) {
    if (entry.state !== "pending") {
      continue;
    }
    const decided = await steps.json(
      "approve the pending change set",
      [200],
      send("POST", `/admin/changesets/${id}/approve`, { body: {} }),
    );
    if (decided !== null) {
      const view = await steps.json(
        "change set after",
        [200],
        send("GET", `/changesets/${id}`, { token: entry.token }),
      );
      for (const write of (view?.["writes"] ?? []) as {
        key: string;
        value: string;
      }[]) {
        kv[write.key] = write.value;
      }
    }
  }
  for (const id of manifest.approvals) {
    const decided = await steps.json(
      "approve the held transfer",
      [200],
      send("POST", `/admin/approvals/${id}/approve`),
    );
    if (decided !== null) {
      accounts["rb-user-5"] = (accounts["rb-user-5"] ?? 0) - 60;
      accounts["rb-user-0"] = (accounts["rb-user-0"] ?? 0) + 60;
    }
  }
  const changesets = Object.fromEntries(
    Object.entries(manifest.changesets).map(([id, entry]) => [
      id,
      { ...entry, state: entry.state === "pending" ? "applied" : entry.state },
    ]),
  );
  return {
    ...manifest,
    kv,
    accounts,
    changesets,
    approvals: [],
    skipped: [...manifest.skipped, ...steps.skipped],
  };
}

/**
 * Runs the alarm of every object there is, due now, whether or not one
 * is set: an alarm must cope with whatever storage it finds.
 */
export async function runEveryAlarm(): Promise<void> {
  for (const binding of OBJECT_BINDINGS) {
    const ns = (env as unknown as Record<string, DurableObjectNamespace>)[
      binding
    ] as DurableObjectNamespace;
    for (const id of await listDurableObjectIds(ns)) {
      const stub = ns.get(id);
      await runInDurableObject(stub, async (_instance, state) => {
        if ((await state.storage.getAlarm()) === null) {
          // semguard: -tests-inject-time -- an alarm due now, by the runtime's clock; this file runs in the other release's tree too, which may have no test/support/clock.ts
          await state.storage.setAlarm(Date.now());
        }
      });
      await runDurableObjectAlarm(stub);
    }
  }
}
