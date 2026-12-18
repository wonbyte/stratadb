/**
 * scripts/agent-conformance.mjs and scripts/playground.mjs, run against
 * the Worker in vitest: the same steps (scripts/agents-local.mjs), with
 * the Worker's own fetch in place of the network. A step that no longer
 * matches the code fails here.
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  CONFORMANCE_STEPS,
  requireLocal,
  runConformance,
  runPlayground,
} from "../../scripts/agents-local.mjs";

const URL_OF_DEV = "http://localhost:8787";

function worker(request: Request): Promise<Response> {
  return exports.default.fetch(request);
}

describe("the local agent scripts", () => {
  it("refuse any host but this machine", () => {
    expect(requireLocal("http://localhost:8787/")).toBe(
      "http://localhost:8787",
    );
    expect(requireLocal("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    for (const url of [
      "https://stratadb.example.com",
      "https://localhost.example.com",
      "http://10.0.0.1:8787",
      "http://user:pass@localhost:8787",
      "ftp://localhost",
      "not a url",
    ]) {
      expect(() => requireLocal(url), url).toThrow();
    }
  });

  it("pass every step of the agent contract", async () => {
    const results = await runConformance({
      url: URL_OF_DEV,
      fetch: worker,
      adminToken: env.ADMIN_TOKEN,
    });
    expect(results.map((result) => result.step)).toEqual(CONFORMANCE_STEPS);
    expect(results.filter((result) => !result.ok)).toEqual([]);
    for (const result of results) {
      expect(result.detail).not.toContain(env.ADMIN_TOKEN);
    }
    // The run cleaned up: its client is gone.
    const clients = await worker(
      new Request(`${URL_OF_DEV}/admin/clients`, {
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
      }),
    );
    const listed = await clients.json<{ clients: { name: string }[] }>();
    expect(listed.clients.some((c) => c.name.startsWith("conf-"))).toBe(false);
    // And its search prefix is no longer indexed.
    const indexed = await worker(
      new Request(`${URL_OF_DEV}/admin/search`, {
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
      }),
    );
    const search = await indexed.json<{ prefixes: { prefix: string }[] }>();
    expect(search.prefixes.some((p) => p.prefix.startsWith("{conf-"))).toBe(
      false,
    );
  });

  it("refuse to start against a deployment", async () => {
    await expect(
      runConformance({
        url: "https://stratadb.example.com",
        fetch: worker,
        adminToken: env.ADMIN_TOKEN,
      }),
    ).rejects.toThrow(/local Worker/);
    await expect(
      runPlayground({
        url: "https://stratadb.example.com",
        fetch: worker,
        adminToken: env.ADMIN_TOKEN,
        say: () => {},
      }),
    ).rejects.toThrow(/local Worker/);
  });

  it("play the multi-agent demo through, narrating each step", async () => {
    const lines: string[] = [];
    const { planner } = await runPlayground({
      url: URL_OF_DEV,
      fetch: worker,
      adminToken: env.ADMIN_TOKEN,
      say: (actor, text) => lines.push(`[${actor}] ${text}`),
    });
    const story = lines.join("\n");
    for (const moment of [
      "Mints a token for each worker",
      "409 lease_lost",
      "403 forbidden",
      "changeset_required",
      "applied",
      "403 client_suspended",
      "activity",
      "POST /kv-undo",
      "Resumes",
    ]) {
      expect(story).toContain(moment);
    }
    // No token is ever narrated: neither the admin token nor any minted
    // one (their prefixes).
    expect(story).not.toContain(env.ADMIN_TOKEN);
    expect(story).not.toMatch(/sdbt?_/);
    // The demo's clients are deleted at the end.
    const gone = await worker(
      new Request(`${URL_OF_DEV}/admin/clients/${planner}/activity`, {
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
      }),
    );
    await gone.body?.cancel();
    const clients = await worker(
      new Request(`${URL_OF_DEV}/admin/clients`, {
        headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
      }),
    );
    const listed = await clients.json<{ clients: { name: string }[] }>();
    expect(listed.clients.some((c) => c.name === planner)).toBe(false);
  });
});
