/**
 * The rollback check's read phase (scripts/rollback-check.mjs): this
 * release starts on the storage the other release wrote, as after a
 * deploy or a rollback, and must open every object, read back
 * everything, run every alarm, serve writes on every path, and pass a
 * slice of its own tests on that storage.
 */
import { beforeAll, describe, inject, it } from "vitest";
import { CONTRACTS } from "./fixtures";
import "./provided";
import { restoreSnapshot, type Snapshot } from "./snapshot";
import {
  exercise,
  report,
  runEveryAlarm,
  verify,
  type Manifest,
} from "./workload";

const { manifest, snapshot } = JSON.parse(inject("rollbackDump")) as {
  manifest: Manifest;
  snapshot: Snapshot;
};

beforeAll(async () => {
  const mutation = inject("rollbackMutation");
  await restoreSnapshot(
    snapshot,
    mutation === "" ? undefined : CONTRACTS[mutation],
  );
});

describe("the other release's storage", () => {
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
