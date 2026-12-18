/**
 * The rollback check's mixed phase (scripts/rollback-check.mjs): this
 * release's Worker in front of objects of the other, older release, as
 * during a deploy or a rollback, as far as one isolate can show it. The
 * methods this release's objects have and the older release's lack
 * refuse calls from outside the object (rpc.ts `emulateMissing`), and the
 * workload runs with every step's failure kept rather than thrown: which
 * steps fail, and which methods they called, is the report. The objects
 * otherwise run this release's code, so it does not show what the older
 * code would answer to the calls it has: the read phase's replay does.
 */
import { inject, it } from "vitest";
import type { Dump } from "./dump";
import "./provided";
import { emulateMissing, methodTable, refusedCalls } from "./rpc";
import { populate, report, Steps, verify } from "./workload";

it("runs the workload against objects that lack this release's new methods", async () => {
  const other = (JSON.parse(inject("rollbackDump")) as Dump).methods ?? {};
  const lacking = Object.fromEntries(
    Object.entries(methodTable()).map(([binding, methods]) => [
      binding,
      methods.filter((method) => !(other[binding] ?? []).includes(method)),
    ]),
  );
  emulateMissing(lacking);
  const steps = new Steps(undefined, true);
  const manifest = await populate(steps);
  await verify(manifest, steps);
  await report("/mixed", {
    lacking,
    refused: refusedCalls(),
    failures: steps.failures,
  });
});
