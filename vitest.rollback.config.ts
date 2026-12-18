// The rollback check's vitest configuration (scripts/rollback-check.mjs):
// the repository's own (vitest.config.ts: workerd, the bindings, the test
// tokens), running one phase of the check instead of the suite. The
// check copies this file and test/rollback/ into the other release's
// tree, so that both releases run the same phases on their own code.
import { defineConfig } from "vitest/config";
import base from "./vitest.config";

const PHASES = ["write", "read", "mixed"];
const phase = PHASES.includes(process.env["ROLLBACK_PHASE"] ?? "")
  ? process.env["ROLLBACK_PHASE"]
  : "write";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: [`test/rollback/${phase}.phase.ts`],
    globalSetup: ["test/rollback/global-setup.mjs"],
    // Slice describes that reset the whole cluster, excluded by name
    // (scripts/rollback-check.mjs SLICE_EXCLUDED).
    ...(process.env["ROLLBACK_EXCLUDE"]
      ? {
          testNamePattern: new RegExp(
            `^(?!.*(${process.env["ROLLBACK_EXCLUDE"]})).*$`,
          ),
        }
      : {}),
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
