// The rollback check's vitest global setup (vitest.rollback.config.ts),
// in Node: hands the phase what scripts/rollback-check.mjs set in the
// environment, and runs a server of its own on 127.0.0.1 that takes what
// the phase sends: the snapshot (write phase, into ROLLBACK_DUMP), the
// steps this release skipped for want of a feature, what replaying the
// other release's calls found and the mixed phase's report (written to
// ROLLBACK_REPORT at the end, for the check to judge and print).

import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

export default async function setup(project) {
  const dump = process.env["ROLLBACK_DUMP"] ?? "";
  if (dump === "") {
    throw new Error("run the rollback check with scripts/rollback-check.mjs");
  }
  const phase = process.env["ROLLBACK_PHASE"] ?? "write";
  const read = phase === "read" || phase === "mixed";
  project.provide(
    "rollbackDirection",
    process.env["ROLLBACK_DIRECTION"] === "deploy" ? "deploy" : "rollback",
  );
  if (process.env["ROLLBACK_FEATURES"] === undefined) {
    throw new Error(
      "the check names the release's features (ROLLBACK_FEATURES)",
    );
  }
  project.provide(
    "rollbackFeatures",
    process.env["ROLLBACK_FEATURES"].split(",").filter(Boolean),
  );
  project.provide(
    "rollbackSlice",
    (process.env["ROLLBACK_SLICE"] ?? "").split(",").filter(Boolean),
  );
  project.provide("rollbackMutation", process.env["ROLLBACK_MUTATION"] ?? "");
  project.provide("rollbackDump", read ? readFileSync(dump, "utf8") : "");
  const skipped = [];
  const found = { rpc: [], mixed: [] };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      if (request.url === "/snapshot" && !read) {
        writeFileSync(dump, body);
      } else if (request.url === "/skipped") {
        skipped.push(...JSON.parse(body.toString("utf8")));
      } else if (request.url === "/rpc" || request.url === "/mixed") {
        found[request.url.slice(1)].push(JSON.parse(body.toString("utf8")));
      }
      response.writeHead(204).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  project.provide("rollbackSink", `http://127.0.0.1:${port}`);
  return async () => {
    await new Promise((resolve) => server.close(resolve));
    // For scripts/rollback-check.mjs, which judges and prints it.
    const out = process.env["ROLLBACK_REPORT"] ?? "";
    if (out !== "") {
      writeFileSync(
        out,
        JSON.stringify({ skipped: [...new Set(skipped)], ...found }),
      );
    }
  };
}
