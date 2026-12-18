// Types of scripts/agents-local.mjs, for the test that runs it
// (test/e2e/agents-local.test.ts).

/** Sends one request: the Worker's `fetch`, or a local network's. */
export type Fetch = (request: Request) => Promise<Response>;

/** One step of the agent contract and how it went. */
export interface ConformanceResult {
  readonly step: string;
  readonly ok: boolean;
  /** What was seen: statuses, codes and counts, never a token. */
  readonly detail: string;
}

export const LOCAL_HOSTS: readonly string[];

export const CONFORMANCE_STEPS: readonly string[];

/** The origin of `url` when it names this machine; throws otherwise. */
export function requireLocal(url: string): string;

export function runConformance(options: {
  url: string;
  fetch: Fetch;
  adminToken: string;
  onResult?: (result: ConformanceResult) => void;
}): Promise<ConformanceResult[]>;

export function runPlayground(options: {
  url: string;
  fetch: Fetch;
  adminToken: string;
  say: (actor: string, text: string) => void;
  keep?: boolean;
}): Promise<{ run: string; tag: string; planner: string }>;

/** An answer of `caller`: the body parsed as JSON when it is JSON. */
export interface CallAnswer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

/** A caller with one token, for any origin (the caller checks it). */
export function caller(
  origin: string,
  fetch: Fetch,
  token: string,
): (
  method: string,
  path: string,
  options?: {
    json?: unknown;
    body?: BodyInit | null;
    headers?: Record<string, string>;
  },
) => Promise<CallAnswer>;
