/**
 * The rollback check's write phase (scripts/rollback-check.mjs): this
 * release writes the workload, runs every alarm, and hands its whole
 * storage to the check, which gives it to the other release's read phase.
 */
import { inject, it } from "vitest";
import "./provided";
import { takeSnapshot } from "./snapshot";
import { populate, report } from "./workload";

it("writes the workload and hands over the cluster's storage", async () => {
  const manifest = await populate(inject("rollbackLenient"));
  const snapshot = await takeSnapshot();
  // To the check's own server on 127.0.0.1 (global-setup.mjs).
  await report("/skipped", manifest.skipped);
  await report("/snapshot", { manifest, snapshot });
});
