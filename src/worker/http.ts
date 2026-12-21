/**
 * HTTP plumbing for the Worker: the request context, response builders, the
 * single place where errors become HTTP responses, and bounded body readers.
 */

import type {
  ClientPolicy,
  ClientScope,
  CredentialKind,
  Delegation,
} from "./clients";
import { DomainError, RetryLaterError, type ErrorCode } from "../core/errors";
import { errorFields, log } from "../core/log";
import { OverloadedError, RetriesExhaustedError } from "../core/retry";

/** Everything a route handler needs about the current request. */
export interface RequestContext {
  readonly request: Request;
  readonly env: Cloudflare.Env;
  readonly url: URL;
  /** Correlates this request across Worker and shard logs. */
  readonly requestId: string;
  /**
   * The request's W3C trace id (`src/core/observability.ts` `traceOf`):
   * the caller's, from a well-formed `traceparent`, or a new one. Only
   * ever logged, beside `requestId` [I86]. Absent where a context is
   * built outside `fetch` (tests).
   */
  readonly traceId?: string | undefined;
  /** Keeps work going after the response is sent (`ctx.waitUntil`). */
  readonly waitUntil: (work: Promise<unknown>) => void;
  /**
   * Who the request authenticated as, once it has: "admin", "default"
   * (the shared API token) or a client's name (clients.ts). "" before
   * authentication and for /health.
   */
  client: string;
  /**
   * Which kind of credential it authenticated with (clients.ts); null
   * before authentication and for /health.
   */
  auth: CredentialKind | null;
  /** What the token may touch (clients.ts); nothing before authentication. */
  scope: ClientScope;
  /**
   * The operator's guard rails on the client (clients.ts): approvals,
   * budget, delegation. None before authentication and for the shared
   * tokens.
   */
  policy: ClientPolicy;
  /** A child token's own facts (delegation.ts); null for any other. */
  delegation: Delegation | null;
  /**
   * An OAuth caller's grant id (oauth.ts; not a secret): which grant its
   * activity entries name. Absent or null for any other caller.
   */
  grantId?: string | null;
  /**
   * The id of the client record the request's credential was checked
   * against (auth.ts `Caller`, src/core/client-id.ts); absent or null for
   * the shared tokens and before authentication.
   */
  clientId?: string | null;
  /**
   * That record's creation time, absent or null as `clientId` is: passed
   * on beside the id for the release before ids.
   */
  clientCreatedAt?: number | null;
  /**
   * The fingerprint of the `API_TOKEN` value presented (auth.ts `Caller`);
   * absent or null for any other credential.
   */
  secretFingerprint?: string | null;
}

/** A function that answers one route. */
export type Handler = (ctx: RequestContext) => Promise<Response> | Response;

/** Header that carries the request id in both directions. */
export const REQUEST_ID_HEADER = "x-request-id";

/** Largest JSON request body accepted, in bytes. */
export const MAX_JSON_BODY_BYTES = 4_096;

/** Seconds a client is told to wait after a 503. */
const RETRY_AFTER_SECONDS = 1;

/** A client-supplied request id is only trusted if it looks harmless. */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The one mapping from domain error codes to HTTP statuses. Typed as a full
 * record so that adding an error code without a status fails to compile.
 */
export const STATUS_BY_CODE: Readonly<Record<ErrorCode, number>> = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  payload_too_large: 413,
  account_not_found: 404,
  account_conflict: 409,
  insufficient_funds: 422,
  balance_limit_exceeded: 422,
  idempotency_conflict: 409,
  precondition_failed: 412,
  transaction_conflict: 409,
  // A multi-slot transaction has the key prepared; it is decided within
  // moments. The router waits and retries before this reaches a client.
  key_locked: 503,
  transaction_not_prepared: 500,
  keys_not_colocated: 422,
  snapshot_expired: 410,
  // The change feed lost history after the cursor: resync and start over.
  cursor_expired: 410,
  // Reaches a client only if a transfer is retried while its first attempt
  // is still being decided and cannot be joined; retrying later resolves it.
  transfer_in_progress: 503,
  transfer_not_prepared: 500,
  rebalance_in_progress: 409,
  // The next three are routing-internal. The Worker normally resolves them
  // by refreshing its map and retrying; they only reach a client when that
  // is exhausted, and then mean "try again shortly".
  stale_map: 503,
  slot_migrating: 503,
  slot_state_conflict: 500,
  rate_limited: 429,
  read_only: 503,
  backup_incomplete: 409,
  snapshot_in_progress: 409,
  restore_target_not_empty: 409,
  client_exists: 409,
  promotion_refused: 409,
  // Leases and queues (kv/leases.ts, kv/queues.ts).
  lease_held: 409,
  lease_lost: 409,
  claim_lost: 409,
  queue_full: 409,
  // A client's spend or write budget (clients.ts, budget.ts) is used up
  // until its window resets: Retry-After says when.
  budget_exceeded: 429,
  // An operator rejected the transfer's approval, or it expired: nothing
  // moved, and the transfer id answers so until it is forgotten.
  approval_refused: 409,
  // An operator suspended the client (worker/gate.ts): nothing was done,
  // and nothing of it will be until an operator resumes it.
  client_suspended: 403,
  changeset_required: 403,
  schema_violation: 422,
  // Branches of key prefixes (kv/branches.ts).
  branch_not_found: 404,
  branch_closed: 409,
  branch_full: 409,
  search_unavailable: 409,
  overloaded: 503,
  unavailable: 503,
  // The deployment's settings are invalid or contradict its data (the
  // jurisdiction, residency.ts): nothing was done, and nothing will be
  // until an operator fixes them.
  misconfigured: 503,
  internal: 500,
};

/** What every error body says an agent should do next (`ERROR_GUIDANCE`). */
export interface ErrorGuidance {
  /**
   * True only when sending the same request again, unchanged (a write
   * with the same `Idempotency-Key`), after `Retry-After`, can succeed.
   * False when something must change first: the request, the token, the
   * data it was based on, or the deployment's settings.
   */
  readonly retryable: boolean;
  /**
   * One sentence on what to do next. The same for every error of a code,
   * so it never holds what a request named (a key, a path, a token).
   */
  readonly hint: string;
}

/**
 * `retryable` and `hint` for each code, next to its status: typed with
 * `satisfies` over every code, so a new code cannot compile without them.
 * docs/api.md, "Errors", lists them (the tests compare the two).
 */
export const ERROR_GUIDANCE = {
  invalid_request: {
    retryable: false,
    hint: "Fix the request as the reason says, then send it again.",
  },
  unauthorized: {
    retryable: false,
    hint: "Send a valid token as Authorization: Bearer; a revoked or expired one stays refused: ask its operator for a new one.",
  },
  forbidden: {
    retryable: false,
    hint: "This token's scope does not allow this; GET /whoami lists what it may use.",
  },
  not_found: {
    retryable: false,
    hint: "Nothing exists there; check the route, or create the resource first.",
  },
  method_not_allowed: {
    retryable: false,
    hint: "Use one of the methods the Allow header lists.",
  },
  payload_too_large: {
    retryable: false,
    hint: "Send less: GET /whoami lists the size limits.",
  },
  account_not_found: {
    retryable: false,
    hint: "Open the account first (PUT on the account), then send this again.",
  },
  account_conflict: {
    retryable: false,
    hint: "The account exists with another kind; use it as it is or choose another id.",
  },
  insufficient_funds: {
    retryable: false,
    hint: "Nothing moved: credit the account first or transfer a smaller amount, under a new transfer id.",
  },
  balance_limit_exceeded: {
    retryable: false,
    hint: "Nothing moved: transfer a smaller amount, under a new transfer id.",
  },
  idempotency_conflict: {
    retryable: false,
    hint: "That Idempotency-Key was used for a different request; send this one under a new key.",
  },
  precondition_failed: {
    retryable: false,
    hint: "Nothing was written: re-read the key, then write again with its current ETag.",
  },
  transaction_conflict: {
    retryable: false,
    hint: "Nothing was written: re-read the keys, then commit with their current versions under a new Idempotency-Key.",
  },
  key_locked: {
    retryable: true,
    hint: "Nothing was done: retry after the Retry-After header's seconds.",
  },
  transaction_not_prepared: {
    retryable: true,
    hint: "An internal error with the outcome unknown: back off, retry with the same Idempotency-Key, and report the requestId if it repeats.",
  },
  keys_not_colocated: {
    retryable: false,
    hint: "Use keys of one slot together (a fenced write with its lease): one {hash tag}, all on one side of a tenant placement's prefix.",
  },
  snapshot_expired: {
    retryable: false,
    hint: "Read again without the snapshot, which is older than old versions are kept.",
  },
  cursor_expired: {
    retryable: false,
    hint: "The history after that cursor is gone: read the keys again, then follow changes from a new cursor.",
  },
  transfer_in_progress: {
    retryable: true,
    hint: "The outcome is unknown until the first attempt finishes: retry after Retry-After with the same Idempotency-Key.",
  },
  transfer_not_prepared: {
    retryable: true,
    hint: "An internal error with the outcome unknown: back off, retry with the same Idempotency-Key, and report the requestId if it repeats.",
  },
  rebalance_in_progress: {
    retryable: true,
    hint: "One rebalance runs at a time: retry once the running one has finished.",
  },
  stale_map: {
    retryable: true,
    hint: "Nothing was done: retry after the Retry-After header's seconds.",
  },
  slot_migrating: {
    retryable: true,
    hint: "Nothing was done: retry after the Retry-After header's seconds.",
  },
  slot_state_conflict: {
    retryable: false,
    hint: "The slot is not in the state this step needs; read the shard map, and report the requestId if a data request sees this.",
  },
  rate_limited: {
    retryable: true,
    hint: "Slow down: retry after the Retry-After header's seconds, a write with the same Idempotency-Key.",
  },
  read_only: {
    retryable: true,
    hint: "The deployment is in maintenance mode and nothing was written: retry the write after Retry-After; reads still work.",
  },
  backup_incomplete: {
    retryable: false,
    hint: "The backup cannot reach that point; choose an earlier one.",
  },
  snapshot_in_progress: {
    retryable: true,
    hint: "A snapshot is already running: retry once it has finished.",
  },
  restore_target_not_empty: {
    retryable: false,
    hint: "Restore only into a new, empty shard.",
  },
  client_exists: {
    retryable: false,
    hint: "That client name is taken: delete the client first or choose another name.",
  },
  promotion_refused: {
    retryable: false,
    hint: "The copy cannot be put into service as it is: fix what the reason names, or choose another copy.",
  },
  lease_held: {
    retryable: true,
    hint: "Another holder has the lease: GET /leases/<name> shows its expiresAt; acquire again after it, or do other work meanwhile.",
  },
  lease_lost: {
    retryable: false,
    hint: "This token no longer holds the lease and nothing was done: stop the work it guarded, then acquire the lease again for a new token.",
  },
  claim_lost: {
    retryable: false,
    hint: "This claim no longer holds the item and nothing was done: the item may be with another worker; claim again for new work.",
  },
  queue_full: {
    retryable: true,
    hint: "The queue is at its size limit and nothing was added: retry once workers have acked items, or delete dead items.",
  },
  budget_exceeded: {
    retryable: true,
    hint: "Nothing was done: the budget is used up until its window resets; retry after the Retry-After header's seconds.",
  },
  approval_refused: {
    retryable: false,
    hint: "Nothing moved: an operator rejected this transfer or its approval expired; ask the operator, then send it again under a new transfer id.",
  },
  client_suspended: {
    retryable: false,
    hint: "Suspended by an operator; this request did nothing (an earlier one with its Idempotency-Key may have). Stop, ask the operator; see /whoami.",
  },
  changeset_required: {
    retryable: false,
    hint: "Nothing was written: writes under this prefix need review, so stage them as a change set (POST /changesets) and follow it.",
  },
  schema_violation: {
    retryable: false,
    hint: "Nothing was written: fix the value at the paths in violations to match its JSON Schema (GET /schemas), then send it again.",
  },
  branch_not_found: {
    retryable: false,
    hint: "The branch is gone (discarded, expired, dropped by a promotion or a restore) or not yours: create a new branch with POST /branches first.",
  },
  branch_closed: {
    retryable: false,
    hint: "Nothing was written: the branch is proposed, and an operator must decide its change set (GET /changesets/<id>); write on a new branch.",
  },
  branch_full: {
    retryable: false,
    hint: "Nothing was done: a branch holds 16 keys; a client 8 open branches per shard, 64 with proposed ones. Propose or discard a branch first.",
  },
  search_unavailable: {
    retryable: false,
    hint: "Search a prefix an operator indexed, in mode text unless semantic search is set up; or ask the operator to index this one.",
  },
  overloaded: {
    retryable: true,
    hint: "The service is busy and the outcome is unknown: retry after Retry-After with the same Idempotency-Key.",
  },
  unavailable: {
    retryable: true,
    hint: "The outcome is unknown: retry after Retry-After with the same Idempotency-Key.",
  },
  misconfigured: {
    retryable: false,
    hint: "The deployment's settings are invalid and nothing was done; an operator must fix them.",
  },
  internal: {
    retryable: true,
    hint: "An internal error with the outcome unknown: back off, retry with the same Idempotency-Key, and report the requestId if it repeats.",
  },
} as const satisfies Readonly<Record<ErrorCode, ErrorGuidance>>;

/**
 * A new request id. Always generated here, never taken from the client:
 * an id that a client chooses could collide with, or impersonate, another
 * request in the logs. A client's own id is logged next to it (see
 * {@link clientRequestIdOf}).
 */
export function requestIdFor(_request: Request): string {
  return crypto.randomUUID();
}

/** The client's own `x-request-id`, when well formed, for correlation. */
export function clientRequestIdOf(request: Request): string | undefined {
  const supplied = request.headers.get(REQUEST_ID_HEADER);
  return supplied !== null && REQUEST_ID_PATTERN.test(supplied)
    ? supplied
    : undefined;
}

/** Header a client may use to say what it is, for metrics. */
export const CALLER_HEADER = "x-stratadb-caller";
const CALLER_PATTERN = /^[a-z0-9-]{1,32}$/;

/** The client's `x-stratadb-caller`, when well formed; otherwise "". */
export function callerOf(request: Request): string {
  const supplied = request.headers.get(CALLER_HEADER)?.toLowerCase() ?? "";
  return CALLER_PATTERN.test(supplied) ? supplied : "";
}

/** Builds a JSON response. */
export function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return Response.json(body, { status, headers });
}

/**
 * Builds the one error shape every client sees:
 * `{ error, reason, requestId, retryable, hint }` (the last two from
 * `ERROR_GUIDANCE`, fixed per code). Never includes a stack trace.
 */
export function errorResponse(
  code: ErrorCode,
  reason: string,
  requestId: string,
  headers: Record<string, string> = {},
  details: Readonly<Record<string, unknown>> = {},
): Response {
  const guidance: ErrorGuidance = ERROR_GUIDANCE[code];
  const response = jsonResponse(
    STATUS_BY_CODE[code],
    {
      // Before the standard fields, which always win.
      ...details,
      error: code,
      reason,
      requestId,
      retryable: guidance.retryable,
      hint: guidance.hint,
    },
    headers,
  );
  ERROR_CODE_OF.set(response, code);
  return response;
}

/**
 * The code of each error response `errorResponse` built, for the request's
 * metric (`errorCodeOf`), without reading its body. Weak: an entry goes
 * with its response.
 */
const ERROR_CODE_OF = new WeakMap<Response, ErrorCode>();

/**
 * The error code a response was built with by `errorResponse`, or "" for
 * any other response (a success, a JSON-RPC error of /mcp, a response
 * rebuilt from another). A fixed code, never anything the request named.
 */
export function errorCodeOf(response: Response): ErrorCode | "" {
  return ERROR_CODE_OF.get(response) ?? "";
}

/** Extra headers some statuses require. */
function domainErrorHeaders(
  code: ErrorCode,
  retryAfter: Record<string, string>,
): Record<string, string> {
  if (code === "unauthorized") {
    // RFC 9110 requires a 401 to say which authentication scheme to use.
    return { "www-authenticate": "Bearer" };
  }
  // Every 503 and 429 tells the client when to come back.
  const status = STATUS_BY_CODE[code];
  return status === 503 || status === 429 ? retryAfter : {};
}

/**
 * Converts anything a handler threw into an HTTP response.
 *
 *  - DomainError: the mapped status and the error's own reason.
 *  - OverloadedError: 503 with Retry-After; the shard asked for less load.
 *  - RetriesExhaustedError: 503 with Retry-After. The operation's outcome is
 *    UNKNOWN, so the client must retry with the same idempotency key.
 *  - Anything else: a bug. Logged with its stack, reported as a bare 500.
 */
export function toErrorResponse(error: unknown, requestId: string): Response {
  const retryAfter = { "retry-after": String(RETRY_AFTER_SECONDS) };
  if (error instanceof DomainError) {
    const own =
      error instanceof RetryLaterError
        ? {
            "retry-after": String(
              Math.max(1, Math.ceil(error.retryAfterSeconds)),
            ),
          }
        : retryAfter;
    // A client's mistake is its own to see; a 500 is ours, and logged (a
    // 503 is an expected "try again", counted in the metrics instead), by
    // its code: the reason names what the client named (a transfer's
    // account ids, a transaction id), which no log line carries.
    if (STATUS_BY_CODE[error.code] === 500) {
      // semguard: -log-fields-flat -- what a route threw, caught by the caller
      log("error", "request failed", { requestId, ...errorFields(error) });
    }
    return errorResponse(
      error.code,
      error.message,
      requestId,
      domainErrorHeaders(error.code, own),
      error.details,
    );
  }
  if (error instanceof OverloadedError) {
    log("warn", "shard overloaded", { requestId });
    return errorResponse(
      "overloaded",
      "the service is overloaded; retry later",
      requestId,
      retryAfter,
    );
  }
  if (error instanceof RetriesExhaustedError) {
    const attempts: number = error.attempts;
    log("warn", "shard unavailable", {
      requestId,
      attempts,
      // semguard: -log-fields-flat -- the cause of what a route threw, caught by the caller
      ...errorFields(error.cause),
    });
    return errorResponse(
      "unavailable",
      "the request could not be completed and its outcome is unknown; retry with the same idempotency key",
      requestId,
      retryAfter,
    );
  }
  // semguard: -log-fields-flat -- what a route threw, caught by the caller
  log("error", "unhandled error", { requestId, ...errorFields(error) });
  return errorResponse("internal", "internal error", requestId);
}

/**
 * Sends the request to the handler registered for its method, or answers
 * 405 with an Allow header listing the methods the path does support.
 */
export function dispatch(
  ctx: RequestContext,
  handlers: Readonly<Record<string, Handler>>,
): Promise<Response> | Response {
  const method = ctx.request.method;
  const handler = Object.hasOwn(handlers, method)
    ? handlers[method]
    : undefined;
  if (handler !== undefined) {
    return handler(ctx);
  }
  const get = Object.hasOwn(handlers, "GET") ? handlers["GET"] : undefined;
  if (ctx.request.method === "HEAD" && get !== undefined) {
    // What GET would answer, without the body (uptime checks, ETags).
    return Promise.resolve(get(ctx)).then(async (response) => {
      await response.body?.cancel();
      return new Response(null, {
        status: response.status,
        headers: response.headers,
      });
    });
  }
  const allowed = Object.keys(handlers);
  if (get !== undefined) {
    allowed.push("HEAD");
  }
  return errorResponse(
    "method_not_allowed",
    `${ctx.request.method} is not supported on this path`,
    ctx.requestId,
    { allow: allowed.join(", ") },
  );
}

function tooLarge(maxBytes: number): DomainError {
  return new DomainError(
    "payload_too_large",
    `request body exceeds ${maxBytes} bytes`,
  );
}

/**
 * Reads the request body as UTF-8 text, refusing to buffer more than
 * `maxBytes`.
 *
 * Content-Length is checked first as a cheap early exit, but it is only a
 * hint (it can be absent with chunked encoding), so the stream is also
 * counted while reading and cancelled as soon as it goes over.
 *
 * @throws DomainError `payload_too_large` or `invalid_request` (bad UTF-8).
 */
export async function readBodyText(
  request: Request,
  maxBytes: number,
): Promise<string> {
  return decodeUtf8(await readBodyBytes(request, maxBytes));
}

/**
 * Most bytes reserved for a body before any of it has arrived. A
 * Content-Length is only the client's word: reserving all of it up front
 * would let a client that declares the limit and then trickles bytes pin
 * that much memory per request.
 */
export const INITIAL_BODY_BUFFER_BYTES = 64 * 1024;

/**
 * Reads a request body as bytes, refusing more than `maxBytes` without
 * buffering the excess.
 *
 * Holds one copy of the body where it can. With a Content-Length, the
 * bytes are written straight into one buffer, which starts at no more than
 * INITIAL_BODY_BUFFER_BYTES and grows as bytes arrive: doubling, and to
 * the declared length once a quarter of it has arrived. So memory follows
 * what was sent (at most four times it, plus the first 64 KiB), and an
 * honest large body is copied at most once more, from a buffer of at most
 * half its size. A body that arrives in one chunk is returned as it is.
 * Only a body of unknown length in several chunks is joined at the end.
 * What is returned never pins a buffer much larger than itself.
 *
 * @throws DomainError `payload_too_large`.
 */
export async function readBodyBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  const header = request.headers.get("content-length");
  const declared =
    header !== null && /^\d{1,15}$/.test(header) ? Number(header) : null;
  if (declared !== null && declared > maxBytes) {
    throw tooLarge(maxBytes);
  }
  if (request.body === null) {
    return new Uint8Array(0);
  }

  let buffer: Uint8Array | null =
    declared === null
      ? null
      : new Uint8Array(Math.min(declared, INITIAL_BODY_BUFFER_BYTES));
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = request.body.getReader();
  for (;;) {
    // semguard: -typescript/no-await-in-loop -- streams one body chunk at a time, counting the size as it goes
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const start = total;
    total += value.byteLength;
    if (total > maxBytes) {
      // semguard: -typescript/no-await-in-loop -- the stream is cancelled once, right before the loop throws
      await reader.cancel();
      throw tooLarge(maxBytes);
    }
    if (buffer !== null && declared !== null && total <= declared) {
      if (total > buffer.byteLength) {
        buffer = grown(buffer, start, total, declared);
      }
      buffer.set(value, start);
      continue;
    }
    if (buffer !== null) {
      // More than the Content-Length said: carry on as for an unknown one.
      chunks.push(buffer.subarray(0, start));
      buffer = null;
    }
    chunks.push(value);
  }
  if (buffer !== null) {
    return exactly(buffer, total);
  }
  if (chunks.length === 1 && chunks[0] !== undefined) {
    return exactly(chunks[0], total);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const [index, chunk] of chunks.entries()) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
    // Each chunk can be collected once copied, not only at the end.
    chunks[index] = EMPTY;
  }
  return bytes;
}

/**
 * A larger buffer holding the first `used` bytes of `buffer`, with room
 * for `needed`: twice the size, or the declared length once that doubling
 * passes half of it (so the last copy is from at most half the body).
 */
function grown(
  buffer: Uint8Array,
  used: number,
  needed: number,
  declared: number,
): Uint8Array {
  let size = Math.max(buffer.byteLength * 2, needed);
  if (size * 2 > declared) {
    size = declared;
  }
  const next = new Uint8Array(size);
  next.set(buffer.subarray(0, used));
  return next;
}

/** Slack beyond which a result is copied out of its larger buffer. */
const MAX_BODY_SLACK_BYTES = 4 * 1024;

/**
 * The first `length` bytes of `bytes`, copied into a buffer of their own
 * when a view would keep much more memory alive than it shows.
 */
function exactly(bytes: Uint8Array, length: number): Uint8Array {
  if (length === bytes.byteLength && bytes.buffer.byteLength === length) {
    return bytes;
  }
  return bytes.buffer.byteLength - length > MAX_BODY_SLACK_BYTES
    ? bytes.slice(0, length)
    : bytes.subarray(0, length);
}

/** The bytes as text, or null when they are not valid UTF-8. */
export function tryDecodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return null;
  }
}

const EMPTY = new Uint8Array(0);

/** How much `isUtf8` decodes at a time. */
const UTF8_CHECK_SLICE_BYTES = 64 * 1024;

/**
 * Whether the bytes are valid UTF-8, without holding them as a string:
 * they are decoded a slice at a time and each slice's text is dropped.
 */
export function isUtf8(bytes: Uint8Array): boolean {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    for (
      let start = 0;
      start < bytes.byteLength;
      start += UTF8_CHECK_SLICE_BYTES
    ) {
      decoder.decode(bytes.subarray(start, start + UTF8_CHECK_SLICE_BYTES), {
        stream: true,
      });
    }
    // Ending the stream fails on a sequence cut off at the end.
    decoder.decode();
    return true;
  } catch {
    return false;
  }
}

/**
 * Decodes UTF-8 exactly.
 * @throws DomainError `invalid_request` for bytes that are not UTF-8.
 */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    // `fatal` makes invalid UTF-8 an error instead of silently replacing
    // bytes, and `ignoreBOM` keeps a leading byte-order mark as part of the
    // text instead of dropping it, so what is stored is exactly what was
    // sent.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new DomainError("invalid_request", "request body is not valid UTF-8");
  }
}

/**
 * Reads the request body as a JSON object. An empty body is treated as `{}`
 * so that endpoints whose fields are all optional do not require a body.
 *
 * @throws DomainError `invalid_request` when the body is not a JSON object.
 */
export async function readJsonObject(
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const text = await readBodyText(request, maxBytes);
  if (text.trim() === "") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DomainError("invalid_request", "request body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DomainError(
      "invalid_request",
      "request body must be a JSON object",
    );
  }
  return parsed as Record<string, unknown>;
}
