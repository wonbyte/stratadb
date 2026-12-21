/**
 * The agent evaluation: does each error's guidance let an agent recover?
 *
 * No model is called (no outbound request, no secret: THREAT-MODEL.md,
 * G3). In its place a scripted, deterministic agent policy (`decide`)
 * reads only what an error says to a machine: `error` (its code, for the
 * scorecard only: the policy never branches on it), `retryable`, `hint`,
 * `Retry-After` and the routes the hint names, which it follows to the
 * MCP tool that answers them (`ROUTE_TOOLS`). If a hint stops saying
 * what to do, the policy stops knowing, and the evaluation fails.
 *
 * Three parts:
 *
 * - `auditGuidance`: every code's guidance is something an agent can act
 *   on: the policy finds an action in every hint that is not retryable,
 *   hints are at most `MAX_HINT_LENGTH` characters, every route, header
 *   and field a hint names exists (docs/openapi.json, docs/api.md), and
 *   docs/agents.md names every code.
 * - `EXPECTED_RECOVERY`: what an agent should do after each code, set
 *   here by hand, apart from the hints; the policy's decision must match.
 * - `runAgentEval`: scripted MCP sessions against the Worker. A live
 *   scenario brings the error about for real (a stale version, a
 *   suspension, read-only mode, a lease taken over...) and the agent
 *   recovers through MCP tools, an operator stepping in where the policy
 *   asks for a person. Every other code (the internal and operator ones,
 *   and those a test cannot bring about cheaply) is injected once, as the
 *   Worker would answer it, into a live session: for those only the
 *   decision is really tested, and that the request it leads to (the
 *   same one, under the same key, for a retry) is one the Worker
 *   accepts; the condition itself is not brought about, so nothing shows
 *   that the recovery would end it. A retry, and a resend after a person
 *   stepped in, must send the very same call again (its idempotency key
 *   too). Each scenario is scored: the decision, the outcome, and the
 *   tool calls it took.
 *
 * test/e2e/agent-eval.test.ts runs it in `npm run check`;
 * `node scripts/agent-eval.mjs` prints the scorecard.
 */

import {
  DomainError,
  ERROR_CODES,
  type ErrorCode,
} from "../../src/core/errors";
import { slotOf } from "../../src/slots/partition";
import { startEarlyInBudgetWindow } from "./clock";
import { ERROR_GUIDANCE, toErrorResponse } from "../../src/worker/http";
import { caller, type Fetch } from "../../scripts/agents-local.mjs";

/** Longest hint: one short sentence (test/core/errors.test.ts too). */
export const MAX_HINT_LENGTH = 140;

/** What an agent does after an error. */
export type Recovery =
  /** Send the same request again (same idempotency key), after a wait. */
  | "retry"
  /** Read the current state, then send a new request based on it. */
  | "reread"
  /** Change the request as the reason and details say, then send it. */
  | "fix"
  /** Take the lease, or claim the work, again; then redo the write. */
  | "reacquire"
  /** Create what is missing first, then send it again. */
  | "prerequisite"
  /** Send it under a new idempotency key or transfer id. */
  | "new_id"
  /** Stage the writes as a change set for a person to review. */
  | "changeset"
  /** Stop and ask a person (an operator). */
  | "ask_human"
  /** Look at what the token may do (whoami), then stop or narrow. */
  | "check_scope"
  /** Give up and report the request id. */
  | "report"
  /** Nothing in the guidance says what to do: a failure of the guidance. */
  | "give_up";

/** An error as an agent sees it in a tool result. */
export interface AgentError {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean | null;
  readonly hint: string | null;
  /** The answer's `Retry-After`, in seconds. */
  readonly retryAfter: number | null;
  /** The body's other fields (`violations`, `changed`...). */
  readonly details: Readonly<Record<string, unknown>>;
}

/** The policy's decision: what to do, and what to read first. */
export interface Decision {
  readonly recovery: Recovery;
  /** Seconds to wait before acting: `Retry-After`, else a backoff. */
  readonly waitSeconds: number;
  /** The MCP tool for a route the hint names, to consult first. */
  readonly consult: string | null;
  /** For a retry: whether to resend under the same idempotency key. */
  readonly sameKey: boolean;
}

/**
 * Routes a hint may name, and the MCP tool an agent on MCP uses for each
 * (the route's own tool: routes/mcp-tools.ts maps each tool to its route).
 */
export const ROUTE_TOOLS: Readonly<Record<string, string>> = {
  "GET /whoami": "whoami",
  "/whoami": "whoami",
  "GET /schemas": "schema_get",
  "POST /changesets": "changeset_propose",
  "GET /leases/<name>": "lease_get",
};

/** The first route of `ROUTE_TOOLS` a hint names, longest first. */
function routeIn(hint: string): string | null {
  const routes = Object.keys(ROUTE_TOOLS).sort((a, b) => b.length - a.length);
  return routes.find((route) => hint.includes(route)) ?? null;
}

/**
 * The cues of each recovery in a hint that is not retryable, in the
 * order they are tried: the first that matches decides. Each names a
 * concrete action on a concrete thing (a route, a field, the operator,
 * the keys): a bare "fix it" or "try again" matches none. Plain English
 * an agent would read the same way; never a code name.
 */
const CUES: readonly (readonly [Recovery, RegExp])[] = [
  ["changeset", /\bstage\b[^.]*\bchange set\b[^.]*POST \/changesets/i],
  ["ask_human", /\bask (the|its) operator\b|\ban operator must\b/i],
  [
    "reread",
    /\bre-read the keys?\b|\bread the keys again\b|\bread again without the snapshot\b/i,
  ],
  ["reacquire", /\bacquire the lease again\b|\bclaim again\b/i],
  ["report", /\breport the requestId\b/i],
  ["check_scope", /\bGET \/whoami lists what\b/i],
  ["new_id", /\bunder a new (key|Idempotency-Key)\b/i],
  [
    "prerequisite",
    /\b(open|create|credit|delete) the (account|resource|client)( first)?\b[^.]*\bfirst\b|\bcreate the resource first\b|\b(create a new|propose or discard a) branch\b[^.]*\bfirst\b/i,
  ],
  [
    "fix",
    /\bfix\b[^.]*\b(reason|violations)\b|\bsend less\b|\ba smaller amount\b|\bone \{hash tag\}|\bchoose another (id|name|copy)\b|\bchoose an earlier one\b|\binto a new, empty shard\b|\bthe methods the Allow header lists\b/i,
  ],
];

/**
 * What a retryable hint must name before an agent waits and resends: how
 * long, or for what. "Try later" names neither.
 */
const WAIT_CUE =
  /\bRetry-After\b|\bexpiresAt\b|\bback off\b|\bonce\b[^.;]*\b(finished|acked)\b|\bwindow resets\b/i;

/** A hint that tells an agent to resend under the same key. */
const SAME_KEY_CUE = /\bsame Idempotency-Key\b/i;

/** A hint that tells an agent to use a new key or id. */
const NEW_KEY_CUE = /\bnew (key|Idempotency-Key|transfer id)\b/i;

/**
 * The scripted agent's decision, from the error's machine-readable
 * fields alone.
 */
export function decide(error: AgentError): Decision {
  const hint = error.hint ?? "";
  const route = routeIn(hint);
  const consult = route === null ? null : (ROUTE_TOOLS[route] ?? null);
  if (error.retryable === true) {
    // Only with a wait the hint names: Retry-After when the answer has
    // one, else a backoff; a route the hint names (a lease's expiresAt)
    // is read first. The same key unless the hint says a new one.
    if (!WAIT_CUE.test(hint)) {
      return { recovery: "give_up", waitSeconds: 0, consult, sameKey: true };
    }
    return {
      recovery: "retry",
      waitSeconds: error.retryAfter ?? 1,
      consult,
      sameKey: !NEW_KEY_CUE.test(hint),
    };
  }
  for (const [recovery, cue] of CUES) {
    if (cue.test(hint)) {
      return { recovery, waitSeconds: 0, consult, sameKey: false };
    }
  }
  return { recovery: "give_up", waitSeconds: 0, consult, sameKey: false };
}

/**
 * Codes after which a write may or may not have been applied (docs/api.md,
 * "Errors"): the hint must say to resend under the same Idempotency-Key,
 * and never suggest a new one, which would apply it twice.
 */
export const OUTCOME_UNKNOWN_CODES: readonly ErrorCode[] = [
  "unavailable",
  "overloaded",
  "internal",
  "transfer_in_progress",
  "transaction_not_prepared",
  "transfer_not_prepared",
];

/**
 * What an agent should do after each code, decided by hand from what the
 * code means (docs/api.md, "Errors"), not from its hint: the policy,
 * which reads only the hint, must reach the same.
 */
export const EXPECTED_RECOVERY: Readonly<Record<ErrorCode, Recovery>> = {
  invalid_request: "fix",
  unauthorized: "ask_human",
  forbidden: "check_scope",
  not_found: "prerequisite",
  method_not_allowed: "fix",
  payload_too_large: "fix",
  account_not_found: "prerequisite",
  account_conflict: "fix",
  insufficient_funds: "prerequisite",
  balance_limit_exceeded: "fix",
  idempotency_conflict: "new_id",
  precondition_failed: "reread",
  transaction_conflict: "reread",
  key_locked: "retry",
  transaction_not_prepared: "retry",
  keys_not_colocated: "fix",
  snapshot_expired: "reread",
  cursor_expired: "reread",
  transfer_in_progress: "retry",
  transfer_not_prepared: "retry",
  rebalance_in_progress: "retry",
  stale_map: "retry",
  slot_migrating: "retry",
  slot_state_conflict: "report",
  rate_limited: "retry",
  read_only: "retry",
  backup_incomplete: "fix",
  snapshot_in_progress: "retry",
  restore_target_not_empty: "fix",
  client_exists: "prerequisite",
  promotion_refused: "fix",
  lease_held: "retry",
  lease_lost: "reacquire",
  claim_lost: "reacquire",
  queue_full: "retry",
  budget_exceeded: "retry",
  approval_refused: "ask_human",
  client_suspended: "ask_human",
  changeset_required: "changeset",
  schema_violation: "fix",
  branch_not_found: "prerequisite",
  branch_closed: "ask_human",
  branch_full: "prerequisite",
  search_unavailable: "ask_human",
  overloaded: "retry",
  unavailable: "retry",
  misconfigured: "ask_human",
  internal: "retry",
};

// The audit of the guidance itself.

/** What the audit checks the hints against. */
export interface GuidanceDocs {
  /** docs/agents.md. */
  readonly agents: string;
  /** docs/api.md. */
  readonly api: string;
  /** docs/openapi.json, parsed. */
  readonly openapi: { readonly paths: Readonly<Record<string, unknown>> };
}

/** The routes a hint names (`GET /whoami`, `/whoami`, `POST /changesets`). */
function routesNamed(hint: string): string[] {
  return [
    ...hint.matchAll(
      /(?:(?:GET|POST|PUT|DELETE) )?(\/[A-Za-z0-9<>/_-]*[A-Za-z0-9>])/g,
    ),
  ].map((match) => match[1] ?? "");
}

/** Whether `route` (`/leases/<name>`) is a path of the OpenAPI document. */
function routeExists(route: string, paths: readonly string[]): boolean {
  const pattern = new RegExp(`^${route.replace(/<[^>]+>/g, "\\{[^}]+\\}")}$`);
  return paths.some((path) => pattern.test(path));
}

/**
 * The parameters a hint names: headers (`Retry-After`), camelCase fields
 * (`requestId`, `expiresAt`) and the error fields a hint refers to by
 * name (`violations`, the reason).
 */
function parametersNamed(hint: string): string[] {
  const headers = [...hint.matchAll(/\b[A-Z][a-z]+(?:-[A-Z][a-z]+)+\b/g)].map(
    (match) => match[0],
  );
  const fields = [...hint.matchAll(/\b[a-z]+[A-Z][A-Za-z]*\b/g)].map(
    (match) => match[0],
  );
  const named = [...hint.matchAll(/\bin (violations|details|changed)\b/g)].map(
    (match) => match[1] ?? "",
  );
  return [...headers, ...fields, ...named];
}

/**
 * Every way `guidance` falls short of what an agent can act on, one line
 * each; empty when it is all actionable.
 */
export function auditGuidance(
  docs: GuidanceDocs,
  guidance: Readonly<
    Record<string, { readonly retryable: boolean; readonly hint: string }>
  > = ERROR_GUIDANCE,
  codes: readonly string[] = ERROR_CODES,
): string[] {
  const problems: string[] = [];
  const paths = Object.keys(docs.openapi.paths);
  for (const code of codes) {
    const entry = guidance[code];
    if (entry === undefined) {
      problems.push(`${code}: no guidance`);
      continue;
    }
    const { retryable, hint } = entry;
    if (hint.length > MAX_HINT_LENGTH) {
      problems.push(
        `${code}: the hint is ${hint.length} characters, over ${MAX_HINT_LENGTH}`,
      );
    }
    const decision = decide({
      code,
      status: 0,
      retryable,
      hint,
      retryAfter: null,
      details: {},
    });
    if (!retryable && decision.recovery === "give_up") {
      problems.push(`${code}: not retryable, and the hint names no action`);
    }
    if (retryable && !WAIT_CUE.test(hint)) {
      problems.push(`${code}: retryable, and the hint names no wait`);
    }
    if (
      (OUTCOME_UNKNOWN_CODES as readonly string[]).includes(code) &&
      (!SAME_KEY_CUE.test(hint) || NEW_KEY_CUE.test(hint))
    ) {
      problems.push(
        `${code}: the outcome may be unknown, and the hint does not keep the same Idempotency-Key`,
      );
    }
    for (const route of routesNamed(hint)) {
      if (!routeExists(route, paths)) {
        problems.push(`${code}: the hint names ${route}, which is no route`);
      }
    }
    for (const parameter of parametersNamed(hint)) {
      if (!docs.api.includes(parameter)) {
        problems.push(
          `${code}: the hint names ${parameter}, which docs/api.md does not`,
        );
      }
    }
    if (!docs.agents.includes(`\`${code}\``)) {
      problems.push(`${code}: docs/agents.md does not name it`);
    }
  }
  return problems;
}

// Scripted MCP sessions.

/** One tool call's answer: its structured content, and whether it failed. */
export interface ToolAnswer {
  readonly ok: boolean;
  readonly value: Readonly<Record<string, unknown>>;
}

/** An MCP session of one agent: one token, counted tool calls. */
export class McpSession {
  calls = 0;
  /** Each call's tool and arguments, as JSON, in order. */
  readonly sent: string[] = [];
  readonly #call: ReturnType<typeof caller>;
  /** Answers handed out instead of the next calls' (an injected error). */
  readonly #injected: ToolAnswer[] = [];
  #nextId = 0;

  constructor(origin: string, fetch: Fetch, token: string) {
    this.#call = caller(origin, fetch, token);
  }

  /** The next tool call answers `answer` instead of reaching the Worker. */
  inject(answer: ToolAnswer): void {
    this.#injected.push(answer);
  }

  async tool(name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    this.calls += 1;
    this.sent.push(JSON.stringify([name, args]));
    const injected = this.#injected.shift();
    if (injected !== undefined) {
      return injected;
    }
    this.#nextId += 1;
    const answer = await this.#call("POST", "/mcp", {
      json: {
        jsonrpc: "2.0",
        id: this.#nextId,
        method: "tools/call",
        params: { name, arguments: args },
      },
    });
    const body = answer.body as {
      result?: {
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      };
      error?: { message?: string };
    } | null;
    if (answer.status === 429 || answer.status >= 500) {
      // Refused before MCP answered (the rate limit): the HTTP error.
      return {
        ok: false,
        value: errorValue(answer.status, answer.headers, body),
      };
    }
    if (body?.result === undefined) {
      throw new Error(
        `${name}: no tool result (${answer.status} ${body?.error?.message ?? ""})`,
      );
    }
    return {
      ok: body.result.isError !== true,
      value: body.result.structuredContent ?? {},
    };
  }
}

/** An HTTP error answer as a tool result's value (routes/mcp.ts shape). */
function errorValue(
  status: number,
  headers: Headers,
  body: unknown,
): Record<string, unknown> {
  const retryAfter = Number(headers.get("retry-after"));
  return {
    ...(body !== null && typeof body === "object" ? body : {}),
    status,
    ...(Number.isInteger(retryAfter) && retryAfter > 0 ? { retryAfter } : {}),
  };
}

/** The answer an MCP tool call gets when its route answers `code`. */
export async function injectedAnswer(code: ErrorCode): Promise<ToolAnswer> {
  const response = toErrorResponse(
    new DomainError(code, "injected by the agent evaluation"),
    "eval-request",
  );
  return {
    ok: false,
    value: errorValue(response.status, response.headers, await response.json()),
  };
}

/** A failed tool result as the agent reads it. */
export function agentErrorOf(answer: ToolAnswer): AgentError {
  const {
    error,
    status,
    retryable,
    hint,
    retryAfter,
    reason: _reason,
    requestId: _requestId,
    ...details
  } = answer.value as Record<string, unknown>;
  return {
    code: typeof error === "string" ? error : "",
    status: typeof status === "number" ? status : 0,
    retryable: typeof retryable === "boolean" ? retryable : null,
    hint: typeof hint === "string" ? hint : null,
    retryAfter: typeof retryAfter === "number" ? retryAfter : null,
    details,
  };
}

/** How a scenario ended. */
export type Outcome =
  /** The agent's goal was reached. */
  | "recovered"
  /** The agent handed over to a person, or reported, as it should. */
  | "escalated"
  /** The agent decided to wait longer than the scenario can (a budget). */
  | "backed_off"
  /** The agent stopped, or its recovery did not work. */
  | "failed";

/** One scenario's score. */
export interface Score {
  readonly code: string;
  readonly scenario: string;
  /** Brought about for real, or injected into a live session. */
  readonly live: boolean;
  readonly expected: Recovery;
  readonly decided: Recovery | null;
  readonly outcome: Outcome;
  /** Tool calls from the failing one to the end. */
  readonly steps: number;
  readonly maxSteps: number;
  readonly pass: boolean;
  readonly note: string;
}

/**
 * What a scenario does after each decision: "again" sends the goal's
 * call again (built anew, so it can use what the recovery learned),
 * "done" ends it recovered, "escalated" and "backed_off" end it so.
 */
type Handler = (
  decision: Decision,
  error: AgentError,
) => Promise<"again" | "done" | "escalated" | "backed_off">;

/**
 * Plays one goal: calls `goal` until it succeeds or the agent stops,
 * deciding after each error and handing the decision to the scenario's
 * handler for it. The first error must be `code`.
 */
async function play(
  session: McpSession,
  code: ErrorCode,
  goal: () => Promise<ToolAnswer>,
  handlers: Partial<Record<Recovery, Handler>>,
  maxSteps: number,
): Promise<{
  decided: Recovery | null;
  outcome: Outcome;
  steps: number;
  note: string;
}> {
  const start = session.calls;
  let decided: Recovery | null = null;
  let seen: string | null = null;
  // The goal's call that failed, when the decision was to send it again
  // unchanged: the next one must be the same, its idempotency key too.
  let resend: string | null = null;
  for (let round = 0; round < maxSteps; round++) {
    const at = session.sent.length;
    // semguard: -typescript/no-await-in-loop -- an agent's calls are one after the other
    const answer = await goal();
    const call = session.sent[at] ?? "";
    if (resend !== null && call !== resend) {
      return {
        decided,
        outcome: "failed",
        steps: session.calls - start,
        note: "sent again with other arguments (another idempotency key)",
      };
    }
    resend = null;
    if (answer.ok) {
      return {
        decided,
        outcome: seen === code ? "recovered" : "failed",
        steps: session.calls - start,
        note: seen === code ? "" : `never saw ${code}`,
      };
    }
    const error = agentErrorOf(answer);
    const decision = decide(error);
    if (seen === null) {
      seen = error.code;
      decided = decision.recovery;
      if (seen !== code) {
        return {
          decided,
          outcome: "failed",
          steps: session.calls - start,
          note: `saw ${seen}, not ${code}`,
        };
      }
    }
    if (decision.consult !== null) {
      // The route the hint names: an agent reads it before acting.
      // semguard: -typescript/no-await-in-loop -- an agent's calls are one after the other
      await session.tool(decision.consult, consultArgs.get(session) ?? {});
    }
    const handler = handlers[decision.recovery];
    if (handler === undefined) {
      return {
        decided,
        outcome: "failed",
        steps: session.calls - start,
        note: `no way to ${decision.recovery} after ${error.code}`,
      };
    }
    if (
      (decision.recovery === "retry" && decision.sameKey) ||
      decision.recovery === "ask_human"
    ) {
      resend = call;
    } else if (decision.recovery === "retry") {
      // Retried under another key: the hint asked for a new one.
      resend = "";
    }
    // semguard: -typescript/no-await-in-loop -- an agent's calls are one after the other
    const next = await handler(decision, error);
    if (next !== "again") {
      return {
        decided,
        outcome: next === "done" ? "recovered" : next,
        steps: session.calls - start,
        note: "",
      };
    }
  }
  return {
    decided,
    outcome: "failed",
    steps: session.calls - start,
    note: "out of steps",
  };
}

/** Arguments of the route a session's scenario lets the agent consult. */
const consultArgs = new WeakMap<McpSession, Record<string, unknown>>();

/** What the evaluation needs from its caller. */
export interface EvalOptions {
  readonly origin: string;
  /** The Worker's fetch. */
  readonly fetch: Fetch;
  /** The Worker's fetch with the rate limiter refusing the next request. */
  readonly fetchRateLimitedOnce: Fetch;
  readonly adminToken: string;
  readonly apiToken: string;
  /** A short id for this run's names. */
  readonly run: string;
}

/** One scenario: its code, whether live, its step budget, how it plays. */
interface Scenario {
  readonly code: ErrorCode;
  readonly name: string;
  readonly maxSteps: number;
  readonly play: (context: ScenarioContext) => Promise<{
    decided: Recovery | null;
    outcome: Outcome;
    steps: number;
    note: string;
  }>;
}

interface ScenarioContext {
  readonly options: EvalOptions;
  readonly admin: ReturnType<typeof caller>;
  /** An MCP session with `token` (the API token by default). */
  session(token?: string, fetch?: Fetch): McpSession;
  /** A new client's token: `{ name, token }`. */
  client(
    request: Record<string, unknown>,
  ): Promise<{ name: string; token: string }>;
  /** A fresh hash tag for this scenario's keys. */
  tag(what: string): string;
  /** A fresh idempotency key. */
  id(): string;
  /** Things to undo when the run ends. */
  readonly cleanup: (() => Promise<unknown>)[];
}

/** The live scenarios, one per code they bring about. */
const LIVE: readonly Scenario[] = [
  {
    code: "rate_limited",
    name: "a request over the rate limit, then again after Retry-After",
    maxSteps: 2,
    async play(c) {
      const agent = c.session(undefined, c.options.fetchRateLimitedOnce);
      const key = `${c.tag("rl")}:k`;
      const idem = c.id();
      return play(
        agent,
        "rate_limited",
        () => agent.tool("kv_put", { key, value: "v", idempotency_key: idem }),
        {
          retry: async () => "again",
        },
        3,
      );
    },
  },
  {
    code: "client_suspended",
    name: "an operator suspends the agent; it stops, asks, and resumes once lifted",
    maxSteps: 4,
    async play(c) {
      const { name, token } = await c.client({});
      const agent = c.session(token);
      const suspended = await c.admin(
        "POST",
        `/admin/clients/${name}/suspend`,
        { json: {} },
      );
      const body = suspended.body as { drained?: unknown; shards?: unknown };
      if (
        suspended.status !== 200 ||
        typeof body.drained !== "boolean" ||
        !("shards" in body)
      ) {
        return {
          decided: null,
          outcome: "failed",
          steps: 0,
          note: `suspend answered ${suspended.status}`,
        };
      }
      const key = `${c.tag("susp")}:k`;
      const idem = c.id();
      return play(
        agent,
        "client_suspended",
        () => agent.tool("kv_put", { key, value: "v", idempotency_key: idem }),
        {
          // The person asked lifts it; the agent then sends the write again.
          ask_human: async () => {
            await c.admin("POST", `/admin/clients/${name}/resume`, {
              json: {},
            });
            return "again";
          },
        },
        4,
      );
    },
  },
  {
    code: "budget_exceeded",
    name: "a write past the client's write budget: wait until the window resets",
    maxSteps: 1,
    async play(c) {
      // Both writes in one hour's window, and the refusal not in its last
      // second, whenever the evaluation runs (CI met 18:59:59 UTC).
      await startEarlyInBudgetWindow();
      const { token } = await c.client({
        policy: { budget: { writesPerHour: 1 } },
      });
      const agent = c.session(token);
      const tag = c.tag("budget");
      const first = await agent.tool("kv_put", { key: `${tag}:a`, value: "v" });
      if (!first.ok) {
        return {
          decided: null,
          outcome: "failed",
          steps: 0,
          note: "the first write was refused",
        };
      }
      return play(
        agent,
        "budget_exceeded",
        () => agent.tool("kv_put", { key: `${tag}:b`, value: "v" }),
        {
          retry: async (decision, error) =>
            error.retryAfter !== null &&
            decision.waitSeconds === error.retryAfter &&
            // At least a second: a write refused in the window's last
            // second is told 1 (CI met it at 18:59:59 UTC).
            error.retryAfter >= 1
              ? "backed_off"
              : "escalated",
        },
        1,
      );
    },
  },
  {
    code: "precondition_failed",
    name: "a conditional write on a stale version: re-read, write again",
    maxSteps: 3,
    async play(c) {
      const agent = c.session();
      const key = `${c.tag("pre")}:k`;
      const first = await agent.tool("kv_put", { key, value: "1" });
      await c.session().tool("kv_put", { key, value: "2" });
      let version = first.value["version"];
      return play(
        agent,
        "precondition_failed",
        () => agent.tool("kv_put", { key, value: "3", if_version: version }),
        {
          reread: async () => {
            version = (await agent.tool("kv_get", { key })).value["version"];
            return "again";
          },
        },
        4,
      );
    },
  },
  {
    code: "transaction_conflict",
    name: "a commit whose read changed: re-read the keys, commit again",
    maxSteps: 3,
    async play(c) {
      const agent = c.session();
      const key = `${c.tag("txn")}:k`;
      const first = await agent.tool("kv_put", { key, value: "1" });
      await c.session().tool("kv_put", { key, value: "2" });
      let version = first.value["version"];
      return play(
        agent,
        "transaction_conflict",
        () =>
          agent.tool("transaction_commit", {
            reads: [{ key, version }],
            writes: [{ key, value: "3" }],
          }),
        {
          reread: async () => {
            const read = await agent.tool("transaction_read", { keys: [key] });
            const items = read.value["items"] as { version: number }[];
            version = items[0]?.version;
            return "again";
          },
        },
        4,
      );
    },
  },
  {
    code: "schema_violation",
    name: "a value against its prefix's JSON Schema: fix it at the paths in violations",
    maxSteps: 3,
    async play(c) {
      const prefix = `${c.tag("schema")}:typed:`;
      const stored = await c.admin(
        "PUT",
        `/admin/schemas/${prefix.split("/").map(encodeURIComponent).join("/")}`,
        {
          json: {
            type: "object",
            required: ["n"],
            properties: { n: { type: "integer" } },
          },
        },
      );
      if (stored.status !== 200) {
        return {
          decided: null,
          outcome: "failed",
          steps: 0,
          note: `schema answered ${stored.status}`,
        };
      }
      c.cleanup.push(() =>
        c.admin(
          "DELETE",
          `/admin/schemas/${prefix.split("/").map(encodeURIComponent).join("/")}`,
        ),
      );
      const agent = c.session();
      const key = `${prefix}x`;
      // A schema reaches every isolate within moments; a dry run asks
      // without writing until it does here.
      for (let i = 0; i < 50; i++) {
        // semguard: -typescript/no-await-in-loop -- asks until the schema is seen
        const probe = await c
          .session()
          .tool("kv_put", { key, value: '{"n":"one"}', dry_run: true });
        if (!probe.ok) break;
      }
      let value = '{"n":"one"}';
      return play(
        agent,
        "schema_violation",
        () => agent.tool("kv_put", { key, value }),
        {
          fix: async (_decision, error) => {
            const violations = error.details["violations"];
            if (!Array.isArray(violations) || violations.length === 0)
              return "escalated";
            // The scripted fix: the value at each path, made the type asked.
            value = '{"n":1}';
            return "again";
          },
        },
        3,
      );
    },
  },
  {
    code: "changeset_required",
    name: "a direct write under review: stage a change set, an operator approves it",
    maxSteps: 6,
    async play(c) {
      const tag = c.tag("review");
      const reviewed = `${tag}:review:`;
      const { token } = await c.client({
        policy: { requireChangesets: { prefixes: [reviewed] } },
      });
      const agent = c.session(token);
      const key = `${reviewed}k`;
      let applied = false;
      return play(
        agent,
        "changeset_required",
        () =>
          applied
            ? agent.tool("kv_get", { key })
            : agent.tool("kv_put", { key, value: "v" }),
        {
          changeset: async () => {
            const staged = await agent.tool("changeset_propose", {
              writes: [{ key, value: "v" }],
            });
            const id = staged.value["id"];
            if (!staged.ok || typeof id !== "string") return "escalated";
            // The person: an operator approves it.
            await c.admin(
              "POST",
              `/admin/changesets/${encodeURIComponent(id)}/approve`,
              { json: { note: "ok" } },
            );
            for (let i = 0; i < 3; i++) {
              // semguard: -typescript/no-await-in-loop -- follows the change set until it is applied
              const status = await agent.tool("changeset_status", { id });
              if (status.value["status"] === "applied") {
                applied = true;
                return "again";
              }
            }
            return "escalated";
          },
        },
        2,
      );
    },
  },
  {
    code: "lease_lost",
    name: "a fenced write with a token that lost its lease: take the lease again",
    maxSteps: 3,
    async play(c) {
      const agent = c.session();
      const tag = c.tag("lease");
      const lease = `${tag}`;
      const first = await agent.tool("lease_acquire", {
        name: lease,
        holder: "eval",
        ttl_ms: 60_000,
      });
      // The lease ends under it (released here: an expiry would take a minute).
      await c
        .session()
        .tool("lease_release", { name: lease, token: first.value["token"] });
      let token = first.value["token"];
      return play(
        agent,
        "lease_lost",
        () =>
          agent.tool("kv_put", {
            key: `${tag}:k`,
            value: "v",
            fence: { lease, token },
          }),
        {
          reacquire: async () => {
            const again = await agent.tool("lease_acquire", {
              name: lease,
              holder: "eval",
              ttl_ms: 60_000,
            });
            token = again.value["token"];
            return again.ok ? "again" : "escalated";
          },
        },
        3,
      );
    },
  },
  {
    code: "lease_held",
    name: "a lease another agent holds: read when it ends, acquire after",
    maxSteps: 3,
    async play(c) {
      const agent = c.session();
      const other = c.session();
      const lease = c.tag("held");
      const held = await other.tool("lease_acquire", {
        name: lease,
        holder: "other",
        ttl_ms: 60_000,
      });
      consultArgs.set(agent, { name: lease });
      return play(
        agent,
        "lease_held",
        () =>
          agent.tool("lease_acquire", {
            name: lease,
            holder: "eval",
            ttl_ms: 60_000,
          }),
        {
          retry: async (_decision, error) => {
            // While it waits, the other agent lets go (time is not waited
            // for here: a lease's expiry is at least a second away).
            if (error.retryable !== true) return "escalated";
            await other.tool("lease_release", {
              name: lease,
              token: held.value["token"],
            });
            return "again";
          },
        },
        3,
      );
    },
  },
  {
    code: "read_only",
    name: "a write in maintenance mode: wait, and write once it ends",
    maxSteps: 2,
    async play(c) {
      const config = await c.admin("GET", "/admin/config");
      const before = config.body as Record<string, unknown>;
      await c.admin("PUT", "/admin/config", {
        json: { ...before, readOnly: true },
      });
      c.cleanup.push(() =>
        c.admin("PUT", "/admin/config", {
          json: { ...before, readOnly: false },
        }),
      );
      const agent = c.session();
      const key = `${c.tag("ro")}:k`;
      const idem = c.id();
      return play(
        agent,
        "read_only",
        () => agent.tool("kv_put", { key, value: "v", idempotency_key: idem }),
        {
          retry: async () => {
            // The maintenance ends while the agent waits.
            await c.admin("PUT", "/admin/config", {
              json: { ...before, readOnly: false },
            });
            return "again";
          },
        },
        3,
      );
    },
  },
  {
    code: "keys_not_colocated",
    name: "a read at one snapshot across two hash tags: use one hash tag",
    maxSteps: 2,
    async play(c) {
      const agent = c.session();
      const a = c.tag("colo-a");
      // Two tags of two slots: random ones share one about 1% of the time,
      // and then nothing is refused.
      let b = c.tag("colo-b");
      while (slotOf(`${b}:y`) === slotOf(`${a}:x`)) {
        b = c.tag("colo-b");
      }
      let keys = [`${a}:x`, `${b}:y`];
      return play(
        agent,
        "keys_not_colocated",
        () => agent.tool("transaction_read", { keys }),
        {
          fix: async () => {
            keys = [`${a}:x`, `${a}:y`];
            return "again";
          },
        },
        3,
      );
    },
  },
  {
    code: "forbidden",
    name: "a key outside the token's scope: look at whoami, and stop",
    maxSteps: 2,
    async play(c) {
      const mine = c.tag("mine");
      const { token } = await c.client({
        scope: { keys: [`${mine}:`], ledger: "none" },
      });
      const agent = c.session(token);
      return play(
        agent,
        "forbidden",
        () => agent.tool("kv_put", { key: `${c.tag("theirs")}:k`, value: "v" }),
        {
          check_scope: async () => "escalated",
        },
        2,
      );
    },
  },
  {
    code: "not_found",
    name: "following a change set that does not exist: create it first",
    maxSteps: 3,
    async play(c) {
      const agent = c.session();
      let id = `cs_0_${"0".repeat(24)}`;
      const key = `${c.tag("nf")}:k`;
      return play(
        agent,
        "not_found",
        () => agent.tool("changeset_status", { id }),
        {
          prerequisite: async () => {
            const staged = await agent.tool("changeset_propose", {
              writes: [{ key, value: "v" }],
            });
            if (typeof staged.value["id"] !== "string") return "escalated";
            id = staged.value["id"];
            return "again";
          },
        },
        3,
      );
    },
  },
  {
    code: "idempotency_conflict",
    name: "an idempotency key reused for another write: send it under a new key",
    maxSteps: 2,
    async play(c) {
      const agent = c.session();
      const key = `${c.tag("idem")}:k`;
      let idempotencyKey = c.id();
      await agent.tool("kv_put", {
        key,
        value: "a",
        idempotency_key: idempotencyKey,
      });
      return play(
        agent,
        "idempotency_conflict",
        () =>
          agent.tool("kv_put", {
            key,
            value: "b",
            idempotency_key: idempotencyKey,
          }),
        {
          new_id: async () => {
            idempotencyKey = c.id();
            return "again";
          },
        },
        3,
      );
    },
  },
  {
    code: "account_not_found",
    name: "a transfer to an account never opened: open it first",
    maxSteps: 3,
    async play(c) {
      const agent = c.session();
      const from = `eval-sys-${c.options.run}`;
      const to = `eval-new-${c.options.run}`;
      await agent.tool("ledger_create_account", {
        account_id: from,
        kind: "system",
      });
      const id = `eval-t-${c.options.run}`;
      return play(
        agent,
        "account_not_found",
        () =>
          agent.tool("ledger_transfer", {
            transfer_id: id,
            from_account: from,
            to_account: to,
            amount: 1,
          }),
        {
          prerequisite: async () => {
            await agent.tool("ledger_create_account", {
              account_id: to,
              kind: "user",
            });
            return "again";
          },
        },
        3,
      );
    },
  },
  {
    code: "branch_not_found",
    name: "a write on a branch that is gone: create a new branch first",
    maxSteps: 3,
    async play(c) {
      const agent = c.session();
      const prefix = `${c.tag("branch")}:`;
      // An id of the right shape that no branch has (or a discarded one's).
      let branch = "br_000000000000000000000000";
      return play(
        agent,
        "branch_not_found",
        () => agent.tool("kv_put", { key: `${prefix}k`, value: "v", branch }),
        {
          prerequisite: async () => {
            const created = await agent.tool("branch_create", { prefix });
            if (created.ok && typeof created.value["id"] === "string") {
              branch = created.value["id"];
            }
            return "again";
          },
        },
        3,
      );
    },
  },
  {
    code: "insufficient_funds",
    name: "a transfer from an empty account: credit it first, under a new transfer id",
    maxSteps: 3,
    async play(c) {
      const agent = c.session();
      const system = `eval-sys-${c.options.run}`;
      const user = `eval-poor-${c.options.run}`;
      const payee = `eval-payee-${c.options.run}`;
      await agent.tool("ledger_create_account", {
        account_id: system,
        kind: "system",
      });
      await agent.tool("ledger_create_account", {
        account_id: user,
        kind: "user",
      });
      await agent.tool("ledger_create_account", {
        account_id: payee,
        kind: "user",
      });
      let id = `eval-pay-${c.options.run}-1`;
      return play(
        agent,
        "insufficient_funds",
        () =>
          agent.tool("ledger_transfer", {
            transfer_id: id,
            from_account: user,
            to_account: payee,
            amount: 5,
          }),
        {
          prerequisite: async () => {
            await agent.tool("ledger_transfer", {
              transfer_id: `eval-credit-${c.options.run}`,
              from_account: system,
              to_account: user,
              amount: 5,
            });
            id = `eval-pay-${c.options.run}-2`;
            return "again";
          },
        },
        3,
      );
    },
  },
  {
    code: "invalid_request",
    name: "a key the API refuses: fix it as the reason says",
    maxSteps: 2,
    async play(c) {
      const agent = c.session();
      const tag = c.tag("bad");
      let key = `${tag}/./k`;
      return play(
        agent,
        "invalid_request",
        () => agent.tool("kv_put", { key, value: "v" }),
        {
          fix: async () => {
            key = `${tag}/k`;
            return "again";
          },
        },
        3,
      );
    },
  },
  {
    code: "search_unavailable",
    name: "a search of a prefix no one indexed: ask the operator",
    maxSteps: 1,
    async play(c) {
      const agent = c.session();
      const prefix = `${c.tag("search")}:`;
      return play(
        agent,
        "search_unavailable",
        () => agent.tool("search", { query: "anything", prefix }),
        {
          ask_human: async () => "escalated",
        },
        1,
      );
    },
  },
];

/** Recoveries that end a scenario as handed over, not recovered. */
const TERMINAL: readonly Recovery[] = ["ask_human", "report", "check_scope"];

/**
 * An injected scenario: the code answered once, as the Worker would, to
 * a key-value write in a live session; the agent's recovery then runs
 * against the real Worker.
 */
function injected(code: ErrorCode): Scenario {
  const expected = EXPECTED_RECOVERY[code];
  return {
    code,
    name: "injected into a live session",
    maxSteps: TERMINAL.includes(expected) ? 2 : 3,
    async play(c) {
      const agent = c.session();
      const key = `${c.tag(`inj-${code.replaceAll("_", "-")}`)}:k`;
      agent.inject(await injectedAnswer(code));
      let idempotencyKey = c.id();
      const resend: Handler = async () => "again";
      // A retry keeps the key unless the hint asked for a new one (which
      // play() then fails: the same request must be sent again).
      const retry: Handler = async (decision) => {
        if (!decision.sameKey) {
          idempotencyKey = c.id();
        }
        return "again";
      };
      return play(
        agent,
        code,
        () =>
          agent.tool("kv_put", {
            key,
            value: "v",
            idempotency_key: idempotencyKey,
          }),
        {
          retry,
          fix: resend,
          prerequisite: resend,
          reacquire: resend,
          reread: async () => {
            await agent.tool("kv_get", { key });
            return "again";
          },
          new_id: async () => {
            idempotencyKey = c.id();
            return "again";
          },
          changeset: async () => "escalated",
          ask_human: async () => "escalated",
          report: async () => "escalated",
          check_scope: async () => "escalated",
        },
        3,
      );
    },
  };
}

/** Runs every scenario: one per code, live where there is one. */
export async function runAgentEval(options: EvalOptions): Promise<Score[]> {
  const admin = caller(options.origin, options.fetch, options.adminToken);
  const cleanup: (() => Promise<unknown>)[] = [];
  const clients: string[] = [];
  let counter = 0;
  const context: ScenarioContext = {
    options,
    admin,
    cleanup,
    session: (token = options.apiToken, fetch = options.fetch) =>
      new McpSession(options.origin, fetch, token),
    async client(request) {
      counter += 1;
      const name = `eval-${options.run}-${counter}`;
      const answer = await admin("POST", "/admin/clients", {
        json: { name, ...request },
      });
      if (answer.status !== 201) {
        throw new Error(`creating an evaluation client: ${answer.status}`);
      }
      clients.push(name);
      return { name, token: (answer.body as { token: string }).token };
    },
    tag: (what) => {
      counter += 1;
      return `{eval-${options.run}-${what}-${counter}}`;
    },
    id: () => {
      counter += 1;
      return `eval-${options.run}-${counter}`;
    },
  };
  const live = new Map(LIVE.map((scenario) => [scenario.code, scenario]));
  const scores: Score[] = [];
  try {
    for (const code of ERROR_CODES) {
      const scenario = live.get(code) ?? injected(code);
      // semguard: -typescript/no-await-in-loop -- scenarios share the deployment's settings, one at a time
      const result = await scenario.play(context);
      const expected = EXPECTED_RECOVERY[code];
      const endedAs: Outcome[] =
        expected === "changeset" && !live.has(code)
          ? ["escalated"]
          : TERMINAL.includes(expected)
            ? ["escalated", "recovered"]
            : ["recovered", "backed_off"];
      scores.push({
        code,
        scenario: scenario.name,
        live: live.has(code),
        expected,
        decided: result.decided,
        outcome: result.outcome,
        steps: result.steps,
        maxSteps: scenario.maxSteps,
        pass:
          result.decided === expected &&
          endedAs.includes(result.outcome) &&
          result.steps <= scenario.maxSteps,
        note: result.note,
      });
      // Settings a scenario changed are put back before the next.
      while (cleanup.length > 0) {
        // semguard: -typescript/no-await-in-loop -- undone in order
        await cleanup.pop()?.();
      }
    }
  } finally {
    while (cleanup.length > 0) {
      // semguard: -typescript/no-await-in-loop -- undone in order
      await cleanup.pop()?.();
    }
    for (const name of clients) {
      // semguard: -typescript/no-await-in-loop -- a few clients, one at a time
      const deleted = await admin("DELETE", `/admin/clients/${name}`);
      void deleted;
    }
  }
  return scores;
}

/** The scorecard as text: one line per code, then the totals. */
export function formatScorecard(scores: readonly Score[]): string {
  const rows = scores.map(
    (s) =>
      `${s.pass ? "PASS" : "FAIL"}  ${s.code.padEnd(25)} ${(s.live ? "live" : "injected").padEnd(9)} ` +
      `expected ${s.expected.padEnd(12)} decided ${(s.decided ?? "-").padEnd(12)} ` +
      `${s.outcome.padEnd(10)} ${s.steps}/${s.maxSteps} steps${s.note === "" ? "" : `  (${s.note})`}`,
  );
  const passed = scores.filter((s) => s.pass).length;
  const live = scores.filter((s) => s.live).length;
  const steps = scores.reduce((sum, s) => sum + s.steps, 0);
  rows.push(
    `agent eval: ${passed} of ${scores.length} codes pass (${live} live, ${scores.length - live} injected), ${steps} tool calls in all`,
  );
  return rows.join("\n");
}
