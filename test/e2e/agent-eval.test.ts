/**
 * The agent evaluation (test/support/agent-eval.ts): every error code's
 * guidance is something an agent can act on, and a scripted agent that
 * reads only `retryable`, `hint`, `Retry-After` and the routes a hint
 * names recovers from each, through MCP, against the real Worker.
 * `node scripts/agent-eval.mjs` prints the scorecard.
 */
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import agentsDoc from "../../docs/agents.md?raw";
import apiDoc from "../../docs/api.md?raw";
import openapiText from "../../docs/openapi.json?raw";
import { ERROR_CODES } from "../../src/core/errors";
import { ERROR_GUIDANCE } from "../../src/worker/http";
import {
  auditGuidance,
  decide,
  EXPECTED_RECOVERY,
  formatScorecard,
  MAX_HINT_LENGTH,
  runAgentEval,
} from "../support/agent-eval";

const ORIGIN = "https://stratadb.test";
const docs = {
  agents: agentsDoc,
  api: apiDoc,
  openapi: JSON.parse(openapiText) as { paths: Record<string, unknown> },
};

type WorkerRequest = Parameters<typeof worker.fetch>[0];

/** The Worker, with its per-caller rate limiter refusing the first call. */
function rateLimitedOnce(): (request: Request) => Promise<Response> {
  let refused = false;
  const CALLER_RATE_LIMITER: RateLimit = {
    limit: () => {
      const success = refused;
      refused = true;
      return Promise.resolve({ success });
    },
  };
  return (request) =>
    worker.fetch(
      request as WorkerRequest,
      { ...env, CALLER_RATE_LIMITER },
      createExecutionContext(),
    );
}

describe("the guidance of every error code", () => {
  it("is something an agent can act on", () => {
    expect(auditGuidance(docs)).toEqual([]);
  });

  it("leads the scripted agent to the recovery each code needs", () => {
    for (const code of ERROR_CODES) {
      const { retryable, hint } = ERROR_GUIDANCE[code];
      expect(
        decide({
          code,
          status: 0,
          retryable,
          hint,
          retryAfter: null,
          details: {},
        }).recovery,
        code,
      ).toBe(EXPECTED_RECOVERY[code]);
    }
  });

  it("fails a hint an agent could not act on", () => {
    const weak = {
      ...ERROR_GUIDANCE,
      promotion_refused: {
        retryable: false,
        hint: "The copy cannot be put into service as it is.",
      },
      lease_held: {
        retryable: true,
        hint: `Wait for the lease, then retry; ${"x".repeat(MAX_HINT_LENGTH)}.`,
      },
      forbidden: {
        retryable: false,
        hint: "Fix the scope: GET /whoami/scope lists it, with its scopeLimit.",
      },
    };
    expect(
      auditGuidance(
        { ...docs, agents: docs.agents.replace(/`stale_map`/g, "stale map") },
        weak,
      ),
    ).toEqual([
      "forbidden: the hint names /whoami/scope, which is no route",
      "forbidden: the hint names scopeLimit, which docs/api.md does not",
      "stale_map: docs/agents.md does not name it",
      "promotion_refused: not retryable, and the hint names no action",
      `lease_held: the hint is ${weak.lease_held.hint.length} characters, over ${MAX_HINT_LENGTH}`,
    ]);
  });
});

describe("a scripted agent over MCP", () => {
  it("recovers from every error code, in few steps", async ({ task }) => {
    const scores = await runAgentEval({
      origin: ORIGIN,
      fetch: (request) => exports.default.fetch(request),
      fetchRateLimitedOnce: rateLimitedOnce(),
      adminToken: env.ADMIN_TOKEN,
      apiToken: env.API_TOKEN,
      run: crypto.randomUUID().slice(0, 6),
    });
    // For scripts/agent-eval.mjs, which reads it from the JSON report
    // (output inside workerd does not reach the terminal).
    (task.meta as { scorecard?: string }).scorecard = formatScorecard(scores);
    expect(scores.map((score) => score.code)).toEqual([...ERROR_CODES]);
    expect(
      scores.filter((score) => !score.pass),
      formatScorecard(scores),
    ).toEqual([]);
    // The codes the brief of the evaluation names are brought about for
    // real, not injected (slot_migrating aside: a slot move mid-call).
    const live = new Set(
      scores.filter((score) => score.live).map((score) => score.code),
    );
    for (const code of [
      "rate_limited",
      "client_suspended",
      "budget_exceeded",
      "precondition_failed",
      "transaction_conflict",
      "schema_violation",
      "changeset_required",
      "lease_lost",
      "read_only",
      "keys_not_colocated",
      "forbidden",
      "not_found",
    ]) {
      expect(live.has(code as never), code).toBe(true);
    }
  });
});
