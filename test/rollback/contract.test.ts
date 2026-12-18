/**
 * The rollback check (scripts/rollback-check.mjs) at work inside one run:
 * a cluster's storage is taken, a "next release" migration is played on
 * it, and this release's code (in the place of the release rolled back
 * to) must read back and write everything the workload wrote. An expand
 * migration passes; migrations that contract in the same release as they
 * expand (a column renamed or dropped, a table dropped) are caught, which
 * is what the check across releases exists for (CONTRIBUTING.md,
 * "Rollback check").
 */
import { listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CONTRACTS, EXPANDS } from "./fixtures";
import { cacheOrigin } from "../../src/routes/kv";
import { restoreSnapshot, takeSnapshot, type Snapshot } from "./snapshot";
import {
  exercise,
  populate,
  send,
  runEveryAlarm,
  verify,
  type Manifest,
} from "./workload";

let snapshot: Snapshot;
let manifest: Manifest;

beforeAll(async () => {
  manifest = await populate();
  expect(manifest.skipped).toEqual([]);
  snapshot = await takeSnapshot();
}, 120_000);

/** What the rollback check asks of the release rolled back to. */
async function serves(): Promise<void> {
  await verify(manifest);
  const after = await exercise(manifest);
  await runEveryAlarm();
  await verify(after);
}

describe("the rollback check", () => {
  it("puts a cluster back exactly: everything written reads back", async () => {
    await restoreSnapshot(snapshot);
    await serves();
  });

  it("passes a migration that only expands", async () => {
    await restoreSnapshot(snapshot, EXPANDS);
    await serves();
  });

  for (const [what, mutation] of Object.entries(CONTRACTS)) {
    it(`catches ${what}`, async () => {
      await restoreSnapshot(snapshot, mutation);
      await expect(serves()).rejects.toThrow();
    });
  }
});

/** A copy of the manifest with one expectation changed. */
function changed(
  change: (copy: { -readonly [K in keyof Manifest]: Manifest[K] }) => void,
): () => Promise<Manifest> {
  return async () => {
    const copy = structuredClone(manifest) as {
      -readonly [K in keyof Manifest]: Manifest[K];
    };
    change(copy);
    return copy;
  };
}

/**
 * Each check of `verify`, made to fail once: a wrong expectation, or
 * storage that no longer holds what the workload wrote. A check that
 * cannot fail proves nothing (the audit's once read a field the audit
 * does not answer, and passed whatever the cluster held).
 */
const BREAKERS: Record<string, () => Promise<Manifest>> = {
  "GET /kv rb/key-0": changed((copy) => {
    copy.kv["rb/key-0"] = "not what was written";
  }),
  "GET /kv rb/gone": changed((copy) => {
    copy.kv["rb/gone"] = "a deleted key";
  }),
  "GET /kv rb/large": changed((copy) => {
    copy.large = { key: "rb/large", size: 1 };
  }),
  "balance of rb-user-0": changed((copy) => {
    copy.accounts["rb-user-0"] = (copy.accounts["rb-user-0"] ?? 0) + 1;
  }),
  "whoami rb-agent": changed((copy) => {
    copy.clients["rb-agent"] = copy.clients["rb-exact"] ?? "";
  }),
  "a minted token's client": changed((copy) => {
    copy.minted = copy.clients["rb-exact"] ?? null;
  }),
  "the lease": changed((copy) => {
    copy.lease = { name: "rb-lease", holder: "someone else" };
  }),
  "the queue": changed((copy) => {
    copy.queue = { name: "rb-queue", items: 4, claimed: 1 };
  }),
  "pending approvals": changed((copy) => {
    copy.approvals = [...copy.approvals, "apr_not_there"];
  }),
  "search finds what was indexed": changed((copy) => {
    copy.search = { prefix: "rb-doc/", keys: ["rb-doc/a"] };
  }),
  placements: changed((copy) => {
    copy.placement = { id: 1, prefix: "rb-other/", keys: [] };
  }),
  "change set": changed((copy) => {
    const [id] = Object.keys(copy.changesets);
    const entry = id === undefined ? undefined : copy.changesets[id];
    if (id !== undefined && entry !== undefined) {
      copy.changesets[id] = { ...entry, state: "rejected" };
    }
  }),
  "GET /kv rb/cached (cache)": async () => {
    // The entries the writer cached are gone: the read is not served from
    // them. (The pointer's URL, as read-cache.ts makes it.)
    expect(
      await caches.default.delete(
        `${cacheOrigin(env)}/__cache/v1/pointer/${encodeURIComponent("rb/cached")}`,
      ),
    ).toBe(true);
    return manifest;
  },
  "a suspended client's write": async () => {
    const resumed = await send("POST", "/admin/clients/rb-paused/resume");
    expect(resumed.status).toBe(200);
    await resumed.body?.cancel();
    return manifest;
  },
  "the audit is consistent": async () => {
    // One account's balance changed under the ledger's feet: its entries
    // no longer add up to it.
    for (const id of await listDurableObjectIds(env.SHARD)) {
      await runInDurableObject(env.SHARD.get(id), (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE accounts SET balance = balance + 7 WHERE account_id = 'rb-user-3'",
        );
      });
    }
    // Its balance is the audit's to find, not the balance check's.
    const { ["rb-user-3"]: _skipped, ...accounts } = manifest.accounts;
    return { ...manifest, accounts };
  },
};

describe("every check of the workload", () => {
  for (const [step, breaker] of Object.entries(BREAKERS)) {
    it(`fails when "${step}" does not hold`, async () => {
      await restoreSnapshot(snapshot);
      const broken = await breaker();
      await expect(verify(broken)).rejects.toThrow(step);
    });
  }
});
