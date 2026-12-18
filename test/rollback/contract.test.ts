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
import { beforeAll, describe, expect, it } from "vitest";
import { CONTRACTS, EXPANDS } from "./fixtures";
import { restoreSnapshot, takeSnapshot, type Snapshot } from "./snapshot";
import {
  exercise,
  populate,
  runEveryAlarm,
  verify,
  type Manifest,
} from "./workload";

let snapshot: Snapshot;
let manifest: Manifest;

beforeAll(async () => {
  manifest = await populate(false);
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
