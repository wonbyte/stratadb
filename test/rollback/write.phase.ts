/**
 * The rollback check's write phase (scripts/rollback-check.mjs): this
 * release writes the workload, runs every alarm, and hands its whole
 * storage to the check, which gives it to the other release's read phase:
 * the objects' storage, KV and R2 (snapshot.ts), the Cache API entries it
 * put (cache.ts), every call into an object it made, with the shape of
 * each answer, and its objects' methods (rpc.ts).
 */
import { it } from "vitest";
import { recordCachePuts, recordedCache } from "./cache";
import "./provided";
import { methodTable, recordCalls, recordedCalls, replayOutcomes } from "./rpc";
import { restoreSnapshot, takeSnapshot } from "./snapshot";
import { populate, report } from "./workload";

it("writes the workload and hands over the cluster's storage", async () => {
  recordCalls();
  recordCachePuts();
  const manifest = await populate();
  const calls = recordedCalls();
  const snapshot = await takeSnapshot();
  // The calls replayed on that storage: what the other release's replay,
  // on the same storage, is held to: put back first, as the other release
  // will find it (its objects started afresh). The storage is handed over
  // as it was before the replay.
  await restoreSnapshot(snapshot);
  const replayed = await replayOutcomes(calls);
  await report("/skipped", manifest.skipped);
  // To the check's own server on 127.0.0.1 (global-setup.mjs).
  await report("/snapshot", {
    manifest,
    snapshot,
    calls,
    replayed,
    methods: methodTable(),
    cache: recordedCache(),
  });
});
