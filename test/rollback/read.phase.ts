/**
 * The rollback check's read phase (scripts/rollback-check.mjs): this
 * release starts on the storage the other release wrote, as after a
 * deploy or a rollback, and must open every object, read back
 * everything (its read cache holding the other release's entries), run
 * every alarm, serve writes on every path, answer the calls the other
 * release made into its objects, and pass a slice of its own tests on
 * that storage.
 */
import { beforeAll, describe, expect, inject, it } from "vitest";
import { restoreCache } from "./cache";
import type { Dump } from "./dump";
import { CONTRACTS } from "./fixtures";
import "./provided";
import { compareReplays, replayOutcomes } from "./rpc";
import { restoreSnapshot } from "./snapshot";
import { exercise, report, runEveryAlarm, verify } from "./workload";

const dump = JSON.parse(inject("rollbackDump")) as Dump;
const { manifest, snapshot } = dump;

/** Puts the other release's storage and cache entries in place. */
async function transplant(): Promise<void> {
  const mutation = inject("rollbackMutation");
  await restoreSnapshot(
    snapshot,
    mutation === "" ? undefined : CONTRACTS[mutation],
  );
  await restoreCache(dump.cache ?? []);
}

beforeAll(transplant);

describe("the other release's storage", () => {
  it("answers the calls the other release made into its objects", async () => {
    // First, on the storage exactly as handed over, as the other release
    // replayed them; then the storage is put back for the rest.
    const calls = dump.calls ?? [];
    const found = compareReplays(
      calls,
      dump.replayed ?? [],
      await replayOutcomes(calls),
    );
    await transplant();
    await report("/rpc", { ...found, cacheEntries: dump.cache?.length ?? 0 });
    // A call this release throws on where the other answered is a break
    // either way. On a deploy (this release is the newer), a method the
    // older release calls that this one lacks, or an answer missing what
    // the older release had, is a contract step taken too early. On a
    // rollback, those are the newer release's new methods and fields: the
    // mixed phase shows who tolerates their absence.
    expect(found.threw).toEqual([]);
    if (inject("rollbackDirection") === "deploy") {
      expect(found.lacking).toEqual([]);
      expect(found.drifted).toEqual([]);
    }
  });

  it("reads back everything it wrote", async () => {
    await report("/skipped", await verify(manifest));
  });

  it("runs every object's alarm on it", async () => {
    await runEveryAlarm();
    await verify(manifest);
  });

  it("serves writes on every path, and reads them back", async () => {
    const after = await exercise(manifest);
    await runEveryAlarm();
    await report("/skipped", [
      ...after.skipped.slice(manifest.skipped.length),
      ...(await verify(after)),
    ]);
  });
});

// This release's own tests, on the same storage, after the above.
for (const file of inject("rollbackSlice")) {
  describe(`its own ${file}`, async () => {
    await import(/* @vite-ignore */ `../../${file}`);
  });
}
