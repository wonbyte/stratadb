/**
 * Branches through the Worker (src/routes/branches.ts, src/kv/branches.ts,
 * src/shard/branch-rpcs.ts): a branch reads its own writes and the live
 * base for every other key, writes nothing to the base, becomes a change
 * set that an operator approves (applied only if no key moved since the
 * branch wrote it), and is owned by its client, within its scope, under
 * its gate, bounded, and dropped when its slot leaves the shard.
 * specs/branches.spock models isolation and the merge.
 */
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import worker from "../../src/index";
import type { Result } from "../../src/core/errors";
import {
  MAX_BRANCH_KEYS,
  MAX_BRANCHES_PER_CLIENT,
  EXPIRES_AT_SQL,
  nextBranchExpiry,
  PROPOSING_GRACE_MS,
  sweepBranches,
} from "../../src/kv/branches";
import { slotOf } from "../../src/slots/partition";
import { purgeRange, purgeSlot, rangeOf } from "../../src/shard/slot-data";
import { clearClientCache } from "../../src/worker/clients";
import {
  clearSuspensionCache,
  rememberFreeForTests,
} from "../../src/worker/gate";
import { clearSchemaCache } from "../../src/worker/schemas";
import { shardStub } from "../support/cluster";
import {
  asRecordBeforeIds,
  createdAgainInSameMillisecond,
  createdAgainLater,
  storedRecord,
} from "../support/client-records";
import {
  call,
  callAnonymous,
  callJson,
  freshShard,
  initialOwner,
  moveSlot,
  seededRandom,
  unassignedShard,
  unique,
  type ErrorBody,
} from "../support/helpers";
import {
  HistoryRecorder,
  isLinearizable,
  type Operation,
} from "../support/linearizability";

afterEach(() => {
  clearClientCache();
  clearSuspensionCache();
  clearSchemaCache();
});

/** A key's path through a branch. */
const onBranch = (branch: string, path: string): string =>
  `/branches/${encodeURIComponent(branch)}${path}`;

interface Branch {
  id: string;
  prefix: string;
  status: string;
  expiresAt: number;
  keys: number;
  changeset: string | null;
}

interface Client {
  readonly name: string;
  readonly token: string;
}

async function createClient(
  scope?: unknown,
  policy?: unknown,
): Promise<Client> {
  const name = unique("br").toLowerCase().slice(0, 32);
  const response = await callJson("POST", "/admin/clients", {
    name,
    scope,
    policy,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return { name, token: (await response.json<{ token: string }>()).token };
}

function as(
  token: string | null,
  method: string,
  path: string,
  body?: string | object,
  headers: Record<string, string> = {},
): Promise<Response> {
  const init: RequestInit = {
    method,
    headers: {
      ...(typeof body === "object"
        ? { "content-type": "application/json" }
        : {}),
      ...headers,
    },
    ...(body === undefined
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  };
  return token === null
    ? call(path, init)
    : callAnonymous(path, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.headers as Record<string, string>),
        },
      });
}

const kvPath = (key: string): string => `/kv/${encodeURIComponent(key)}`;

async function makeBranch(
  prefix: string,
  token: string | null = null,
  ttlSeconds?: number,
): Promise<Branch> {
  const response = await as(token, "POST", "/branches", {
    prefix,
    ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json<Branch>();
}

async function basePut(key: string, value: string): Promise<number> {
  const response = await call(kvPath(key), { method: "PUT", body: value });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return (await response.json<{ version: number }>()).version;
}

async function baseValue(key: string): Promise<string | null> {
  const response = await call(kvPath(key));
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  expect(response.status).toBe(200);
  return response.text();
}

function branchPut(
  branch: string,
  key: string,
  value: string,
  token: string | null = null,
  headers: Record<string, string> = {},
): Promise<Response> {
  return as(token, "PUT", onBranch(branch, kvPath(key)), value, headers);
}

async function branchPutOk(
  branch: string,
  key: string,
  value: string,
): Promise<{ outcome: string; version: number }> {
  const response = await branchPut(branch, key, value);
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  return response.json();
}

function branchGet(
  branch: string,
  key: string,
  token: string | null = null,
): Promise<Response> {
  return as(token, "GET", onBranch(branch, kvPath(key)));
}

async function errorOf(response: Response): Promise<ErrorBody> {
  expect(response.status).toBeGreaterThanOrEqual(400);
  return response.json<ErrorBody>();
}

function propose(
  branch: Branch,
  key = unique("prop"),
  token: string | null = null,
): Promise<Response> {
  return as(
    token,
    "POST",
    `/branches/${branch.id}/changeset?prefix=${encodeURIComponent(branch.prefix)}`,
    {},
    { "idempotency-key": key },
  );
}

async function approve(id: string): Promise<{ status: string }> {
  const response = await callJson(
    "POST",
    `/admin/changesets/${id}/approve`,
    {},
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json<{ changeset: { status: string } }>()).changeset;
}

/**
 * A Worker whose coordinators' proposeChangeset runs through `around`:
 * to fail it, or to act between the staging and the branch's marking.
 */
function workerAround(
  around: (propose: () => Promise<unknown>) => Promise<unknown>,
): (path: string, init?: RequestInit) => Promise<Response> {
  const coordinators = new Proxy(env.COORDINATOR, {
    get(target, property) {
      if (property !== "getByName") {
        return Reflect.get(target, property) as unknown;
      }
      return (name: string) => {
        const stub = target.getByName(name);
        return new Proxy(stub, {
          get(inner, method) {
            if (typeof method !== "string") {
              return Reflect.get(inner, method) as unknown;
            }
            const invoke = (...args: unknown[]): Promise<unknown> =>
              (
                inner as unknown as Record<
                  string,
                  (...rest: unknown[]) => Promise<unknown>
                >
              )[method]?.(...args) ?? Promise.reject(new TypeError(method));
            return method === "proposeChangeset"
              ? (...args: unknown[]) => around(() => invoke(...args))
              : invoke;
          },
        });
      };
    },
  });
  const hooked: Cloudflare.Env = { ...env, COORDINATOR: coordinators };
  return (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${env.API_TOKEN}`);
    const request = new Request(`https://stratadb.test${path}`, {
      ...init,
      headers,
    }) as Parameters<typeof worker.fetch>[0];
    return worker.fetch(request, hooked, createExecutionContext());
  };
}

function proposeThrough(
  send: (path: string, init?: RequestInit) => Promise<Response>,
  branch: Branch,
  key: string,
): Promise<Response> {
  return send(
    `/branches/${branch.id}/changeset?prefix=${encodeURIComponent(branch.prefix)}`,
    {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json", "idempotency-key": key },
    },
  );
}

describe("making a branch", () => {
  it("answers the same branch to a request sent again with its Idempotency-Key", async () => {
    const prefix = `{${unique("again")}}:`;
    const key = unique("make");
    const make = (body: object, idempotencyKey?: string) =>
      as(
        null,
        "POST",
        "/branches",
        body,
        idempotencyKey === undefined
          ? {}
          : { "idempotency-key": idempotencyKey },
      );
    const first = await make({ prefix }, key);
    expect(first.status, await first.clone().text()).toBe(201);
    const made = await first.json<Branch>();
    // The connection dropped; the client sends it again: the same branch.
    const again = await make({ prefix }, key);
    expect(again.status, await again.clone().text()).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect((await again.json<Branch>()).id).toBe(made.id);
    // Asked again with the time to live given explicitly as the default
    // it was made with: the same request.
    const explicit = await make({ prefix, ttlSeconds: 24 * 60 * 60 }, key);
    expect(explicit.status, await explicit.clone().text()).toBe(200);
    // Without a key, each request makes a branch of its own.
    const one = await make({ prefix });
    const two = await make({ prefix });
    expect(one.status).toBe(201);
    expect(two.status).toBe(201);
    expect((await one.json<Branch>()).id).not.toBe(
      (await two.json<Branch>()).id,
    );
    // A malformed or reserved key is refused.
    expect((await errorOf(await make({ prefix }, "auto:x"))).error).toBe(
      "invalid_request",
    );
  });
});

describe("an Idempotency-Key used again", () => {
  function make(body: object, idempotencyKey: string): Promise<Response> {
    return as(null, "POST", "/branches", body, {
      "idempotency-key": idempotencyKey,
    });
  }

  it("on another request (another prefix of the shard, or ttlSeconds) is refused, making nothing", async () => {
    const tag = unique("fp");
    const key = unique("make");
    const first = await make({ prefix: `{${tag}}:a:` }, key);
    expect(first.status, await first.clone().text()).toBe(201);
    const made = await first.json<Branch>();
    for (const body of [
      { prefix: `{${tag}}:b:` },
      { prefix: `{${tag}}:a:`, ttlSeconds: 600 },
    ]) {
      // semguard: -typescript/no-await-in-loop -- one request after another, each refused
      const refused = await make(body, key);
      expect(refused.status, JSON.stringify(body)).toBe(409);
      // semguard: -typescript/no-await-in-loop -- as above
      expect((await errorOf(refused)).error).toBe("idempotency_conflict");
    }
    // The first request's branch is still the one its key answers.
    const again = await make({ prefix: `{${tag}}:a:` }, key);
    expect(again.status).toBe(200);
    expect((await again.json<Branch>()).id).toBe(made.id);
  });

  it("after its branch was discarded is refused, never taken for a new branch", async () => {
    const prefix = `{${unique("gone")}}:`;
    const key = unique("make");
    const first = await make({ prefix }, key);
    expect(first.status, await first.clone().text()).toBe(201);
    const made = await first.json<Branch>();
    const discarded = await as(
      null,
      "DELETE",
      `/branches/${made.id}?prefix=${encodeURIComponent(prefix)}`,
    );
    expect(discarded.status, await discarded.clone().text()).toBeLessThan(300);
    await discarded.body?.cancel();
    const reused = await make({ prefix }, key);
    expect(reused.status).toBe(409);
    const body = await errorOf(reused);
    expect(body.error).toBe("idempotency_conflict");
    expect(body.reason).toContain("is gone");
    // Nothing answers under the old id: no new branch took it.
    const old = await as(
      null,
      "GET",
      `/branches/${made.id}?prefix=${encodeURIComponent(prefix)}`,
    );
    expect(old.status).toBe(404);
    await old.body?.cancel();
    // A new key makes a branch with an id of its own.
    const fresh = await make({ prefix }, unique("make"));
    expect(fresh.status).toBe(201);
    expect((await fresh.json<Branch>()).id).not.toBe(made.id);
  });
});

describe("reading and writing a branch", () => {
  it("reads its own writes, falls through to the base, and writes nothing there", async () => {
    const tag = unique("rw");
    const prefix = `{${tag}}:`;
    await basePut(`${prefix}a`, "base-a");
    await basePut(`${prefix}b`, "base-b");
    await basePut(`${prefix}c`, "base-c");
    const branch = await makeBranch(prefix);
    expect(branch).toMatchObject({ prefix, status: "open", keys: 0 });

    expect((await branchPutOk(branch.id, `${prefix}a`, "mine-a")).outcome).toBe(
      "updated",
    );
    expect((await branchPutOk(branch.id, `${prefix}d`, "mine-d")).outcome).toBe(
      "created",
    );
    const removed = await as(
      null,
      "DELETE",
      onBranch(branch.id, kvPath(`${prefix}b`)),
    );
    expect(await removed.json()).toMatchObject({ outcome: "deleted" });

    // Through the branch: its writes, and the base for the rest.
    const a = await branchGet(branch.id, `${prefix}a`);
    expect(await a.text()).toBe("mine-a");
    expect(a.headers.get("x-stratadb-branched")).toBe("true");
    expect(a.headers.get("x-stratadb-cache")).toBe("bypass");
    const c = await branchGet(branch.id, `${prefix}c`);
    expect(await c.text()).toBe("base-c");
    expect(c.headers.get("x-stratadb-branched")).toBe("false");
    expect((await branchGet(branch.id, `${prefix}b`)).status).toBe(404);

    // The base is untouched.
    expect(await baseValue(`${prefix}a`)).toBe("base-a");
    expect(await baseValue(`${prefix}b`)).toBe("base-b");
    expect(await baseValue(`${prefix}d`)).toBeNull();

    // A base write lands for keys the branch has not written.
    await basePut(`${prefix}c`, "base-c2");
    expect(await (await branchGet(branch.id, `${prefix}c`)).text()).toBe(
      "base-c2",
    );

    // A listing merges both in key order, pages included.
    const listed = await as(
      null,
      "GET",
      onBranch(branch.id, `/kv?prefix=${encodeURIComponent(prefix)}&limit=2`),
    );
    const first = await listed.json<{
      items: { key: string; value: string; branched?: boolean }[];
      next: string | null;
    }>();
    expect(first.items.map((item) => [item.key, item.value])).toEqual([
      [`${prefix}a`, "mine-a"],
      [`${prefix}c`, "base-c2"],
    ]);
    expect(first.items[0]?.branched).toBe(true);
    const rest = await as(
      null,
      "GET",
      onBranch(
        branch.id,
        `/kv?prefix=${encodeURIComponent(prefix)}&limit=2&after=${encodeURIComponent(first.next ?? "")}`,
      ),
    );
    const second = await rest.json<{
      items: { key: string; value: string }[];
      next: string | null;
    }>();
    expect(second.items.map((item) => item.key)).toEqual([`${prefix}d`]);
    expect(second.next).toBeNull();

    // A batch read through the branch.
    const batch = await as(null, "POST", onBranch(branch.id, "/batch/get"), {
      keys: [`${prefix}a`, `${prefix}b`, `${prefix}c`],
    });
    const read = await batch.json<{ items: { value: string | null }[] }>();
    expect(read.items.map((item) => item.value)).toEqual([
      "mine-a",
      null,
      "base-c2",
    ]);
  });

  it("checks conditions against what the branch reads, and replays a retried write", async () => {
    const prefix = `{${unique("cond")}}:`;
    const key = `${prefix}k`;
    const base = await basePut(key, "v1");
    const branch = await makeBranch(prefix);
    // Untouched: the condition is the base's version.
    expect(
      (
        await branchPut(branch.id, key, "x", null, {
          "if-match": `"${base + 1}"`,
        })
      ).status,
    ).toBe(412);
    const first = await branchPut(branch.id, key, "x", null, {
      "if-match": `"${base}"`,
      "idempotency-key": "same",
    });
    expect(first.status).toBe(200);
    const { version } = await first.json<{ version: number }>();
    // A branch's own version has its own ETag form, never the base's.
    expect(first.headers.get("etag")).toBe(`"b${version}"`);
    const again = await branchPut(branch.id, key, "x", null, {
      "if-match": `"${base}"`,
      "idempotency-key": "same",
    });
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    const other = await branchPut(branch.id, key, "y", null, {
      "idempotency-key": "same",
    });
    expect((await errorOf(other)).error).toBe("idempotency_conflict");
    // Written: "b<n>" is the branch's own version.
    expect(
      (
        await branchPut(branch.id, key, "z", null, {
          "if-match": `"b${version}"`,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await branchPut(branch.id, key, "stale", null, {
          "if-match": `"b${version}"`,
        })
      ).status,
    ).toBe(412);
    expect(
      (await branchPut(branch.id, key, "w", null, { "if-none-match": "*" }))
        .status,
    ).toBe(412);
  });

  it("keeps the base version a key was first branched over until a rebase", async () => {
    const prefix = `{${unique("keep")}}:`;
    const key = `${prefix}k`;
    const first = await basePut(key, "v1");
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    const theirs = await basePut(key, "theirs");
    // Rewriting the key on the branch does not hide the base write.
    await branchPutOk(branch.id, key, "mine, rewritten");
    const diff = await call(
      `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`,
    );
    expect(
      (
        await diff.json<{
          diff: { version: number; baseChanged?: boolean; now?: number }[];
        }>()
      ).diff[0],
    ).toMatchObject({ version: first, baseChanged: true, now: theirs });
    const refused = await propose(branch);
    expect((await errorOf(refused)).error).toBe("transaction_conflict");
    expect(await baseValue(key)).toBe("theirs");
    // A rebase names the base version it was made over: a stale one fails.
    const stale = await branchPut(branch.id, key, "x", null, {
      "if-match": `"${first}"`,
    });
    expect((await errorOf(stale)).error).toBe("precondition_failed");
    const rebased = await branchPut(branch.id, key, "mine, rebased", null, {
      "if-match": `"${theirs}"`,
    });
    expect(rebased.status, await rebased.clone().text()).toBe(200);
    const proposal = await propose(branch);
    expect(proposal.status, await proposal.clone().text()).toBe(201);
    const { id } = await proposal.json<{ id: string }>();
    expect((await approve(id)).status).toBe("applied");
    expect(await baseValue(key)).toBe("mine, rebased");
  });

  it("tags a branch's versions apart from the base's", async () => {
    const prefix = `{${unique("tag")}}:`;
    const key = `${prefix}k`;
    const base = await basePut(key, "base");
    const branch = await makeBranch(prefix);
    // Not yet written: the base's value, with the base's ETag.
    const through = await branchGet(branch.id, key);
    expect(through.headers.get("etag")).toBe(`"${base}"`);
    expect(through.headers.get("cache-control")).toBe("private, no-store");
    await through.body?.cancel();
    const { version } = await branchPutOk(branch.id, key, "mine");
    const read = await branchGet(branch.id, key);
    expect(read.headers.get("etag")).toBe(`"b${version}"`);
    expect(read.headers.get("cache-control")).toBe("private, no-store");
    await read.body?.cancel();
    // A base ETag of the same number is not the branch's version.
    const asBase = await as(
      null,
      "GET",
      onBranch(branch.id, kvPath(key)),
      undefined,
      {
        "if-none-match": `"${version}"`,
      },
    );
    expect(asBase.status).toBe(200);
    expect(await asBase.text()).toBe("mine");
    const same = await as(
      null,
      "GET",
      onBranch(branch.id, kvPath(key)),
      undefined,
      {
        "if-none-match": `"b${version}"`,
      },
    );
    expect(same.status).toBe(304);
    // Nor does a branch's ETag pass for a base version on the base.
    const onBase = await call(kvPath(key), {
      method: "PUT",
      body: "x",
      headers: { "if-match": `"b${version}"` },
    });
    expect((await errorOf(onBase)).error).toBe("invalid_request");
    // The base's own read is unchanged, and its ETag is the base's.
    const plain = await call(kvPath(key));
    expect(plain.headers.get("etag")).toBe(`"${base}"`);
    expect(await plain.text()).toBe("base");
  });

  it("refuses the branch header on every route, writing nothing", async () => {
    const prefix = `{${unique("hdr")}}:`;
    const key = `${prefix}k`;
    await basePut(key, "base");
    const branch = await makeBranch(prefix);
    const headers = { "x-stratadb-branch": branch.id };
    for (const [method, path, body] of [
      ["PUT", kvPath(key), "through the header"],
      ["DELETE", kvPath(key), undefined],
      ["GET", kvPath(key), undefined],
      ["GET", `/kv?prefix=${encodeURIComponent(prefix)}`, undefined],
      ["POST", "/batch/get", { keys: [key] }],
      ["POST", "/transactions/commit", { writes: [] }],
      ["POST", "/kv-undo", {}],
      ["GET", `/kv-changes?prefix=${encodeURIComponent(prefix)}`, undefined],
      ["PUT", "/ledger/accounts/x", {}],
      ["POST", "/changesets", { writes: [] }],
      ["POST", "/search", { query: "x" }],
      ["PUT", onBranch(branch.id, kvPath(key)), "both"],
    ] as const) {
      const response = await as(null, method, path, body, headers);
      expect(response.status, `${method} ${path}`).toBe(400);
      expect((await response.json<ErrorBody>()).error).toBe("invalid_request");
    }
    // Neither the base nor the branch was written.
    expect(await baseValue(key)).toBe("base");
    expect(
      (await branchGet(branch.id, key)).headers.get("x-stratadb-branched"),
    ).toBe("false");
  });

  it("serves only the key-value routes under a branch", async () => {
    const prefix = `{${unique("no")}}:`;
    const branch = await makeBranch(prefix);
    for (const [method, path] of [
      ["POST", onBranch(branch.id, "/transactions/commit")],
      ["POST", onBranch(branch.id, "/kv")],
      ["GET", onBranch(branch.id, "/batch/get")],
      ["GET", onBranch(branch.id, "/kv-changes")],
      ["GET", onBranch(branch.id, "/ledger/accounts/x")],
    ] as const) {
      const response = await as(
        null,
        method,
        path,
        method === "POST" ? {} : undefined,
      );
      expect([404, 405], `${method} ${path}`).toContain(response.status);
      await response.body?.cancel();
    }
    // A key outside the branch's prefix: refused by the branch's shard,
    // or not found on another, which holds no such branch.
    const outside = await branchPut(branch.id, `{${unique("other")}}:k`, "v");
    expect(["invalid_request", "branch_not_found"]).toContain(
      (await errorOf(outside)).error,
    );
    // No dry run, no snapshot, no binary or large value.
    const dry = await branchPut(branch.id, `${prefix}k`, "v", null, {
      "x-stratadb-dry-run": "true",
    });
    expect((await errorOf(dry)).error).toBe("invalid_request");
    const snap = await as(
      null,
      "GET",
      onBranch(branch.id, `${kvPath(`${prefix}k`)}?snapshot=1`),
    );
    expect(snap.status).toBe(400);
    await snap.body?.cancel();
    const large = await branchPut(
      branch.id,
      `${prefix}big`,
      "x".repeat(70_000),
    );
    expect(large.status).toBe(413);
    await large.body?.cancel();
    // A malformed or unknown id.
    const bad = await branchGet("nope", `${prefix}k`);
    expect((await errorOf(bad)).error).toBe("branch_not_found");
    const unknown = await branchGet(`br_${"0".repeat(24)}`, `${prefix}k`);
    expect((await errorOf(unknown)).error).toBe("branch_not_found");
    // A prefix without a hash tag.
    const untagged = await callJson("POST", "/branches", { prefix: "plain:" });
    expect((await errorOf(untagged)).error).toBe("invalid_request");
  });
});

describe("proposing a branch", () => {
  it("becomes a change set; approved, its writes land as one commit", async () => {
    const prefix = `{${unique("pr")}}:`;
    await basePut(`${prefix}keep`, "old");
    await basePut(`${prefix}gone`, "bye");
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, `${prefix}keep`, "new");
    await branchPutOk(branch.id, `${prefix}fresh`, "hello");
    await as(null, "DELETE", onBranch(branch.id, kvPath(`${prefix}gone`)));
    // A delete of a key the base never had changes nothing: left out.
    await as(null, "DELETE", onBranch(branch.id, kvPath(`${prefix}never`)));

    const diff = await call(
      `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`,
    );
    const shown = await diff.json<{
      status: string;
      keys: number;
      diff: { key: string; change: string }[];
    }>();
    expect(shown.keys).toBe(4);
    expect(
      Object.fromEntries(shown.diff.map((entry) => [entry.key, entry.change])),
    ).toEqual({
      [`${prefix}keep`]: "updated",
      [`${prefix}fresh`]: "created",
      [`${prefix}gone`]: "deleted",
      [`${prefix}never`]: "none",
    });

    const proposal = await propose(branch, "p1");
    expect(proposal.status, await proposal.clone().text()).toBe(201);
    const changeset = await proposal.json<{
      id: string;
      status: string;
      diff: { key: string }[];
      branch: Branch;
    }>();
    expect(changeset.status).toBe("pending");
    expect(changeset.diff).toHaveLength(3);
    expect(changeset.branch).toMatchObject({
      status: "proposed",
      changeset: changeset.id,
      keys: 0,
    });
    // Nothing on the base yet; the branch takes no more writes.
    expect(await baseValue(`${prefix}keep`)).toBe("old");
    expect(
      (await errorOf(await branchPut(branch.id, `${prefix}keep`, "more")))
        .error,
    ).toBe("branch_closed");
    // The same proposal again answers the same change set.
    const again = await propose(branch, "p1");
    expect(again.status).toBe(200);
    expect((await again.json<{ id: string }>()).id).toBe(changeset.id);
    // Another proposal of it is refused.
    expect((await errorOf(await propose(branch, "p2"))).error).toBe(
      "branch_closed",
    );

    expect((await approve(changeset.id)).status).toBe("applied");
    expect(await baseValue(`${prefix}keep`)).toBe("new");
    expect(await baseValue(`${prefix}fresh`)).toBe("hello");
    expect(await baseValue(`${prefix}gone`)).toBeNull();
  });

  it("refuses a proposal over a base write made since, and opens the branch again", async () => {
    const prefix = `{${unique("cf")}}:`;
    const key = `${prefix}k`;
    await basePut(key, "v1");
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    const now = await basePut(key, "theirs");
    const refused = await propose(branch);
    const body = await refused.json<
      ErrorBody & { changed: { key: string; now: number }[] }
    >();
    expect(refused.status).toBe(409);
    expect(body.error).toBe("transaction_conflict");
    expect(body.changed).toEqual([expect.objectContaining({ key, now })]);
    // The diff says so too.
    const diff = await call(
      `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`,
    );
    expect(
      (await diff.json<{ diff: { baseChanged?: boolean; now?: number }[] }>())
        .diff[0],
    ).toMatchObject({ baseChanged: true, now });
    // Open again. Writing the key once more keeps the base version the
    // branch first saw; an If-Match of the base's version now rebases it.
    await branchPutOk(branch.id, key, "mine, again");
    expect((await errorOf(await propose(branch))).error).toBe(
      "transaction_conflict",
    );
    const rebased = await branchPut(branch.id, key, "mine, over theirs", null, {
      "if-match": `"${now}"`,
    });
    expect(rebased.status, await rebased.clone().text()).toBe(200);
    const proposal = await propose(branch);
    expect(proposal.status).toBe(201);
    const { id } = await proposal.json<{ id: string }>();
    expect((await approve(id)).status).toBe("applied");
    expect(await baseValue(key)).toBe("mine, over theirs");
  });

  it("never overwrites a base write that lands after the proposal", async () => {
    const prefix = `{${unique("late")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    const proposal = await propose(branch);
    const { id } = await proposal.json<{ id: string }>();
    await basePut(key, "theirs");
    expect((await approve(id)).status).toBe("conflicted");
    expect(await baseValue(key)).toBe("theirs");
  });

  it("never applies over a base key written and deleted again after the proposal", async () => {
    const prefix = `{${unique("aba")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    const proposal = await propose(branch);
    const { id } = await proposal.json<{ id: string }>();
    await basePut(key, "theirs");
    const removed = await call(kvPath(key), { method: "DELETE" });
    expect(removed.status).toBeLessThan(300);
    await removed.body?.cancel();
    expect((await approve(id)).status).toBe("conflicted");
    expect(await baseValue(key)).toBeNull();
  });

  it("refuses a proposal over a base key created and deleted again since the branch wrote it, until a rebase", async () => {
    const prefix = `{${unique("preaba")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    // Branched over an absent key; then the base makes and drops it,
    // before the proposal: absent again, but not the base it saw.
    await branchPutOk(branch.id, key, "mine");
    await basePut(key, "theirs");
    const removed = await call(kvPath(key), { method: "DELETE" });
    expect(removed.status).toBeLessThan(300);
    await removed.body?.cancel();
    const refused = await propose(branch);
    expect(refused.status).toBe(409);
    const body = await refused.json<
      ErrorBody & { changed: { key: string; now: number | null }[] }
    >();
    expect(body.error).toBe("transaction_conflict");
    expect(body.changed).toEqual([{ key, branched: null, now: null }]);
    const diff = await call(
      `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`,
    );
    expect(
      (await diff.json<{ diff: { baseChanged?: boolean }[] }>()).diff[0],
    ).toMatchObject({ baseChanged: true, now: null });
    // Writing it again keeps what the branch first saw; deleting it on
    // the branch and writing it under If-None-Match rebases it onto the
    // base as it is now.
    await branchPutOk(branch.id, key, "mine, again");
    expect((await errorOf(await propose(branch))).error).toBe(
      "transaction_conflict",
    );
    const dropped = await as(null, "DELETE", onBranch(branch.id, kvPath(key)));
    expect(dropped.status, await dropped.clone().text()).toBeLessThan(300);
    await dropped.body?.cancel();
    const rebased = await branchPut(branch.id, key, "mine, rebased", null, {
      "if-none-match": "*",
    });
    expect(rebased.status, await rebased.clone().text()).toBe(201);
    const proposal = await propose(branch);
    expect(proposal.status, await proposal.clone().text()).toBe(201);
    const { id } = await proposal.json<{ id: string }>();
    expect((await approve(id)).status).toBe("applied");
    expect(await baseValue(key)).toBe("mine, rebased");
  });

  it("keeps a key it read absent held, so garbage collection cannot hide a write since", async () => {
    const prefix = `{${unique("held")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    const holds = await runInDurableObject(
      shardStub(initialOwner(key)),
      (_instance, state) =>
        state.storage.sql
          .exec<{
            since: number;
            until: number;
          }>("SELECT since, until FROM kv_absent_holds WHERE key = ?", key)
          .toArray(),
    );
    expect(holds).toHaveLength(1);
    expect(holds[0]?.until).toBeGreaterThanOrEqual(branch.expiresAt);
  });

  it("refuses an empty proposal and opens the branch again", async () => {
    const prefix = `{${unique("empty")}}:`;
    const branch = await makeBranch(prefix);
    expect((await errorOf(await propose(branch))).error).toBe(
      "invalid_request",
    );
    expect((await branchPut(branch.id, `${prefix}k`, "v")).status).toBe(201);
  });
});

describe("a branch being proposed", () => {
  it("stays closed after a refusal from the coordinator, and the same request finishes it", async () => {
    const prefix = `{${unique("held")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    // The coordinator staged the change set, and its answer was lost.
    const refusing = workerAround(async (propose): Promise<Result<never>> => {
      await propose();
      return { ok: false, error: { code: "unavailable", reason: "injected" } };
    });
    // The coordinator was asked: whatever it answered, the branch stays
    // closed (it may have staged), and takes no writes...
    const refused = await proposeThrough(refusing, branch, "held-1");
    expect(refused.status).toBeGreaterThanOrEqual(400);
    await refused.body?.cancel();
    const conflicting = workerAround(async (): Promise<Result<never>> => ({
      ok: false,
      error: { code: "idempotency_conflict", reason: "injected" },
    }));
    const again = await proposeThrough(conflicting, branch, "held-1");
    expect((await errorOf(again)).error).toBe("idempotency_conflict");
    expect(
      (await errorOf(await branchPut(branch.id, `${prefix}more`, "x"))).error,
    ).toBe("branch_closed");
    // ...is not discarded meanwhile, since a change set was staged...
    const discard = await call(
      `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`,
      { method: "DELETE" },
    );
    const closed = await errorOf(discard);
    expect(closed.error).toBe("branch_closed");
    expect(closed.reason).toContain("staged a change set");
    // ...and outlives its expiry by the grace period only.
    const shard = shardStub(initialOwner(prefix));
    const kept = await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      const early = sweepBranches(sql, branch.expiresAt + 1, 1_000);
      const row = sql
        .exec<{ state: string }>(
          "SELECT state FROM kv_branches WHERE id = ?",
          branch.id,
        )
        .toArray()[0];
      return { early, state: row?.state ?? null };
    });
    expect(kept.state).toBe("proposing");
    // The same request again finishes the proposal, and says that an
    // earlier attempt staged the change set.
    const finished = await propose(branch, "held-1");
    expect(finished.status, await finished.clone().text()).toBe(200);
    expect(finished.headers.get("idempotent-replayed")).toBe("true");
    const { id } = await finished.json<{ id: string }>();
    expect((await approve(id)).status).toBe("applied");
    expect(await baseValue(key)).toBe("mine");
    const late = await runInDurableObject(shard, (_instance, state) =>
      sweepBranches(
        state.storage.sql,
        branch.expiresAt + PROPOSING_GRACE_MS + 1,
        1_000,
      ),
    );
    expect(late).toBeGreaterThanOrEqual(1);
  });

  it("is discarded when its coordinator refused it and staged nothing", async () => {
    const prefix = `{${unique("stuck")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    // A refusal that would repeat for as long as the key is sent again.
    const conflicting = workerAround(async (): Promise<Result<never>> => ({
      ok: false,
      error: { code: "idempotency_conflict", reason: "injected" },
    }));
    const refused = await proposeThrough(conflicting, branch, "stuck-1");
    expect((await errorOf(refused)).error).toBe("idempotency_conflict");
    expect(
      (await errorOf(await branchPut(branch.id, `${prefix}more`, "x"))).error,
    ).toBe("branch_closed");
    const discard = await call(
      `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`,
      { method: "DELETE" },
    );
    expect(discard.status, await discard.clone().text()).toBe(200);
    expect(await discard.json()).toEqual({ id: branch.id, discarded: true });
    const rows = await runInDurableObject(
      shardStub(initialOwner(prefix)),
      (_instance, state) =>
        state.storage.sql
          .exec("SELECT 1 FROM kv_branches WHERE id = ?", branch.id)
          .toArray().length,
    );
    expect(rows).toBe(0);
    // The proposal sent again finds no branch, and stages nothing.
    const again = await propose(branch, "stuck-1");
    expect(again.status).toBe(404);
    await again.body?.cancel();
    expect(await baseValue(key)).toBe(null);
  });

  it("opens the branch again when its coordinator refused the proposal outright", async () => {
    const prefix = `{${unique("limit")}}:`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, `${prefix}k`, "mine");
    // Too many change sets wait for review: nothing was staged.
    const full = workerAround(async (): Promise<Result<never>> => ({
      ok: false,
      error: { code: "rate_limited", reason: "injected" },
    }));
    const refused = await proposeThrough(full, branch, "limit-1");
    expect((await errorOf(refused)).error).toBe("rate_limited");
    // Review: it stayed closed (branch_closed) until it expired.
    await branchPutOk(branch.id, `${prefix}more`, "x");
    const proposed = await propose(branch, "limit-1");
    expect(proposed.status, await proposed.clone().text()).toBe(201);
    await proposed.body?.cancel();
  });

  it("is discarded when the client's key staged an unrelated change set", async () => {
    const prefix = `{${unique("reuse")}}:`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, `${prefix}k`, "mine");
    const key = unique("reuse-key");
    // The same Idempotency-Key, used first for a change set of its own.
    const direct = await callJson(
      "POST",
      "/changesets",
      { writes: [{ key: `{${unique("other")}}:k`, value: "v" }] },
      { "idempotency-key": key },
    );
    expect(direct.status, await direct.clone().text()).toBe(201);
    await direct.body?.cancel();
    const refused = await propose(branch, key);
    expect((await errorOf(refused)).error).toBe("idempotency_conflict");
    // Review: refused as "a change set staged under the key", which a
    // proposal sent again could never follow.
    const discard = await call(
      `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`,
      { method: "DELETE" },
    );
    expect(discard.status, await discard.clone().text()).toBe(200);
    expect(await discard.json()).toEqual({ id: branch.id, discarded: true });
  });

  it("refuses a proposal still in flight once a discard has answered", async () => {
    const prefix = `{${unique("racing")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    let discarded: unknown = null;
    // Frozen and planned, the proposal is about to stage when the agent
    // discards the branch (nothing is staged yet, so it may go).
    const racing = workerAround(async (propose) => {
      const discard = await call(
        `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`,
        { method: "DELETE" },
      );
      expect(discard.status, await discard.clone().text()).toBe(200);
      discarded = await discard.json();
      return propose();
    });
    const response = await proposeThrough(racing, branch, "racing-1");
    expect(discarded).toEqual({ id: branch.id, discarded: true });
    // The discard said nothing was staged: the proposal stages nothing.
    expect((await errorOf(response)).error).toBe("idempotency_conflict");
    const again = await propose(branch, "racing-1");
    expect(again.status).toBe(404);
    await again.body?.cancel();
    expect(await baseValue(key)).toBe(null);
  });

  it("writes the grace period into its SQL as the constant says", () => {
    expect(EXPIRES_AT_SQL).toContain(`expires_at + ${PROPOSING_GRACE_MS} `);
  });

  it("is swept once its grace is over", async () => {
    const prefix = `{${unique("grace")}}:`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, `${prefix}k`, "mine");
    const refusing = workerAround(async (): Promise<Result<never>> => ({
      ok: false,
      error: { code: "unavailable", reason: "injected" },
    }));
    await (await proposeThrough(refusing, branch, "grace-1")).body?.cancel();
    const left = await runInDurableObject(
      shardStub(initialOwner(prefix)),
      (_instance, state) => {
        const sql = state.storage.sql;
        sweepBranches(sql, branch.expiresAt + PROPOSING_GRACE_MS + 1, 1_000);
        return sql
          .exec("SELECT 1 FROM kv_branches WHERE id = ?", branch.id)
          .toArray().length;
      },
    );
    expect(left).toBe(0);
  });

  it("answers a proposal an earlier attempt staged as a replay", async () => {
    // Review: staged at the coordinator, the answer lost before the
    // branch was marked; the attempt that finished it answered 201, as if
    // it had staged a new change set.
    const prefix = `{${unique("half")}}:`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, `${prefix}k`, "mine");
    let lost = false;
    const losing = workerAround(async (propose) => {
      const staged = await propose();
      if (!lost) {
        lost = true;
        throw new Error("the answer was lost");
      }
      return staged;
    });
    const key = unique("half");
    let response = await proposeThrough(losing, branch, key);
    if (response.status >= 500) {
      await response.body?.cancel();
      response = await propose(branch, key);
    }
    expect(lost).toBe(true);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("idempotent-replayed")).toBe("true");
    expect(
      await response.json<{ status: string; branch: Branch }>(),
    ).toMatchObject({ status: "pending", branch: { status: "proposed" } });
  });

  it("answers the change set it staged when the branch is gone before it is marked", async () => {
    const prefix = `{${unique("gone")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, key, "mine");
    const dropping = workerAround(async (propose) => {
      const staged = await propose();
      // As a promotion would: the branch's rows are gone.
      await runInDurableObject(
        shardStub(initialOwner(prefix)),
        (_instance, state) => {
          state.storage.sql.exec(
            "DELETE FROM kv_branch_keys WHERE branch = ?",
            branch.id,
          );
          state.storage.sql.exec(
            "DELETE FROM kv_branches WHERE id = ?",
            branch.id,
          );
        },
      );
      return staged;
    });
    const response = await proposeThrough(dropping, branch, "gone-1");
    expect(response.status, await response.clone().text()).toBe(201);
    const answer = await response.json<{
      id: string;
      status: string;
      branch: Branch | null;
    }>();
    expect(answer).toMatchObject({ status: "pending", branch: null });
    expect((await approve(answer.id)).status).toBe("applied");
    expect(await baseValue(key)).toBe("mine");
  });
});

describe("who may use a branch", () => {
  it("stays in the token's scope and with its client", async () => {
    const tag = unique("sc");
    const mine = await createClient({ keys: [`{${tag}}:`] });
    const other = await createClient({ keys: [`{${tag}}:`] });
    const outside = await as(mine.token, "POST", "/branches", {
      prefix: `{${unique("elsewhere")}}:`,
    });
    expect((await errorOf(outside)).error).toBe("forbidden");
    const branch = await makeBranch(`{${tag}}:`, mine.token);
    expect(
      (await branchPut(branch.id, `{${tag}}:k`, "v", mine.token)).status,
    ).toBe(201);
    // Another client: the branch does not exist for it.
    expect(
      (await errorOf(await branchGet(branch.id, `{${tag}}:k`, other.token)))
        .error,
    ).toBe("branch_not_found");
    expect(
      (
        await errorOf(
          await branchPut(branch.id, `{${tag}}:k`, "x", other.token),
        )
      ).error,
    ).toBe("branch_not_found");
    const diff = await as(
      other.token,
      "GET",
      `/branches/${branch.id}?prefix=${encodeURIComponent(`{${tag}}:`)}`,
    );
    expect((await errorOf(diff)).error).toBe("branch_not_found");
    const discard = await as(
      other.token,
      "DELETE",
      `/branches/${branch.id}?prefix=${encodeURIComponent(`{${tag}}:`)}`,
    );
    expect(await discard.json()).toMatchObject({ discarded: false });
    expect(
      await (await branchGet(branch.id, `{${tag}}:k`, mine.token)).text(),
    ).toBe("v");
  });

  it("is not the branch of a client deleted and made again under its name", async () => {
    const tag = unique("re");
    const first = await createClient({ keys: [`{${tag}}:`] });
    const key = `{${tag}}:k`;
    const made = await as(
      first.token,
      "POST",
      "/branches",
      { prefix: `{${tag}}:`, ttlSeconds: 600 },
      { "idempotency-key": "make-once" },
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const branch = await made.json<Branch>();
    expect((await branchPut(branch.id, key, "old", first.token)).status).toBe(
      201,
    );
    const deleted = await call(`/admin/clients/${first.name}`, {
      method: "DELETE",
    });
    expect(deleted.status, await deleted.clone().text()).toBeLessThan(300);
    clearClientCache();
    const again = await callJson("POST", "/admin/clients", {
      name: first.name,
      scope: { keys: [`{${tag}}:`] },
    });
    expect(again.status, await again.clone().text()).toBe(201);
    const second = (await again.json<{ token: string }>()).token;
    // The old record's branch reads, writes and diffs as no branch.
    expect((await errorOf(await branchGet(branch.id, key, second))).error).toBe(
      "branch_not_found",
    );
    expect(
      (await errorOf(await branchPut(branch.id, key, "new", second))).error,
    ).toBe("branch_not_found");
    const diff = await as(
      second,
      "GET",
      `/branches/${branch.id}?prefix=${encodeURIComponent(`{${tag}}:`)}`,
    );
    expect((await errorOf(diff)).error).toBe("branch_not_found");
    // The same Idempotency-Key makes a branch of its own, not the old one.
    const replay = await as(
      second,
      "POST",
      "/branches",
      { prefix: `{${tag}}:`, ttlSeconds: 600 },
      { "idempotency-key": "make-once" },
    );
    expect(replay.status, await replay.clone().text()).toBe(201);
    expect((await replay.json<Branch>()).id).not.toBe(branch.id);
  });

  it("is not the branch of a client made again in the same millisecond", async () => {
    const tag = unique("same");
    const prefix = `{${tag}}:`;
    const key = `${prefix}k`;
    const first = await createClient({ keys: [prefix] });
    const made = await as(
      first.token,
      "POST",
      "/branches",
      { prefix, ttlSeconds: 600 },
      { "idempotency-key": "make-same" },
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const branch = await made.json<Branch>();
    expect((await branchPut(branch.id, key, "old", first.token)).status).toBe(
      201,
    );
    // Another client, of the same creation time: only its id differs.
    const second = await createdAgainInSameMillisecond(first.name);
    expect((await errorOf(await branchGet(branch.id, key, second))).error).toBe(
      "branch_not_found",
    );
    expect(
      (await errorOf(await branchPut(branch.id, key, "new", second))).error,
    ).toBe("branch_not_found");
    const replay = await as(
      second,
      "POST",
      "/branches",
      { prefix, ttlSeconds: 600 },
      { "idempotency-key": "make-same" },
    );
    expect(replay.status, await replay.clone().text()).toBe(201);
    expect((await replay.json<Branch>()).id).not.toBe(branch.id);
  });

  it("keeps a branch made before client ids for its client, until it is made again", async () => {
    const tag = unique("pre");
    const prefix = `{${tag}}:`;
    const key = `${prefix}k`;
    const first = await createClient({ keys: [prefix] });
    const createdAt = await asRecordBeforeIds(first.name);
    const made = await as(
      first.token,
      "POST",
      "/branches",
      { prefix, ttlSeconds: 600 },
      { "idempotency-key": "make-pre" },
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const branch = await made.json<Branch>();
    expect((await branchPut(branch.id, key, "old", first.token)).status).toBe(
      201,
    );
    // As a shard wrote the rows before migration 43: no client_id.
    const rows = await runInDurableObject(
      shardStub(initialOwner(key)),
      (_instance, state) => {
        const sql = state.storage.sql;
        sql.exec(
          "UPDATE kv_branches SET client_id = NULL WHERE id = ?",
          branch.id,
        );
        sql.exec(
          "UPDATE kv_branch_requests SET client_id = NULL WHERE branch = ?",
          branch.id,
        );
        return sql
          .exec<{
            client_created_at: number | null;
            client_id: string | null;
          }>(
            "SELECT client_created_at, client_id FROM kv_branches WHERE id = ?",
            branch.id,
          )
          .toArray();
      },
    );
    expect(rows).toEqual([{ client_created_at: createdAt, client_id: null }]);
    expect(await (await branchGet(branch.id, key, first.token)).text()).toBe(
      "old",
    );
    const replayed = await as(
      first.token,
      "POST",
      "/branches",
      { prefix, ttlSeconds: 600 },
      { "idempotency-key": "make-pre" },
    );
    expect(replayed.status, await replayed.clone().text()).toBe(200);
    expect((await replayed.json<Branch>()).id).toBe(branch.id);
    const second = await createdAgainLater(first.name);
    expect((await errorOf(await branchGet(branch.id, key, second))).error).toBe(
      "branch_not_found",
    );
    const replay = await as(
      second,
      "POST",
      "/branches",
      { prefix, ttlSeconds: 600 },
      { "idempotency-key": "make-pre" },
    );
    expect(replay.status, await replay.clone().text()).toBe(201);
    expect((await replay.json<Branch>()).id).not.toBe(branch.id);
  });

  it("keeps a branch the release before made for a client with an id, and answers a Worker from before ids", async () => {
    const tag = unique("roll");
    const prefix = `{${tag}}:`;
    const key = `${prefix}k`;
    const first = await createClient({ keys: [prefix] });
    const record = await storedRecord(first.name);
    expect(record.id).toMatch(/^c[0-9a-f]{32}$/);
    const made = await as(
      first.token,
      "POST",
      "/branches",
      { prefix, ttlSeconds: 600 },
      { "idempotency-key": "make-roll" },
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const branch = await made.json<Branch>();
    expect((await branchPut(branch.id, key, "v", first.token)).status).toBe(
      201,
    );
    const shard = shardStub(initialOwner(key));
    // A Worker from before ids names the client by its creation time
    // alone: the shard compares by that, the row's id notwithstanding.
    const old = await shard.branchRead(
      branch.id,
      first.name,
      [key],
      record.createdAt,
    );
    expect(old.ok).toBe(true);
    const otherTime = await shard.branchRead(
      branch.id,
      first.name,
      [key],
      record.createdAt + 1,
    );
    expect(otherTime.ok).toBe(false);
    // As the release before wrote the rows, during a rollback: the
    // creation time, no id. This release's caller, with its id, still
    // owns them.
    await runInDurableObject(shard, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE kv_branches SET client_id = NULL WHERE id = ?",
        branch.id,
      );
      state.storage.sql.exec(
        "UPDATE kv_branch_requests SET client_id = NULL WHERE branch = ?",
        branch.id,
      );
    });
    expect(await (await branchGet(branch.id, key, first.token)).text()).toBe(
      "v",
    );
    const replayed = await as(
      first.token,
      "POST",
      "/branches",
      { prefix, ttlSeconds: 600 },
      { "idempotency-key": "make-roll" },
    );
    expect(replayed.status, await replayed.clone().text()).toBe(200);
    expect((await replayed.json<Branch>()).id).toBe(branch.id);
  });

  it("is refused to a read-only client, and to a suspended one", async () => {
    const tag = unique("ro");
    const reader = await createClient({ keys: [`{${tag}}:`], readOnly: true });
    expect(
      (
        await errorOf(
          await as(reader.token, "POST", "/branches", { prefix: `{${tag}}:` }),
        )
      ).error,
    ).toBe("forbidden");
    const writer = await createClient(
      { keys: [`{${tag}}:`] },
      { exactSuspension: true },
    );
    const branch = await makeBranch(`{${tag}}:`, writer.token);
    const suspended = await callJson(
      "POST",
      `/admin/clients/${writer.name}/suspend`,
      {},
    );
    expect(suspended.status, await suspended.clone().text()).toBe(200);
    expect(
      (
        await errorOf(
          await branchPut(branch.id, `{${tag}}:k`, "v", writer.token),
        )
      ).error,
    ).toBe("client_suspended");
  });

  it("is refused on the shard to a suspended client the gate still takes for free", async () => {
    const tag = unique("susp");
    const prefix = `{${tag}}:`;
    const agent = await createClient({ keys: [prefix] });
    const branch = await makeBranch(prefix, agent.token);
    const keyed = await as(
      agent.token,
      "POST",
      "/branches",
      { prefix },
      {
        "idempotency-key": "susp-make",
      },
    );
    expect(keyed.status, await keyed.clone().text()).toBe(201);
    const keyedId = (await keyed.json<Branch>()).id;
    const first = await branchPut(branch.id, `${prefix}k`, "v", agent.token, {
      "idempotency-key": "susp-1",
    });
    expect(first.status).toBe(201);
    await first.body?.cancel();
    const suspended = await callJson(
      "POST",
      `/admin/clients/${agent.name}/suspend`,
      {},
    );
    expect(suspended.status, await suspended.clone().text()).toBe(200);
    // An isolate that asked just before the suspension: free, it thinks.
    clearSuspensionCache();
    rememberFreeForTests(agent.name);
    const write = await branchPut(branch.id, `${prefix}j`, "v", agent.token);
    expect([write.status, (await errorOf(write)).error]).toEqual([
      403,
      "client_suspended",
    ]);
    rememberFreeForTests(agent.name);
    const made = await as(agent.token, "POST", "/branches", { prefix });
    expect((await errorOf(made)).error).toBe("client_suspended");
    rememberFreeForTests(agent.name);
    const proposal = await propose(branch, unique("p"), agent.token);
    expect((await errorOf(proposal)).error).toBe("client_suspended");
    // An earlier write sent again answers what it did.
    rememberFreeForTests(agent.name);
    const again = await branchPut(branch.id, `${prefix}k`, "v", agent.token, {
      "idempotency-key": "susp-1",
    });
    expect(again.status, await again.clone().text()).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    // So does a branch made with an Idempotency-Key, asked again.
    rememberFreeForTests(agent.name);
    const remade = await as(
      agent.token,
      "POST",
      "/branches",
      { prefix },
      {
        "idempotency-key": "susp-make",
      },
    );
    expect(remade.status, await remade.clone().text()).toBe(200);
    expect((await remade.json<Branch>()).id).toBe(keyedId);
    // Nothing of it: the branch still holds its one key, open.
    const held = await runInDurableObject(
      shardStub(initialOwner(prefix)),
      (_instance, state) =>
        state.storage.sql
          .exec<{ state: string; n: number }>(
            "SELECT state, (SELECT COUNT(*) FROM kv_branch_keys WHERE branch = ?) AS n FROM kv_branches WHERE id = ?",
            branch.id,
            branch.id,
          )
          .one(),
    );
    expect(held).toEqual({ state: "open", n: 1 });
  });

  it("lets a client that must stage change sets write a branch and propose it", async () => {
    const tag = unique("req");
    const prefix = `{${tag}}:`;
    const agent = await createClient(
      { keys: [prefix] },
      { requireChangesets: { prefixes: [prefix] } },
    );
    const direct = await as(agent.token, "PUT", kvPath(`${prefix}k`), "v");
    expect((await errorOf(direct)).error).toBe("changeset_required");
    const branch = await makeBranch(prefix, agent.token);
    expect(
      (await branchPut(branch.id, `${prefix}k`, "v", agent.token)).status,
    ).toBe(201);
    const proposal = await propose(branch, unique("p"), agent.token);
    expect(proposal.status, await proposal.clone().text()).toBe(201);
    const { id } = await proposal.json<{ id: string }>();
    expect((await approve(id)).status).toBe("applied");
    expect(await baseValue(`${prefix}k`)).toBe("v");
  });
});

describe("limits and cleanup", () => {
  it("caps keys per branch and branches per client", async () => {
    const tag = unique("cap");
    const prefix = `{${tag}}:`;
    const client = await createClient({ keys: [prefix] });
    const branch = await makeBranch(prefix, client.token);
    for (let index = 0; index < MAX_BRANCH_KEYS; index++) {
      expect(
        (await branchPut(branch.id, `${prefix}${index}`, "v", client.token))
          .status,
      ).toBe(201);
    }
    const full = await branchPut(branch.id, `${prefix}more`, "v", client.token);
    expect((await errorOf(full)).error).toBe("branch_full");
    // Writing a key it has already written again is fine.
    expect(
      (await branchPut(branch.id, `${prefix}0`, "w", client.token)).status,
    ).toBe(200);
    for (let index = 1; index < MAX_BRANCHES_PER_CLIENT; index++) {
      await makeBranch(prefix, client.token);
    }
    const over = await as(client.token, "POST", "/branches", { prefix });
    expect((await errorOf(over)).error).toBe("branch_full");
    // Discarding one makes room; a second discard finds nothing.
    const path = `/branches/${branch.id}?prefix=${encodeURIComponent(prefix)}`;
    expect(await (await as(client.token, "DELETE", path)).json()).toMatchObject(
      { discarded: true },
    );
    expect(await (await as(client.token, "DELETE", path)).json()).toMatchObject(
      { discarded: false },
    );
    expect(
      (await errorOf(await branchGet(branch.id, `${prefix}0`, client.token)))
        .error,
    ).toBe("branch_not_found");
    await makeBranch(prefix, client.token);
  });

  it("counts proposed branches apart from those still open", async () => {
    const tag = unique("capp");
    const prefix = `{${tag}}:`;
    const client = await createClient({ keys: [prefix] });
    for (let index = 0; index < MAX_BRANCHES_PER_CLIENT; index++) {
      const branch = await makeBranch(prefix, client.token);
      expect(
        (await branchPut(branch.id, `${prefix}${index}`, "v", client.token))
          .status,
      ).toBe(201);
      const proposal = await propose(branch, unique("p"), client.token);
      expect(proposal.status, await proposal.clone().text()).toBe(201);
      await proposal.body?.cancel();
    }
    // Every one proposed: room for as many open ones again.
    await makeBranch(prefix, client.token);
  });

  it("expires: unreadable at once, its rows deleted by the alarm's sweep", async () => {
    const prefix = `{${unique("exp")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix, null, 60);
    await branchPutOk(branch.id, key, "v");
    const shard = shardStub(initialOwner(key));
    const swept = await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      const deleted = sweepBranches(sql, branch.expiresAt, 1_000);
      return {
        deleted,
        left: sql
          .exec("SELECT 1 FROM kv_branch_keys WHERE branch = ?", branch.id)
          .toArray().length,
      };
    });
    expect(swept.deleted).toBeGreaterThanOrEqual(1);
    expect(swept.left).toBe(0);
    expect((await errorOf(await branchGet(branch.id, key))).error).toBe(
      "branch_not_found",
    );
  });

  it("drops an Idempotency-Key's record from the alarm's sweep once its time is up, armed for it", async () => {
    const prefix = `{${unique("req")}}:`;
    const shard = shardStub(initialOwner(prefix));
    const made = await as(
      null,
      "POST",
      "/branches",
      { prefix, ttlSeconds: 60 },
      {
        "idempotency-key": unique("make"),
      },
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const branch = await made.json<Branch>();
    const swept = await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      const records = (): number[] =>
        sql
          .exec<{ at: number }>(
            "SELECT expires_at AS at FROM kv_branch_requests WHERE branch = ?",
            branch.id,
          )
          .toArray()
          .map((row) => row.at);
      // The branch's time is up: it goes, its key's record stays.
      sweepBranches(sql, branch.expiresAt + PROPOSING_GRACE_MS + 1, 1_000);
      const [kept] = records();
      // Nothing else due on the shard but such records: the alarm is
      // still armed for them, at the latest by this one.
      const armedFor = nextBranchExpiry(sql);
      sweepBranches(sql, (kept ?? 0) + 1, 1_000);
      return { kept, armedFor, left: records().length };
    });
    expect(swept.kept).toBeGreaterThan(branch.expiresAt);
    expect(swept.armedFor).not.toBeNull();
    expect(swept.armedFor!).toBeLessThanOrEqual(swept.kept!);
    expect(swept.left).toBe(0);
  });

  it("costs a shard without a branch due one statement of its alarm", async () => {
    const shard = await freshShard();
    const statements = await runInDurableObject(
      shard,
      async (instance, state) => {
        const sql = state.storage.sql;
        const exec = sql.exec.bind(sql);
        const seen: string[] = [];
        sql.exec = ((query: string, ...bindings: unknown[]) => {
          if (query.includes("kv_branch")) {
            seen.push(query);
          }
          return exec(query, ...bindings);
        }) as typeof sql.exec;
        try {
          await instance.alarm();
        } finally {
          sql.exec = exec;
        }
        return seen.length;
      },
    );
    expect(statements).toBe(1);
  });

  it("schedules the alarm for the first expiry", async () => {
    const prefix = `{${unique("alarm")}}:`;
    const branch = await makeBranch(prefix, null, 60);
    const alarm = await runInDurableObject(
      shardStub(initialOwner(prefix)),
      (_instance, state) => state.storage.getAlarm(),
    );
    expect(alarm).not.toBeNull();
    expect(alarm as number).toBeLessThanOrEqual(branch.expiresAt);
  });
});

describe("branches and slots", () => {
  it("follows its slot: a move carries it whole, and it still proposes", async () => {
    const prefix = `{${unique("mv")}}:`;
    const key = `${prefix}k`;
    const source = await freshShard();
    const target = unassignedShard();
    const id = `br_${"a".repeat(24)}`;
    expect(
      (
        await source.createBranch({
          id,
          client: "default",
          prefix,
          ttlMs: 60_000,
        })
      ).ok,
    ).toBe(true);
    const base = await source.putValue(key, "base", { kind: "any" }, "b-1");
    expect(base.ok).toBe(true);
    const written = await source.branchWrite(
      id,
      "default",
      { key, value: "v", ttlMs: null, condition: { kind: "any" } },
      "write-1",
    );
    expect(written.ok).toBe(true);
    // A key the branch read absent, held from that read on.
    const fresh = `${prefix}fresh`;
    const created = await source.branchWrite(
      id,
      "default",
      { key: fresh, value: "n", ttlMs: null, condition: { kind: "any" } },
      "write-2",
    );
    expect(created.ok).toBe(true);
    const pages = await moveSlot(source, target, slotOf(key), 2);
    expect(pages.some((page) => (page.branches?.length ?? 0) > 0)).toBe(true);
    const left = await runInDurableObject(source, (_instance, state) =>
      state.storage.sql
        .exec("SELECT 1 FROM kv_branch_keys WHERE branch = ?", id)
        .toArray(),
    );
    expect(left).toEqual([]);
    // On the target: its write, its idempotency record, its base version.
    const there = await target.branchRead(id, "default", [key]);
    expect(there.ok && there.value.items[0]).toMatchObject({
      value: "v",
      branched: true,
    });
    const replay = await target.branchWrite(
      id,
      "default",
      { key, value: "v", ttlMs: null, condition: { kind: "any" } },
      "write-1",
    );
    expect(replay.ok && replay.value.replayed).toBe(true);
    const frozen = await target.freezeBranch(id, "default", prefix, "move-p");
    expect(frozen.ok).toBe(true);
    const contents = frozen.ok ? frozen.value : null;
    const byKey = new Map(contents?.entries.map((e) => [e.key, e]));
    expect(byKey.get(key)?.baseVersion).toBe(base.ok ? base.value.version : 0);
    // The absent key's sequence came along, and the target holds it again
    // (holds are each shard's own, and the source's went with the slot).
    const seq = byKey.get(fresh)?.baseSeq;
    expect(seq).toBeTypeOf("number");
    const held = await runInDurableObject(target, (_instance, state) =>
      state.storage.sql
        .exec<{
          since: number;
        }>("SELECT since FROM kv_absent_holds WHERE key = ?", fresh)
        .toArray(),
    );
    expect(held).toEqual([{ since: seq }]);
    // The source, which no longer owns the slot, sends the caller on.
    const here = await source.branchRead(id, "default", [key]);
    expect(here.ok ? null : here.error.code).toBe("stale_map");
  });

  it("answers the live branches a purge of its slot dropped", async () => {
    const prefix = `{${unique("pg")}}:`;
    const shard = await freshShard();
    for (const id of [`br_${"c".repeat(24)}`, `br_${"d".repeat(24)}`]) {
      expect(
        (
          await shard.createBranch({
            id,
            client: "default",
            prefix,
            ttlMs: 60_000,
          })
        ).ok,
      ).toBe(true);
    }
    const dropped = await runInDurableObject(shard, (_instance, state) =>
      purgeSlot(state.storage.sql, slotOf(prefix)),
    );
    expect(dropped).toBe(2);
  });

  it("is not backed up: a shard rebuilt from R2 has the base, not the branch", async () => {
    const prefix = `{${unique("bk")}}:`;
    const key = `${prefix}k`;
    const shard = await freshShard();
    const id = `br_${"b".repeat(24)}`;
    expect(
      (
        await shard.createBranch({
          id,
          client: "default",
          prefix,
          ttlMs: 60_000,
        })
      ).ok,
    ).toBe(true);
    const written = await shard.branchWrite(
      id,
      "default",
      { key, value: "branched", ttlMs: null, condition: { kind: "any" } },
      "write-1",
    );
    expect(written.ok).toBe(true);
    await shard.flushLog();
    const copy = unassignedShard();
    const name = (await shard.backupStatus()).shard;
    expect((await copy.restoreFrom(name, {})).ok).toBe(true);
    const rows = await runInDurableObject(
      copy,
      (_instance, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT (SELECT COUNT(*) FROM kv_branches) + (SELECT COUNT(*) FROM kv_branch_keys) AS n",
          )
          .one().n,
    );
    expect(rows).toBe(0);
    const read = await copy.branchRead(id, "default", [key]);
    expect(read.ok ? null : read.error.code).toBe("branch_not_found");
  });

  it("leaves the source with a placement's carve of its range, and only then", async () => {
    const tag = unique("carve");
    const placed = `acme/{${tag}}:`;
    const kept = `{${tag}}:`;
    const inside = await makeBranch(placed);
    const outside = await makeBranch(kept);
    const shard = shardStub(initialOwner(kept));
    expect(slotOf(placed)).toBe(slotOf(kept));
    const left = await runInDurableObject(shard, (_instance, state) => {
      const sql = state.storage.sql;
      purgeRange(sql, slotOf(kept), rangeOf("acme/"));
      return sql
        .exec<{ id: string }>(
          "SELECT id FROM kv_branches WHERE id IN (?, ?)",
          inside.id,
          outside.id,
        )
        .toArray()
        .map((row) => row.id);
    });
    expect(left).toEqual([outside.id]);
  });
});

describe("concurrency", () => {
  it("keeps the base linearizable while branch writes race base writes", async () => {
    const prefix = `{${unique("lin")}}:`;
    const key = `${prefix}k`;
    const branch = await makeBranch(prefix);
    const recorder = new HistoryRecorder();
    const random = seededRandom(7);
    let counter = 0;
    const branchValues = new Set<string>();
    async function worker(): Promise<void> {
      for (let step = 0; step < 12; step++) {
        const roll = random();
        const invokedAt = recorder.tick();
        if (roll < 0.35) {
          counter += 1;
          const value = `base-${counter}`;
          const response = await call(kvPath(key), {
            method: "PUT",
            body: value,
          });
          await response.body?.cancel();
          recorder.record({
            kind: "write",
            value,
            invokedAt,
            returnedAt: response.status < 300 ? recorder.tick() : null,
          });
        } else if (roll < 0.65) {
          counter += 1;
          const value = `branch-${counter}`;
          branchValues.add(value);
          const response = await branchPut(branch.id, key, value);
          await response.body?.cancel();
          recorder.tick();
        } else {
          const response = await call(kvPath(key));
          const value = response.status === 200 ? await response.text() : null;
          if (response.status !== 200) {
            await response.body?.cancel();
          }
          recorder.record({
            kind: "read",
            value,
            invokedAt,
            returnedAt: recorder.tick(),
          });
        }
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    const history: Operation[] = recorder.operations;
    // No base read ever saw a branch's value...
    for (const operation of history) {
      expect(branchValues.has(operation.value ?? "")).toBe(false);
    }
    // ...and the base, alone, is a linearizable register.
    expect(isLinearizable(history)).toBe(true);
    // The branch reads its own last write.
    const last = await branchGet(branch.id, key);
    expect(branchValues.has(await last.text())).toBe(true);
  }, 60_000);

  it("closes a branch to writes while it is proposed", async () => {
    const prefix = `{${unique("race")}}:`;
    const branch = await makeBranch(prefix);
    await branchPutOk(branch.id, `${prefix}a`, "1");
    const [proposal, ...writes] = await Promise.all([
      propose(branch),
      ...Array.from({ length: 4 }, (_, index) =>
        branchPut(branch.id, `${prefix}w${index}`, "x"),
      ),
    ]);
    expect(proposal.status, await proposal.clone().text()).toBe(201);
    const { id, diff } = await proposal.json<{
      id: string;
      diff: { key: string }[];
    }>();
    // Every write either landed before the freeze (and is in the change
    // set) or was refused: none is lost in between.
    const accepted: string[] = [];
    for (const [index, write] of writes.entries()) {
      if (write.status < 300) {
        accepted.push(`${prefix}w${index}`);
      } else {
        expect((await errorOf(write)).error).toBe("branch_closed");
      }
    }
    expect(diff.map((entry) => entry.key).sort()).toEqual(
      [`${prefix}a`, ...accepted].sort(),
    );
    expect((await approve(id)).status).toBe("applied");
  });
});
