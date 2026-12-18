// The rollback check's vitest global setup (vitest.rollback.config.ts),
// in Node: hands the phase what scripts/rollback-check.mjs set in the
// environment, and runs a server of its own on 127.0.0.1 that takes what
// the phase sends: the snapshot (write phase, into ROLLBACK_DUMP) and
// the steps this release skipped for want of a route (printed at the end).

import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

export default async function setup(project) {
  const dump = process.env["ROLLBACK_DUMP"] ?? "";
  if (dump === "") {
    throw new Error("run the rollback check with scripts/rollback-check.mjs");
  }
  const read = process.env["ROLLBACK_PHASE"] === "read";
  project.provide("rollbackLenient", process.env["ROLLBACK_LENIENT"] === "1");
  project.provide(
    "rollbackSlice",
    (process.env["ROLLBACK_SLICE"] ?? "").split(",").filter(Boolean),
  );
  project.provide("rollbackMutation", process.env["ROLLBACK_MUTATION"] ?? "");
  project.provide("rollbackDump", read ? readFileSync(dump, "utf8") : "");
  const skipped = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      if (request.url === "/snapshot" && !read) {
        writeFileSync(dump, body);
      } else if (request.url === "/skipped") {
        skipped.push(...JSON.parse(body.toString("utf8")));
      }
      response.writeHead(204).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  project.provide("rollbackSink", `http://127.0.0.1:${port}`);
  return async () => {
    await new Promise((resolve) => server.close(resolve));
    if (skipped.length > 0) {
      console.log(
        `rollback check: this release has no route for, and skipped: ${[...new Set(skipped)].join("; ")}`,
      );
    }
  };
}
