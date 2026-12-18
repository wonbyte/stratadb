// The client's compatibility check's vitest configuration
// (scripts/compat-check.mjs): the server release's own (vitest.config.ts:
// workerd, its bindings, the test tokens), running this release's
// test/compat/ and that release's own client tests. The check copies
// this file, test/compat/ and client/src into the server's tree.
import { defineConfig } from "vitest/config";
import base from "./vitest.config";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["test/compat/**/*.test.ts", "test/e2e/client.test.ts"],
  },
});
