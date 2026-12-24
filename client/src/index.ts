/**
 * A typed client for stratadb.
 *
 * Works anywhere `fetch` does on a server: Workers, Node 20+, Deno, Bun.
 * Not in browsers: a token shipped to a browser is a token for everyone.
 * From a Worker on the same account, pass the service binding as
 * `binding` and calls skip the internet.
 *
 * Every write carries an idempotency key (yours, or one generated per
 * call), and a retry after a `503`, a `429` or a dropped connection reuses
 * it, so a retried write is never applied twice.
 */

/** Where and how to reach stratadb. */
export interface StrataOptions {
  /** The API token (an app's own client token, or API_TOKEN). */
  readonly token: string;
  /**
   * The deployment's URL, such as "https://db.example.com". Optional with
   * a `binding`, where it only fills in the request URLs.
   */
  readonly url?: string;
  /** A service binding to the stratadb Worker, used instead of the URL. */
  readonly binding?: { fetch(request: Request): Promise<Response> };
  /** Names this app in stratadb's logs, metrics and rate limits. */
  readonly caller?: string;
  /** A `fetch` to use instead of the global one (tests, instrumentation). */
  readonly fetch?: (request: Request) => Promise<Response>;
  /** Retries after a 503, a 429 or a network error. Default 3. */
  readonly retries?: number;
  /** Base of the exponential backoff, in milliseconds. Default 100. */
  readonly retryBaseMs?: number;
  /** Longest wait between retries, in milliseconds. Default 5,000. */
  readonly retryMaxMs?: number;
  /**
   * How long one attempt may take, in milliseconds, before it is given up
   * and retried like a lost connection (under the same idempotency key).
   * It runs until the whole answer has arrived, its body included (a
   * value read with `get` or `getBytes` too), so a body that stalls is
   * given up like a connection that does: raise it to read large values
   * over a slow link. Default 10,000; 0 for no limit.
   */
  readonly timeoutMs?: number;
  /**
   * The longest `Retry-After` waited for, in milliseconds. A longer one
   * (an operator's read-only window, say) is not waited out: the error is
   * thrown at once, for the caller to pass on. Default 30,000.
   */
  readonly maxRetryAfterMs?: number;
  /**
   * Correlation for each call, read when the call is built (its retries
   * send the same): a W3C `traceparent` (an agent's active span, so
   * stratadb's logs carry its trace id) and an `x-request-id` (stratadb
   * logs it beside its own request id). Each is sent only when well
   * formed: lower-case `00-<32 hex>-<16 hex>-<2 hex>` with neither id all
   * zeros, and 1 to 64 of `A-Z a-z 0-9 _ -`. Anything else, or a hook that
   * throws, sends nothing and fails no call. Neither is ever put in an
   * error. From a Worker traced by Cloudflare:
   *
   * ```ts
   * import { tracing } from "cloudflare:workers";
   * traceContext: () => {
   *   const span = tracing.getActiveSpan()?.spanContext();
   *   return span && { traceparent: `00-${span.traceId}-${span.spanId}-01` };
   * }
   * ```
   */
  readonly traceContext?: () => TraceContext | null | undefined;
}

/** What `traceContext` hands a call: see {@link StrataOptions.traceContext}. */
export interface TraceContext {
  readonly traceparent?: string;
  readonly requestId?: string;
}

/**
 * The largest answer the client reads, in bytes: 64 MiB, above the largest
 * stratadb sends (a 25 MiB value read with `getBytes`, or a batch read of
 * 100 inline values whose every character JSON escapes, about 39 MiB). A
 * larger answer, or one whose `Content-Length` says it is larger, is not
 * read: a `bad_response` StrataError, never retried.
 */
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * The shortest pause `watchPrefix` makes after an empty page that did not
 * wait, in milliseconds, whatever the backoff settings.
 */
const IDLE_PAUSE_MIN_MS = 1_000;

/** stratadb's limits, as its API enforces them. */
export const LIMITS = {
  /** Bytes of UTF-8 in a key. */
  keyBytes: 512,
  /** Bytes a value may have and still be read inline (in listings too). */
  inlineValueBytes: 65_536,
  /** Bytes of a value at most (larger than inline: stored in R2). */
  valueBytes: 25 * 1024 * 1024,
  /** Keys one batch read takes; `getMany` splits larger ones. */
  batchKeys: 100,
  /**
   * Bytes of a batch read's JSON body; `getMany` splits larger ones (100
   * keys of control characters, which JSON escapes six bytes each, would
   * pass it). Servers now take up to 307,757 bytes; this stays at the
   * 128 KiB of earlier servers so that the client works with both.
   */
  batchBodyBytes: 131_072,
  /** Items in one listing page. */
  listItems: 1_000,
  /** Changes in one page of the change feed (a commit may overrun it). */
  changeItems: 1_000,
  /** Seconds one change-feed request may wait for a change. */
  changesWaitSeconds: 25,
  /** Keys a transaction may read, and write. */
  transactionReads: 64,
  transactionWrites: 16,
} as const;

/**
 * Error codes stratadb answers with, plus the client's own: "network" and
 * "timeout" for a request that got no answer, "bad_response" for a success
 * whose body is not the JSON expected, "invalid_request" also for a
 * request this client could not build (a header value that is not
 * Latin-1, say), "http_error" for an error without a code (a proxy's
 * error page), and "unsupported" for a call of a feature the server is
 * known to lack (`server()`), which was not sent.
 */
export type StrataErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "method_not_allowed"
  | "payload_too_large"
  | "account_not_found"
  | "account_conflict"
  | "insufficient_funds"
  | "balance_limit_exceeded"
  | "idempotency_conflict"
  | "precondition_failed"
  | "transaction_conflict"
  | "key_locked"
  | "transaction_not_prepared"
  | "keys_not_colocated"
  | "snapshot_expired"
  | "cursor_expired"
  | "transfer_in_progress"
  | "transfer_not_prepared"
  | "rebalance_in_progress"
  | "stale_map"
  | "slot_migrating"
  | "slot_state_conflict"
  | "rate_limited"
  | "read_only"
  | "backup_incomplete"
  | "snapshot_in_progress"
  | "restore_target_not_empty"
  | "client_exists"
  | "promotion_refused"
  | "lease_held"
  | "lease_lost"
  | "claim_lost"
  | "queue_full"
  | "budget_exceeded"
  | "approval_refused"
  | "client_suspended"
  | "changeset_required"
  | "branch_not_found"
  | "branch_closed"
  | "branch_full"
  | "schema_violation"
  | "search_unavailable"
  | "overloaded"
  | "unavailable"
  | "misconfigured"
  | "internal"
  | "network"
  | "timeout"
  | "bad_response"
  | "http_error"
  | "unsupported"
  // Any other code a newer server may send.
  | (string & {});

/** Codes after which a write may or may not have been applied. */
const OUTCOME_UNKNOWN = new Set([
  "unavailable",
  "network",
  "timeout",
  "transfer_in_progress",
  "overloaded",
  "internal",
  "bad_response",
]);

/**
 * 5xx codes that stratadb answers only when nothing was done. Any other
 * 5xx (one of the above, an internal code, or an answer without a code
 * from a proxy or gateway: a 502, 504, 524 or an HTML 500) leaves a
 * write's outcome unknown.
 */
const NOT_APPLIED_5XX = new Set([
  "read_only",
  "misconfigured",
  "key_locked",
  "stale_map",
  "slot_migrating",
]);

/** An error stratadb answered with (or the last one, after retries). */
export class StrataError extends Error {
  override readonly name = "StrataError";
  constructor(
    /** The HTTP status. */
    readonly status: number,
    /**
     * The `error` field: "precondition_failed", "transaction_conflict"...;
     * "network" or "timeout" (with status 0) when no answer came.
     */
    readonly code: StrataErrorCode,
    /** The human-readable `reason`. */
    readonly reason: string,
    readonly requestId: string | null,
    /** Seconds the server asked to wait (`Retry-After`), if any. */
    readonly retryAfter: number | null,
    /**
     * True when an earlier attempt of the same call left its outcome
     * unknown (no answer, or one that could not be read, or a 5xx that
     * may have been applied) and a retry then got this answer.
     */
    readonly earlierOutcomeUnknown = false,
    /**
     * The server's `retryable`: true when sending the same request again
     * (a write with the same idempotency key) after `retryAfter` can
     * succeed, false when something must change first. Null when the
     * server sent none (an older stratadb, a proxy's error page) or no
     * answer came; then go by `code`, and by `outcomeUnknown` for a write.
     */
    readonly retryable: boolean | null = null,
    /**
     * The server's `hint`: one sentence on what to do next, the same for
     * every error of its code. Null when the server sent none.
     */
    readonly hint: string | null = null,
    /**
     * The error body's fields other than the standard ones: what a few
     * errors add, such as `changed` (the keys a `kv.undo` found changed)
     * on a "transaction_conflict" from an undo. Empty when there are none.
     */
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(`${status} ${code}: ${reason}`);
  }

  /**
   * True when a write's outcome is unknown: no answer came, the answer
   * could not be read, or stratadb (or something in front of it) answered
   * with a 5xx other than a refusal that changed nothing ("read_only",
   * "key_locked", "stale_map", "slot_migrating"). It may or may not have
   * been applied: send it again with the same idempotency key to find
   * out. Also true whatever this answer was when an earlier attempt of
   * the same call left the outcome unknown (`earlierOutcomeUnknown`).
   * Otherwise every 4xx was not applied. For a read it does not matter.
   */
  get outcomeUnknown(): boolean {
    return (
      this.earlierOutcomeUnknown ||
      OUTCOME_UNKNOWN.has(this.code) ||
      (this.status >= 500 && !NOT_APPLIED_5XX.has(this.code))
    );
  }
}

/** A value read from a key. */
export interface KvValue {
  readonly value: string;
  readonly version: number;
  /** The slot snapshot the read was served at (for `minSnapshot`). */
  readonly snapshot: number;
  /** When the key expires, in milliseconds since the epoch; null never. */
  readonly expiresAt: number | null;
  /** How the edge cache served it: "miss", "hit", "stale" or "bypass". */
  readonly cache: string | null;
  /**
   * Read on a branch (`options.branch`): true when the value is the
   * branch's, false when it is the base's. Absent off a branch.
   */
  readonly branched?: boolean;
}

/** A key's raw bytes, for values that are not text. */
export interface KvBytes extends Omit<KvValue, "value"> {
  readonly value: Uint8Array;
}

/** Options every call takes. */
export interface CallOptions {
  /**
   * Cancels the call: no further attempt is made, and the call throws the
   * signal's reason. A write already sent may still have been applied.
   */
  readonly signal?: AbortSignal;
}

/**
 * Names a branch (`branches.create`): the call reads or writes that
 * branch instead of the live keys, for keys under its prefix.
 */
export interface BranchOption {
  readonly branch?: string;
}

/** The conditions of a write on a branch (`branch`). */
export interface BranchWriteOptions extends BranchOption {
  /**
   * With `branch`: write only if the live key is at this version now (a
   * `get` without `branch`), and rebase the branch's write on it, so that
   * `branches.propose` requires this version instead of the one the
   * branch first saw (else 412).
   */
  readonly ifBaseVersion?: number;
}

export interface GetOptions extends CallOptions, BranchOption {
  /** Read as of this slot snapshot (kept for five minutes). */
  readonly snapshot?: number;
  /** Accept an answer from the edge cache up to this many seconds old. */
  readonly maxStaleSeconds?: number;
  /** With `maxStaleSeconds`: the answer must include this snapshot. */
  readonly minSnapshot?: number;
}

export interface PutOptions extends CallOptions, BranchWriteOptions {
  /**
   * Write only if the key is still at this version (else 412). With
   * `branch`, the branch's own version of the key (a `get` that answered
   * `branched: true`).
   */
  readonly ifVersion?: number;
  /** Create only: fail with 412 if the key exists. */
  readonly ifAbsent?: boolean;
  /** Expire the key after this many seconds (1 to 10 years). */
  readonly ttlSeconds?: number;
  /** Defaults to a fresh UUID per call, reused by this call's retries. */
  readonly idempotencyKey?: string;
  /** Write only while this lease is held with this token (`leases`). */
  readonly fence?: Fence;
  /**
   * Check the write and answer what it would do, writing nothing: every
   * check the write makes (scope, conditions, the idempotency key's
   * earlier use) at this moment. Not a reservation: the real write may
   * still be refused.
   */
  readonly dryRun?: boolean;
}

export interface PutResult {
  readonly key: string;
  /** The new version; for a dry run, the version the write would get. */
  readonly version: number;
  /** True when the key did not exist before. */
  readonly created: boolean;
  /** True when this was a replay of an earlier write with the same key. */
  readonly replayed: boolean;
  /** True for a dry run: nothing was written. */
  readonly dryRun: boolean;
  /**
   * The value's violations of a candidate schema (one an operator is
   * trying before enforcing it): written anyway; empty for none.
   */
  readonly schemaWarnings: readonly SchemaWarning[];
}

export interface DeleteOptions extends CallOptions, BranchWriteOptions {
  readonly ifVersion?: number;
  readonly idempotencyKey?: string;
  /** Delete only while this lease is held with this token (`leases`). */
  readonly fence?: Fence;
  /** Check the delete, deleting nothing (see `PutOptions.dryRun`). */
  readonly dryRun?: boolean;
}

/** What a dry run of a delete found. */
export interface DeleteDryRun {
  readonly dryRun: true;
  readonly key: string;
  /** "absent": the key does not exist (the delete would still succeed). */
  readonly outcome: "deleted" | "absent" | "would_replay";
}

/** One key in a listing, a batch read or a transaction read. */
export interface KvItem {
  readonly key: string;
  /** Null for a missing key. Absent for a large value, or `values: false`. */
  readonly value?: string | null;
  readonly version: number | null;
  /** Set for a value above 64 KiB, which is fetched with `get`. */
  readonly large?: true;
  readonly size?: number;
  readonly expiresAt?: number;
  /** On a branch: set when the item is the branch's, not the base's. */
  readonly branched?: true;
}

export interface ListOptions extends CallOptions, BranchOption {
  /** Start after this key (the previous page's `next`). */
  readonly after?: string;
  /** Items per page, 1 to 1,000. Default 100. */
  readonly limit?: number;
  /** Read as of this snapshot (pass the first page's, to page one moment). */
  readonly snapshot?: number;
  /** False lists keys and versions only. Default true. */
  readonly values?: boolean;
}

export interface ListPage {
  readonly slot: number;
  readonly snapshot: number;
  readonly items: readonly KvItem[];
  /**
   * Pass as `after` for the next page; null on the last page. A page can
   * hold fewer items than `limit`, or none, and still have one (the server
   * stops after looking at so many deleted keys): page until it is null.
   */
  readonly next: string | null;
}

/**
 * One committed change under a prefix: a put (`value`, or `large` with
 * its `size` for a value above 64 KiB, read with `get`) or a delete
 * (`deleted`). A key that expires by its time-to-live has no change: it
 * just reads as absent after `expiresAt`.
 */
export interface KvChange {
  readonly key: string;
  /** The commit's version: shared by every key of one commit. */
  readonly version: number;
  readonly value?: string;
  readonly deleted?: true;
  readonly large?: true;
  readonly size?: number;
  readonly expiresAt?: number;
  /**
   * The client whose token made the change ("default" for `API_TOKEN`,
   * "admin" for an operator's restore); null for changes made before
   * stratadb recorded it.
   */
  readonly by?: string | null;
}

export interface ChangesOptions extends CallOptions {
  /**
   * Only the changes this client made. The cursor still moves past the
   * others, so a page may hold none and have `more`.
   */
  readonly by?: string;
  /**
   * Where to go on from: a `cursor` an earlier page or batch gave.
   * Without one the feed starts now: no changes, and the cursor of now.
   */
  readonly cursor?: string;
  /** Changes per page, 1 to 1,000. Default 100. */
  readonly limit?: number;
  /**
   * When nothing is new, wait up to this many seconds (0 to 25) for a
   * change before answering. Default 0. The request's time limit is
   * `timeoutMs` plus this wait, so a wait as long as `timeoutMs` or
   * longer answers an empty page, not a timeout.
   */
  readonly waitSeconds?: number;
}

export interface ChangesPage {
  readonly slot: number;
  /** In commit order. A commit is never split across pages. */
  readonly changes: readonly KvChange[];
  /** Pass back as `cursor` to go on after these changes. Opaque. */
  readonly cursor: string;
  /** True when the page stopped early: ask again at once. */
  readonly more: boolean;
}

export interface WatchOptions extends CallOptions {
  /** Only the changes this client made (see `ChangesOptions.by`). */
  readonly by?: string;
  /** Where to go on from (a batch's `cursor`); default: from now. */
  readonly cursor?: string;
  /** Changes per page, 1 to 1,000. Default 100. */
  readonly limit?: number;
  /**
   * How long each request waits for a change, in seconds. Default: 20,
   * or less to stay inside `timeoutMs` (two seconds under it). With a wait
   * of 0 (given, or `timeoutMs` under 3,000), an empty page is followed
   * by a pause (the retry backoff, up to `retryMaxMs`) before the next
   * request, never at once.
   */
  readonly waitSeconds?: number;
}

/** What `watchPrefix` yields: the changes of one page, and where they end. */
export interface KvChangeBatch {
  readonly changes: readonly KvChange[];
  /**
   * Store it once the changes are handled: passed back as
   * `options.cursor`, it resumes the watch right after them.
   */
  readonly cursor: string;
}

export interface BatchResult {
  /** In request order; a missing key has `value` and `version` null. */
  readonly items: readonly KvItem[];
  readonly snapshots: Readonly<Record<string, number>>;
}

/** A key read by a transaction, and the version it must still be at. */
export interface TxnRead {
  readonly key: string;
  /** Null: the key must still be absent. */
  readonly version: number | null;
}

/** A write in a transaction. */
export type TxnWrite =
  | { readonly key: string; readonly value: string; readonly ttl?: number }
  | { readonly key: string; readonly delete: true };

export interface TxnReadResult {
  readonly snapshot: number;
  readonly items: readonly KvItem[];
}

export interface CommitResult {
  /** The slot's new snapshot, for a commit within one slot. */
  readonly snapshot: number | null;
  /** Each written slot's new snapshot, for a commit across slots. */
  readonly snapshots: Readonly<Record<string, number>>;
  /** Each written key's new version. */
  readonly versions: Readonly<Record<string, number>>;
  /** For a dry run: an earlier commit with the key would be replayed. */
  readonly replayed: boolean;
  /**
   * Present only for a commit across slots that was decided but the
   * record of some part is gone (`transaction_not_prepared`): the keys
   * answered `null` in `versions` are not confirmed; read them to check.
   */
  readonly failure?: { readonly code: string; readonly reason: string };
  /**
   * True for a dry run: nothing was written, and `versions` and
   * `snapshot`/`snapshots` are empty or null (a dry run across slots
   * takes no versions).
   */
  readonly dryRun: boolean;
  /** Candidate schemas' violations: written anyway; empty for none. */
  readonly schemaWarnings: readonly SchemaWarning[];
}

/** Options of `transactions.commit`. */
export interface CommitOptions extends CallOptions {
  readonly idempotencyKey?: string;
  /** Check the commit, writing nothing (see `PutOptions.dryRun`). */
  readonly dryRun?: boolean;
  /** Commit only while this lease is held (keys of its one slot). */
  readonly fence?: Fence;
}

/** What `kv.undo` puts back. */
export type UndoRequest = {
  /**
   * The point to go back to: a change-feed cursor (`changes`) for each
   * slot of the keys undone (one for a prefix). Kept five minutes.
   */
  readonly cursors: readonly string[];
} & (
  | {
      /** Every key under it changed since the cursor... */
      readonly prefix: string;
      /** ...only by this client, when given. */
      readonly by?: string;
    }
  | {
      /** These keys (at most 16). */
      readonly keys: readonly string[];
    }
);

export interface UndoOptions extends CallOptions {
  /** Defaults to a fresh UUID per call, reused by this call's retries. */
  readonly idempotencyKey?: string;
  /** Answer the plan, writing nothing (see `PutOptions.dryRun`). */
  readonly dryRun?: boolean;
}

/** One key of an undo. */
export interface UndoKey {
  readonly key: string;
  /**
   * "restored": its value at the point is back; "deleted": it did not
   * exist then; "unchanged": it is as it was then, left alone.
   */
  readonly action: "restored" | "deleted" | "unchanged";
  /** Its version at the point (null: absent then). */
  readonly restoredVersion: number | null;
  /** Its version before the undo (null: absent). */
  readonly fromVersion: number | null;
  /** Its version after the undo; null for a deleted key or a dry run. */
  readonly version?: number | null;
}

export interface UndoResult {
  /** "would_replay" only for a dry run. */
  readonly outcome: "undone" | "nothing_to_undo" | "would_replay";
  readonly keys: readonly UndoKey[];
  readonly snapshots: Readonly<Record<string, number>>;
  readonly replayed: boolean;
  readonly dryRun: boolean;
}

export type AccountKind = "user" | "system";

export interface Account {
  readonly accountId: string;
  readonly kind: AccountKind;
  /** In minor units, such as cents. */
  readonly balance: number;
  readonly version: number;
  /** The client that opened it; null when opened before this was kept. */
  readonly createdBy?: string | null;
}

/** What a dry run of `openAccount` found. */
export interface AccountDryRun {
  readonly dryRun: true;
  readonly outcome: "created" | "existed";
  /** The account as it is, or as it would be opened. */
  readonly account: Account;
}

export interface Entry {
  readonly version: number;
  readonly transferId: string;
  readonly counterparty: string;
  /** Negative for a debit. */
  readonly amount: number;
  readonly balanceAfter: number;
  /** The client that made the transfer; null before this was kept. */
  readonly by?: string | null;
}

export interface EntryPage {
  readonly entries: readonly Entry[];
  readonly nextAfter: number | null;
}

export interface TransferRequest {
  readonly from: string;
  readonly to: string;
  /** Positive, in minor units. */
  readonly amount: number;
  /**
   * The transfer id. Defaults to `<from>.<fresh UUID>` (with `from` cut
   * to its first 91 characters when longer, to fit 128), so that it
   * starts with the debited account's id: a token with account prefixes
   * may only use transfer ids under them. Pass your own (an order id, say, under such a prefix) so
   * that a retry from a later process cannot move money twice.
   */
  readonly id?: string;
}

export interface Transfer {
  readonly transferId: string;
  readonly fromAccount: string;
  readonly toAccount: string;
  readonly amount: number;
  /** For a dry run: the transfer id's earlier transfer would be replayed. */
  readonly replayed: boolean;
  /**
   * True for a dry run: nothing moved. A dry run checks each account's
   * side at this moment; it reserves no funds.
   */
  readonly dryRun: boolean;
  /**
   * "pending_approval" when the token's policy holds it for an operator:
   * its money is held, nothing moved; follow it with `transferStatus`.
   * For a dry run, what the transfer would do.
   */
  readonly status: "committed" | "pending_approval";
  readonly approvalId?: string;
  /** When a pending approval expires, in milliseconds since the epoch. */
  readonly expiresAt?: number;
}

/** Apply a write only while `lease` is held with `token` (`lease_lost`). */
export interface Fence {
  readonly lease: string;
  readonly token: number;
}

/** A lease's state (`leases.get`). */
export interface LeaseState {
  readonly name: string;
  readonly held: boolean;
  readonly holder: string | null;
  readonly token: number | null;
  readonly expiresAt: number | null;
}

/** A held lease, as acquire and renew answer it. */
export interface LeaseGrant {
  readonly name: string;
  readonly holder: string;
  /** The fencing token: pass it to renew, release and fenced writes. */
  readonly token: number;
  readonly expiresAt: number;
  readonly replayed: boolean;
}

/** Where a coordinated transfer stands (`transferStatus`). */
export interface TransferStatus {
  readonly transferId: string;
  readonly fromAccount: string;
  readonly toAccount: string;
  readonly amount: number;
  /** "pending_approval", "approved", "committed", "rejected", "expired"... */
  readonly status: string;
  readonly approvalId: string | null;
  readonly expiresAt: number | null;
  readonly failure: { readonly code: string; readonly reason: string } | null;
}

/** A token minted for a sub-agent (`mintToken`); `token` only when minted. */
export interface ChildToken {
  readonly id: string;
  readonly label: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly scope: Whoami["scope"];
  readonly budget: Readonly<Record<string, number | null>> | null;
  readonly token?: string;
}

/** An item a claim took (`queues.claim`). */
export interface ClaimedItem<T = unknown> {
  readonly id: number;
  readonly value: T;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly claimToken: number;
  readonly claimExpiresAt: number;
  readonly enqueuedAt: number;
}

/** An item that used up its attempts (`queues.dead`). */
export type DeadItem<T = unknown> = Omit<
  ClaimedItem<T>,
  "claimToken" | "claimExpiresAt"
>;

/** A queue's counts (`queues.stats`). */
export interface QueueStats {
  readonly queue: string;
  readonly ready: number;
  readonly delayed: number;
  readonly claimed: number;
  readonly dead: number;
  readonly total: number;
  readonly oldestReadyEnqueuedAt: number | null;
}

/** A lease or queue write's options; a key is made when none is given. */
export type KeyedOptions = { readonly idempotencyKey?: string } & CallOptions;

/** A value as a change set's diff previews it. */
export interface ValuePreview {
  readonly size: number;
  readonly preview?: string;
  readonly truncated?: boolean;
  readonly large?: true;
  /** A staged value's time-to-live, in seconds from when it is applied. */
  readonly ttl?: number;
}

/** A violation of a JSON Schema, by JSON Pointer and keyword. */
export interface SchemaProblem {
  readonly path: string;
  readonly keyword: string;
  readonly message: string;
}

/** A candidate schema's violation of a written value: a warning. */
export interface SchemaWarning extends SchemaProblem {
  readonly key: string;
}

/** One key of a change set: its version now, its value now and proposed. */
export interface ChangesetDiffEntry {
  readonly key: string;
  readonly op: "put" | "delete";
  /** What the write does to the key as it was when staged. */
  readonly change: "created" | "updated" | "deleted" | "none";
  readonly version: number | null;
  readonly current: ValuePreview | null;
  readonly proposed: ValuePreview | null;
  /** An update of a JSON object or array: the parts it changes. */
  readonly fields?: {
    readonly changes: readonly {
      readonly path: string;
      readonly op: "added" | "removed" | "changed";
    }[];
    readonly truncated: boolean;
  };
  /** The value's violations of its prefix's candidate schema. */
  readonly schemaWarnings?: readonly SchemaProblem[];
}

/** Where a change set stands. */
export type ChangesetStatusName =
  "pending" | "approved" | "applied" | "rejected" | "expired" | "conflicted";

/** A change set: writes staged for an operator's review. */
export interface Changeset {
  readonly id: string;
  readonly client: string;
  readonly status: ChangesetStatusName;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedAt: number | null;
  readonly diff: readonly ChangesetDiffEntry[];
  /**
   * Applied: each key's new version. Null for a key whose write was
   * decided but not confirmed (`failure` is then `transaction_not_prepared`):
   * read it to check.
   */
  readonly versions?: Readonly<Record<string, number | null>>;
  /** Conflicted: the keys that changed since they were staged. */
  readonly changed?: readonly {
    readonly key: string;
    readonly staged: number | null;
    readonly now: number | null;
  }[];
  /**
   * Conflicted for another reason than a changed key; or, on applied,
   * `transaction_not_prepared`: decided but not confirmed for the keys
   * whose version is null.
   */
  readonly failure?: { readonly code: string; readonly reason: string };
  /** The operator's note with the decision; null for none. */
  readonly note: string | null;
  /** The proposal was answered by an earlier one with the same key. */
  readonly replayed?: boolean;
}

/** What a dry run of a proposal answers: the diff, nothing staged. */
export interface ChangesetDryRun {
  readonly dryRun: true;
  readonly outcome: "would_stage";
  readonly diff: readonly ChangesetDiffEntry[];
}

/** Options of `changesets.propose`. */
export interface ProposeOptions extends CallOptions {
  readonly idempotencyKey?: string;
  /** How long it waits for a decision, in seconds (60 to 604800). */
  readonly ttlSeconds?: number;
  readonly dryRun?: boolean;
}

/** A version a saga step's condition names; `{ step }`: what step n left. */
export type SagaVersion = number | null | { readonly step: number };

/** A key-value commit of a saga step. */
export interface SagaKv {
  readonly writes: readonly TxnWrite[];
  readonly reads?: readonly {
    readonly key: string;
    readonly version: SagaVersion;
  }[];
}

/** A transfer of a saga step (a compensation may leave out all but the id). */
export interface SagaTransfer {
  readonly transferId: string;
  readonly fromAccount?: string;
  readonly toAccount?: string;
  readonly amount?: number;
}

/** One step of a saga, and how it is undone. */
export type SagaStep =
  | {
      readonly kv: SagaKv;
      /** Default "restore": its keys put back, unless written since. */
      readonly compensation?:
        | "restore"
        | "none"
        | { readonly kv: SagaKv }
        | { readonly transfer: SagaTransfer };
    }
  | {
      readonly transfer: Required<SagaTransfer>;
      readonly compensation:
        "none" | { readonly transfer: SagaTransfer } | { readonly kv: SagaKv };
    };

/** Where a saga stands. */
export type SagaStatusName =
  | "running"
  | "compensating"
  | "completed"
  | "compensated"
  | "stuck"
  | "abandoned";

/** A saga as the server answers it: keys and ids, never values. */
export interface Saga {
  readonly id: string;
  readonly client: string;
  readonly status: SagaStatusName;
  readonly position: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  readonly finishedAt: number | null;
  readonly waiting: "approval" | "client_suspended" | "read_only" | null;
  readonly cancel: "agent" | "operator" | "expired" | "credential" | null;
  readonly failure: {
    readonly step: number | null;
    readonly code: string;
    readonly reason: string;
  } | null;
  readonly attempts: number;
  /**
   * Why it is stuck (null unless it is): `in_doubt`, a step or
   * compensation whose outcome is not known and that is no longer sent
   * again; `failing`, one that failed too many times. An operator decides.
   */
  readonly stuckReason: "in_doubt" | "failing" | null;
  readonly steps: readonly {
    readonly index: number;
    readonly kind: "kv" | "transfer";
    readonly state:
      | "pending"
      | "running"
      | "done"
      | "failed"
      | "compensating"
      | "compensated"
      | "skipped";
    readonly keys?: readonly string[];
    readonly transfer?: Required<SagaTransfer>;
    /**
     * Each key's new version: null for a delete, or, rarely, for a value
     * written across slots whose write is not confirmed (read it).
     */
    readonly versions?: Readonly<Record<string, number | null>>;
    readonly compensation: "restore" | "kv" | "transfer" | "none";
    readonly compensationTransferId?: string;
    /** A key-value compensation's keys (a restore's: the step's). */
    readonly compensationKeys?: readonly string[];
    readonly compensationTransfer?: Required<SagaTransfer>;
    readonly error?: { readonly code: string; readonly reason: string };
    readonly compensationError?: {
      readonly code: string;
      readonly reason: string;
    };
  }[];
  readonly note: string | null;
  /** True when this answer replays an earlier start with the same key. */
  readonly replayed?: boolean;
}

/** A dry run of `sagas.start`: the plan checked, nothing run. */
export interface SagaDryRun {
  readonly dryRun: true;
  readonly outcome: "would_run";
  readonly steps: readonly {
    readonly index: number;
    readonly kind: "kv" | "transfer";
    readonly compensation: string;
    readonly wouldPendApproval?: boolean;
    readonly compensationWouldPendApproval?: boolean;
  }[];
}

/** Options of `sagas.start`. */
export interface SagaOptions extends CallOptions {
  readonly idempotencyKey?: string;
  /** How long it may run before it compensates, in seconds (60 to 604800). */
  readonly ttlSeconds?: number;
  readonly dryRun?: boolean;
}

/** Where a branch stands. */
export type BranchStatusName = "open" | "proposing" | "proposed";

/** A branch of a key prefix (`branches`). */
export interface Branch {
  /** `br_` and 24 hex digits: pass it as `branch` to the `kv` calls. */
  readonly id: string;
  readonly prefix: string;
  readonly status: BranchStatusName;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Keys the branch wrote (at most 16). */
  readonly keys: number;
  /** The change set it was proposed as; null before. */
  readonly changeset: string | null;
}

/** A key a branch wrote, against the live key now. */
export interface BranchDiffEntry extends ChangesetDiffEntry {
  /** The live key changed since the branch wrote it: `now` is its version. */
  readonly baseChanged?: true;
  readonly now?: number | null;
}

/** A branch with what it would change. */
export interface BranchWithDiff extends Branch {
  readonly diff: readonly BranchDiffEntry[];
}

/** Options of `branches.create`. */
export interface BranchCreateOptions extends CallOptions {
  /** How long the branch lives, in seconds (60 to 604800; a day). */
  readonly ttlSeconds?: number;
  /**
   * Defaults to a fresh UUID per call, reused by this call's retries: the
   * same key (for the same prefix and ttlSeconds) answers the branch it
   * made; on another request, or once that branch is gone, it is refused
   * (409 `idempotency_conflict`).
   */
  readonly idempotencyKey?: string;
}

/** Options of `branches.propose`. */
export interface BranchProposeOptions extends CallOptions {
  readonly idempotencyKey?: string;
  /** How long the change set waits for a decision (60 to 604800). */
  readonly ttlSeconds?: number;
}

/** How to search (see {@link Strata.search}). */
export interface SearchOptions extends CallOptions {
  /** Only keys under this prefix (inside the token's key prefixes). */
  readonly prefix?: string;
  /**
   * "text" (the default): by words; "semantic": by meaning (needs the
   * deployment's vectors); "hybrid": both, fused by rank.
   */
  readonly mode?: "text" | "semantic" | "hybrid";
  /** At most this many results (1 to 50, default 10). */
  readonly limit?: number;
}

/** One search result: a key, checked against the data as it is now. */
export interface SearchHit {
  readonly key: string;
  /** The key's current version. */
  readonly version: number;
  /** Higher is better; comparable within one answer only. */
  readonly score: number;
  /**
   * For a text match, the matching words in context (`**` around them),
   * from this version; absent while the index has not read it yet.
   */
  readonly snippet?: string;
}

/** A search's answer. */
export interface SearchAnswer {
  readonly mode: "text" | "semantic" | "hybrid";
  /** Best first. */
  readonly results: SearchHit[];
  /**
   * How far the index trails the data for the keys searched: their change
   * records not read yet, indexed prefixes over them being rebuilt, their
   * keys whose vector is not made yet. Null when the token may read no key.
   */
  readonly index: {
    readonly lagRecords: number;
    readonly rebuilding: number;
    readonly vectorQueue: number;
    readonly shards: number;
  } | null;
}

/** The JSON Schemas an operator set for a key prefix. */
export interface KeySchema {
  readonly prefix: string;
  /** The enforced schema; null when the prefix has only a candidate. */
  readonly schema: unknown;
  /**
   * A schema being tried: a value violating it is written, with
   * `schemaWarnings` in the answer. null for none.
   */
  readonly candidate: unknown;
  readonly updatedAt: number;
  /** What the enforced schema asks, in plain lines per JSON Pointer. */
  readonly summary: readonly string[];
  /** The candidate's, when there is one. */
  readonly candidateSummary?: readonly string[];
}

/** What the calling token may do (`whoami`). */
export interface Whoami {
  /** "default" for `API_TOKEN`, otherwise the client's name. */
  readonly client: string;
  /** Which kind of credential the request authenticated with. */
  readonly auth:
    | "api-token"
    | "client-token"
    | "delegated-token"
    | "oidc"
    | "oauth"
    | (string & {});
  readonly scope: {
    /** Key prefixes it may read and write; null for every key. */
    readonly keys: readonly string[] | null;
    /** "none", "read", "write" or "system". */
    readonly ledger: "none" | "read" | "write" | "system" | (string & {});
    /** Ledger account id prefixes; null for every account. */
    readonly accounts: readonly string[] | null;
    /** True when it may only read: every write answers 403 `forbidden`. */
    readonly readOnly: boolean;
  };
  /** The operator's guard rails: approval, budget, delegation. */
  readonly policy?: Readonly<Record<string, unknown>>;
  /** Where its budgets stand: the client's, and a minted token's own. */
  readonly budget?: Readonly<Record<string, unknown>>;
  /** For a minted token: its parent client, and when it expires. */
  readonly delegatedFrom?: string | null;
  readonly expiresAt?: number | null;
  /** The size and count limits requests are checked against. */
  readonly limits: Readonly<Record<string, number>>;
  /** True while the deployment is in maintenance mode: writes answer 503. */
  readonly readOnly: boolean;
  /**
   * Since when an operator suspended this client (its other requests
   * answer 403 `client_suspended`), or null. Absent from servers before it.
   */
  readonly suspended?: {
    readonly since: number;
    /** When it ends by itself; null: when an operator resumes it. */
    readonly until: number | null;
    /** "all": every request but whoami is refused; "writes": writes only. */
    readonly scope: "all" | "writes";
  } | null;
  /**
   * The server's release (Semantic Versioning). Absent from servers
   * before 0.2.0.
   */
  readonly serverVersion?: string;
  /** The features the server serves (`ServerFeature`); absent before 0.2.0. */
  readonly features?: readonly string[];
}

/**
 * A feature a server may serve, by the name `whoami` lists it under: a
 * newer server may list names this client does not know.
 */
export type ServerFeature =
  | "activity"
  | "approvals"
  | "branches"
  | "changes"
  | "changesets"
  | "dry-run"
  | "leases"
  | "mcp"
  | "placements"
  | "queues"
  | "sagas"
  | "schemas"
  | "search"
  | "tokens"
  | "undo"
  | (string & {});

/**
 * What a server from before 0.2.0, which lists no features, is taken to
 * serve: what the oldest server this client supports serves (README,
 * "Server compatibility"). A feature added later is missing from it.
 */
export const BASELINE_FEATURES: readonly ServerFeature[] = [
  "activity",
  "approvals",
  "changes",
  "changesets",
  "dry-run",
  "leases",
  "mcp",
  "queues",
  "schemas",
  "search",
  "tokens",
  "undo",
];

/** The server this client talks to (`server()`). */
export interface ServerInfo {
  /** Its release; null for a server before 0.2.0, which reports none. */
  readonly version: string | null;
  /**
   * What it serves: its own list, or `BASELINE_FEATURES` for a server
   * before 0.2.0 (then `reported` is false).
   */
  readonly features: readonly ServerFeature[];
  /** Whether the server listed its features itself. */
  readonly reported: boolean;
}

/** One write this client made, as its activity log recorded it. */
export interface ActivityEntry {
  /** Its place in the log: pass the last one seen as `cursor`. */
  readonly seq: number;
  /** When it was admitted, epoch milliseconds. */
  readonly at: number;
  /** When its outcome was recorded; null when the outcome is unknown. */
  readonly finishedAt: number | null;
  /** The route's fixed name (never the path, a key or a value). */
  readonly route: string;
  readonly method: string;
  /** The HTTP status answered; null when the outcome is unknown. */
  readonly status: number | null;
  /** The error code answered, if any. */
  readonly error: string | null;
  /** "unknown": admitted, but its answer was never recorded. */
  readonly outcome: "done" | "unknown";
  /** The server's request id, and the caller's own `x-request-id`. */
  readonly requestId: string;
  readonly clientRequestId: string | null;
  /** The first 16 hex digits of the SHA-256 of its Idempotency-Key. */
  readonly idempotencyKeyRef: string | null;
  readonly auth: string;
  /** A minted token's id, or an OAuth grant's, that made it. */
  readonly tokenId: string | null;
  readonly grantId: string | null;
  /** How many keys it named, where its route says; null otherwise. */
  readonly keys: number | null;
  /**
   * How many requests this entry stands for: repeats of the newest entry
   * (same route, method, outcome, credential, and no Idempotency-Key)
   * fold into it. `at` is the first one's admission, `lastAt` the last's.
   */
  readonly count: number;
  readonly lastAt: number;
}

/** A page of the activity log, newest first. */
export interface ActivityPage {
  readonly entries: readonly ActivityEntry[];
  /** Pass back for older entries; null at the end. */
  readonly cursor: string | null;
  /** False for `API_TOKEN`, whose requests are not recorded. */
  readonly recorded: boolean;
}

const DEFAULT_ORIGIN = "https://stratadb.internal";
/** Batch requests `getMany` keeps in flight at once. */
const GET_MANY_CONCURRENCY = 4;
const RETRYABLE = new Set([429, 503]);

interface Send {
  readonly method: string;
  readonly path: string;
  readonly query?: Record<string, string | number | boolean | undefined>;
  readonly headers?: Record<string, string | undefined>;
  readonly body?: BodyInit | null;
  readonly json?: unknown;
  /** Statuses returned to the caller instead of thrown. */
  readonly accept?: readonly number[];
  readonly signal?: AbortSignal | undefined;
  /** The route takes no token: none is sent. */
  readonly anonymous?: boolean;
  /**
   * How long the server may hold the answer back, in seconds (a long
   * poll's `wait`): each attempt's time limit is `timeoutMs` plus this, so
   * that a quiet wait is not taken for a stalled connection.
   */
  readonly holdSeconds?: number | undefined;
  /**
   * The feature the route belongs to: refused before it is sent when the
   * server is known to lack it, and checked after a 404 or 405 (see
   * `Strata.send`).
   */
  readonly feature?: ServerFeature;
  /** Retries of this request, instead of the client's `retries`. */
  readonly retries?: number;
}

/** A request built once, from which each attempt makes its own. */
interface Prepared {
  readonly request: (signal: AbortSignal) => Request;
}

/**
 * An answer read to its end: its body is bytes in memory, so nothing that
 * reads it can meet a dropped connection.
 */
interface Answer {
  readonly status: number;
  readonly statusText: string;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

/** An answer whose body broke off: its status came, the rest did not. */
class BodyFailure extends Error {
  constructor(
    readonly status: number,
    override readonly cause: unknown,
  ) {
    // Not the cause's message: a platform's can quote the URL (a key),
    // and a caller's own fetch can say anything.
    super(`the body broke off (${errorName(cause)})`);
  }
}

/** The stratadb client. */
export class Strata {
  readonly kv: KvApi;
  readonly transactions: TransactionsApi;
  readonly ledger: LedgerApi;
  readonly leases: LeasesApi;
  readonly queues: QueuesApi;
  readonly changesets: ChangesetsApi;
  readonly sagas: SagasApi;
  readonly branches: BranchesApi;
  readonly #options: StrataOptions;
  readonly #origin: string;
  /**
   * The server, once learned from a `whoami` answer: never asked for on
   * its own but by `server()`, or after a feature's route answered 404
   * or 405, so no call pays a round trip for it.
   */
  #server: ServerInfo | null = null;
  /** The `whoami` call `server()` is waiting for, shared by its callers. */
  #serverCall: Promise<ServerInfo> | null = null;
  /**
   * Until when (epoch ms) a failed probe of the server is remembered: a
   * 404 meanwhile is taken as it is, without asking again.
   */
  #probeFailedUntil = 0;

  constructor(options: StrataOptions) {
    if (options.url === undefined && options.binding === undefined) {
      throw new TypeError("stratadb: pass a url or a binding");
    }
    // A `fetch` sends requests over the network even beside a binding (see
    // #fetch), so it needs a url: never a default host the application did
    // not name, which would be given the token.
    if (options.url === undefined && options.fetch !== undefined) {
      throw new TypeError("stratadb: a fetch needs a url");
    }
    // Checked here, and named without their values: an error that quoted
    // one would carry the token, or the password in a URL, into whatever
    // logs it.
    if (typeof options.token !== "string" || !TOKEN.test(options.token)) {
      throw new TypeError(
        "stratadb: the token must be printable ASCII without spaces",
      );
    }
    if (options.caller !== undefined && !HEADER_VALUE.test(options.caller)) {
      throw new TypeError(
        "stratadb: the caller has characters a header cannot carry",
      );
    }
    if (
      options.traceContext !== undefined &&
      typeof options.traceContext !== "function"
    ) {
      throw new TypeError("stratadb: traceContext must be a function");
    }
    // A binding carries requests inside Cloudflare, but a `fetch` given
    // too is what sends them (see #fetch): over the network.
    if (options.url !== undefined) {
      checkUrl(
        options.url,
        options.binding === undefined || options.fetch !== undefined,
      );
    }
    this.#options = options;
    this.#origin = (options.url ?? DEFAULT_ORIGIN).replace(/\/+$/, "");
    this.kv = new KvApi(this);
    this.transactions = new TransactionsApi(this);
    this.ledger = new LedgerApi(this);
    this.leases = new LeasesApi(this);
    this.queues = new QueuesApi(this);
    this.changesets = new ChangesetsApi(this);
    this.sagas = new SagasApi(this);
    this.branches = new BranchesApi(this);
  }

  /**
   * The JSON Schemas that apply to keys this token may touch (with
   * `prefix`, to keys under it): a value written under a schema's prefix
   * must match it, or the write fails with "schema_violation".
   */
  async schemas(
    prefix?: string,
    options: CallOptions = {},
  ): Promise<KeySchema[]> {
    if (prefix !== undefined) {
      wellFormed(prefix, "prefix");
    }
    const response = await this.send({
      method: "GET",
      path: "/schemas",
      feature: "schemas",
      query: { prefix },
      signal: options.signal,
    });
    return json<{ schemas: KeySchema[] }>(response).schemas;
  }

  /**
   * Finds keys by what their values say, among the keys this token may
   * read, under prefixes an operator indexed for search. Fails with
   * "search_unavailable" when no index covers them (or, for "semantic"
   * and "hybrid", when the deployment has no vectors). The index trails
   * writes by about a second (`index.lagRecords`).
   */
  async search(
    query: string,
    options: SearchOptions = {},
  ): Promise<SearchAnswer> {
    wellFormed(query, "query");
    if (options.prefix !== undefined) {
      wellFormed(options.prefix, "prefix");
    }
    const response = await this.send({
      method: "POST",
      path: "/search",
      feature: "search",
      json: {
        query,
        prefix: options.prefix,
        mode: options.mode,
        limit: options.limit,
      },
      signal: options.signal,
    });
    return json<SearchAnswer>(response);
  }

  /**
   * Whether stratadb answers its health check. Never throws. The route
   * needs no token, so none is sent: true says nothing about the token.
   */
  async health(): Promise<boolean> {
    try {
      const prepared = this.#prepare({
        method: "GET",
        path: "/health",
        anonymous: true,
      });
      const response = await this.#fetch(
        prepared.request(
          AbortSignal.timeout(this.#options.timeoutMs ?? 10_000),
        ),
      );
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * What this client's token may do: its client name, the kind of
   * credential, its scope (key and account prefixes, ledger access, and
   * whether it is read-only), the request limits, and whether the
   * deployment is in read-only maintenance mode. Reads nothing stored.
   */
  async whoami(options: CallOptions = {}): Promise<Whoami> {
    const response = await this.send({
      method: "GET",
      path: "/whoami",
      signal: options.signal,
    });
    const answer = json<Whoami>(response);
    this.#server = serverInfoOf(answer);
    return answer;
  }

  /**
   * The server's version and features, from one `whoami`, kept for the
   * client's life (any `whoami()` call refreshes it; `refresh: true` asks
   * again). A server before 0.2.0 has `version` null and is taken to
   * serve `BASELINE_FEATURES`. Calls of a feature the server is known to
   * lack fail with "unsupported" without being sent.
   */
  async server(
    options: CallOptions & { readonly refresh?: boolean } = {},
  ): Promise<ServerInfo> {
    if (this.#server !== null && options.refresh !== true) {
      return this.#server;
    }
    if (this.#serverCall === null || options.refresh === true) {
      // One whoami for every caller, under no caller's signal: one that
      // gives up must not abort the others' answer.
      const call = this.whoami().then(
        (answer) => this.#server ?? serverInfoOf(answer),
      );
      this.#serverCall = call;
      // A failed call is not kept: the next one asks again.
      call.catch(() => {
        if (this.#serverCall === call) {
          this.#serverCall = null;
        }
      });
    }
    return untilAborted(this.#serverCall, options.signal);
  }

  /**
   * "unsupported" when the server is known (or, with `askNow`, found with
   * one `whoami`) to lack `feature`; else null.
   */
  async #unsupported(
    feature: ServerFeature,
    signal: AbortSignal | undefined,
    askNow: boolean,
  ): Promise<StrataError | null> {
    let known = this.#server;
    if (known === null && askNow && Date.now() >= this.#probeFailedUntil) {
      try {
        // One attempt, never retried: it only explains a 404 or 405.
        const response = await this.send({
          method: "GET",
          path: "/whoami",
          retries: 0,
          signal,
        });
        known = serverInfoOf(json<Whoami>(response));
        this.#server = known;
      } catch {
        // Cannot tell: the route's own answer stands, and the probe is
        // not sent again for a while.
        signal?.throwIfAborted();
        this.#probeFailedUntil = Date.now() + PROBE_FAILURE_MS;
        return null;
      }
    }
    return known !== null && !known.features.includes(feature)
      ? unsupportedError(feature, known)
      : null;
  }

  /**
   * This client's own recent writes, newest first, from its activity log:
   * what an agent did last, to pick up after a restart. A minted token
   * sees its own entries only. `cursor` from the previous page reads
   * older ones.
   */
  async activity(
    page: { cursor?: string; limit?: number } = {},
    options: CallOptions = {},
  ): Promise<ActivityPage> {
    const response = await this.send({
      method: "GET",
      path: "/me/activity",
      feature: "activity",
      query: { cursor: page.cursor, limit: page.limit },
      signal: options.signal,
    });
    return json<ActivityPage>(response);
  }

  /**
   * Mints a short-lived token for a sub-agent, within this token's scope
   * and budget (fields left out are this token's). Needs a client whose
   * policy allows delegation. The token is in the answer only, so a mint
   * is never retried: a retry would mint a second token (its secret is
   * kept by no one, but it counts until it expires), and one whose answer
   * was lost cannot be answered again. A failure with an unknown outcome
   * is a `StrataError` with `outcomeUnknown`; list the tokens
   * (`listTokens`) and revoke one not wanted.
   */
  async mintToken(
    request: {
      label?: string;
      ttlSeconds?: number;
      scope?: Partial<Whoami["scope"]>;
      budget?: { transferMinorPerDay?: number; writesPerHour?: number };
    } = {},
    options: CallOptions = {},
  ): Promise<ChildToken & { readonly token: string }> {
    const response = await this.send({
      method: "POST",
      path: "/tokens",
      feature: "tokens",
      json: request,
      retries: 0,
      signal: options.signal,
    });
    return json<ChildToken & { readonly token: string }>(response);
  }

  /** The live tokens this client minted; never their secrets. */
  async listTokens(options: CallOptions = {}): Promise<ChildToken[]> {
    const response = await this.send({
      method: "GET",
      path: "/tokens",
      feature: "tokens",
      signal: options.signal,
    });
    return json<{ tokens: ChildToken[] }>(response).tokens;
  }

  /** Revokes a minted token by its id. Idempotent. */
  async revokeToken(id: string, options: CallOptions = {}): Promise<void> {
    await this.send({
      method: "DELETE",
      path: `/tokens/${segment(id, "id")}`,
      feature: "tokens",
      signal: options.signal,
    });
  }

  /**
   * @internal Sends one request, retrying what is safe to retry, and
   * reads its answer to the end.
   */
  async send(request: Send): Promise<Answer> {
    const retries = request.retries ?? this.#options.retries ?? 3;
    // Built once, before any attempt: a request this client cannot build
    // (a header value that is not Latin-1, say) is the caller's mistake,
    // reported as such, and never sent or retried.
    const prepared = this.#prepare(request);
    // A route of a feature the server is known to lack, or a dry run sent
    // to a server known to lack them (which would write: an undo or a
    // change set too, whose route has a feature of its own), is never sent.
    const needed: ServerFeature[] = [];
    if (request.feature !== undefined) {
      needed.push(request.feature);
    }
    if (request.headers?.["x-stratadb-dry-run"] === "true") {
      needed.push("dry-run");
    }
    for (const feature of needed) {
      // semguard: -typescript/no-await-in-loop -- at most two checks of what is already known, no request
      const refused = await this.#unsupported(feature, request.signal, false);
      if (refused !== null) {
        throw refused;
      }
    }
    // Whether an attempt so far may have been applied: then the error this
    // call ends with says the outcome is unknown, whatever its own status,
    // so the caller sends it again with the same key rather than a new one.
    let unknown = false;
    const fail = (error: StrataError): StrataError =>
      unknown ? afterUnknown(error) : error;
    for (let attempt = 0; ; attempt++) {
      request.signal?.throwIfAborted();
      let response: Answer;
      try {
        // semguard: -typescript/no-await-in-loop -- each attempt is sent only after the previous one failed, with the same idempotency key
        response = await this.#attempt(
          prepared,
          request.signal,
          request.holdSeconds,
        );
      } catch (error) {
        if (request.signal?.aborted) {
          throw request.signal.reason;
        }
        // An answer the client refuses (a redirect, one too large): the
        // same every time, so never retried.
        if (error instanceof StrataError) {
          // semguard: -client-errors-quote-no-input -- a StrataError this client built (never a platform error's message); fail copies its own fields
          throw fail(error);
        }
        if (attempt >= retries || !transient(error)) {
          throw fail(transportError(error));
        }
        unknown = true;
        // semguard: -typescript/no-await-in-loop -- retries wait between attempts (backoff)
        await sleep(this.#backoff(attempt, null), request.signal);
        continue;
      }
      // A route an older server lacks answers 404 (405 under a path it
      // has): then one whoami tells a missing feature from a missing key.
      if (
        request.feature !== undefined &&
        (response.status === 404 || response.status === 405)
      ) {
        // semguard: -typescript/no-await-in-loop -- one whoami at most, never retried, after a 404 or 405
        const refused = await this.#unsupported(
          request.feature,
          request.signal,
          true,
        );
        if (refused !== null) {
          throw fail(refused);
        }
      }
      if (response.ok || request.accept?.includes(response.status)) {
        return response;
      }
      const failure = errorOf(response);
      // Retried only on a 429 or 503, as before; the server's
      // `retryable: false` (a 503 that needs an operator, say) only ever
      // stops a retry, never adds one, and the idempotency key stays the
      // same for every attempt.
      if (
        !RETRYABLE.has(response.status) ||
        failure.retryable === false ||
        attempt >= retries ||
        (failure.retryAfter ?? 0) * 1_000 >
          (this.#options.maxRetryAfterMs ?? 30_000)
      ) {
        throw fail(failure);
      }
      unknown ||= failure.outcomeUnknown;
      // semguard: -typescript/no-await-in-loop -- retries wait between attempts (backoff, or the server's Retry-After)
      await sleep(this.#backoff(attempt, failure.retryAfter), request.signal);
    }
  }

  /**
   * One attempt, its answer's body read to the end. The time limit and
   * the caller's signal run until then, so a body that stalls is given up
   * and retried like a lost connection.
   * @throws BodyFailure when the answer came but its body broke off.
   */
  async #attempt(
    prepared: Prepared,
    caller: AbortSignal | undefined,
    holdSeconds: number | undefined,
  ): Promise<Answer> {
    const controller = new AbortController();
    const limitMs = this.#options.timeoutMs ?? 10_000;
    // A long poll's own time limit: the wait, then the usual limit.
    const timeoutMs =
      limitMs > 0 &&
      holdSeconds !== undefined &&
      Number.isFinite(holdSeconds) &&
      holdSeconds > 0
        ? limitMs + holdSeconds * 1_000
        : limitMs;
    const timer =
      timeoutMs > 0
        ? setTimeout(
            () =>
              controller.abort(
                new DOMException("the attempt timed out", "TimeoutError"),
              ),
            timeoutMs,
          )
        : undefined;
    let signal: AbortSignal = controller.signal;
    let detach: (() => void) | undefined;
    if (caller !== undefined) {
      if (typeof AbortSignal.any === "function") {
        // Follows both, and leaves no listener on the caller's signal
        // once this attempt's request is gone.
        signal = AbortSignal.any([caller, controller.signal]);
      } else if (caller.aborted) {
        controller.abort(caller.reason);
      } else {
        const onAbort = () => controller.abort(caller.reason);
        caller.addEventListener("abort", onAbort, { once: true });
        detach = () => caller.removeEventListener("abort", onAbort);
      }
    }
    try {
      const response = await this.#fetch(prepared.request(signal));
      refuseRedirect(response);
      return {
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        headers: response.headers,
        body: await readBody(response, signal),
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      detach?.();
    }
  }

  /**
   * Builds the URL, headers and body of a request once; each attempt then
   * makes its own Request from them.
   * @throws StrataError `invalid_request` (status 0, outcome known) when
   *   they cannot be built.
   */
  #prepare(request: Send): Prepared {
    // Header values are checked by name before Headers sees them: its
    // errors quote the value (an idempotency key, the token).
    for (const [name, value] of Object.entries(request.headers ?? {})) {
      if (value !== undefined && !HEADER_VALUE.test(value)) {
        throw new StrataError(
          0,
          "invalid_request",
          `stratadb: the request cannot be built: the ${name} header has characters a header cannot carry`,
          null,
          null,
        );
      }
    }
    try {
      const url = new URL(`${this.#origin}${request.path}`);
      for (const [name, value] of Object.entries(request.query ?? {})) {
        if (value !== undefined) {
          url.searchParams.set(name, String(value));
        }
      }
      const headers = new Headers();
      if (request.anonymous !== true) {
        headers.set("authorization", `Bearer ${this.#options.token}`);
      }
      if (this.#options.caller !== undefined) {
        headers.set("x-stratadb-caller", this.#options.caller);
      }
      const correlation = this.#correlation();
      if (correlation.traceparent !== undefined) {
        headers.set("traceparent", correlation.traceparent);
      }
      if (correlation.requestId !== undefined) {
        headers.set("x-request-id", correlation.requestId);
      }
      for (const [name, value] of Object.entries(request.headers ?? {})) {
        if (value !== undefined) {
          headers.set(name, value);
        }
      }
      let body = request.body ?? null;
      if (request.json !== undefined) {
        headers.set("content-type", "application/json");
        body = JSON.stringify(request.json);
      }
      // A redirect is never followed: it would carry the token, and a
      // write's body, to wherever it points. "manual" hands it back
      // (refuseRedirect turns it into an error); Workers have no "error".
      const init: RequestInit = {
        method: request.method,
        headers,
        body,
        redirect: REDIRECT,
      };
      // Fails now, not on the first attempt, if they do not make a request.
      new Request(url, { method: request.method, headers, redirect: REDIRECT });
      return {
        request: (signal) => new Request(url, { ...init, signal }),
      };
    } catch (error) {
      // Not the error's message: the URL's, the Headers' and the
      // Request's quote what they were given (the token, a key).
      throw new StrataError(
        0,
        "invalid_request",
        `stratadb: the request cannot be built (${errorName(error)})`,
        null,
        null,
      );
    }
  }

  /**
   * The call's correlation headers from `traceContext`: only well-formed
   * values; nothing when the hook is absent, throws or answers anything
   * else. Never throws, and never quotes what the hook gave.
   */
  #correlation(): {
    traceparent?: string | undefined;
    requestId?: string | undefined;
  } {
    const hook = this.#options.traceContext;
    if (hook === undefined) {
      return {};
    }
    try {
      // Typed as declared, but checked as unknown: JavaScript callers, and
      // casts, can hand back anything.
      const context: TraceContext | null | undefined = hook();
      if (typeof context !== "object" || context === null) {
        return {};
      }
      const traceparent: unknown = context.traceparent;
      const requestId: unknown = context.requestId;
      return {
        traceparent:
          typeof traceparent === "string" && isTraceparent(traceparent)
            ? traceparent
            : undefined,
        requestId:
          typeof requestId === "string" && REQUEST_ID.test(requestId)
            ? requestId
            : undefined,
      };
    } catch {
      // Correlation is a convenience: a hook that fails costs the call
      // its trace id, never the call.
      return {};
    }
  }

  #fetch(request: Request): Promise<Response> {
    if (this.#options.fetch !== undefined) {
      return this.#options.fetch(request);
    }
    if (this.#options.binding !== undefined) {
      return this.#options.binding.fetch(request);
    }
    return fetch(request, { redirect: REDIRECT });
  }

  /**
   * @internal How long a long poll may wait, in seconds: 20, or two
   * seconds under the attempt's time limit.
   */
  longPollSeconds(): number {
    const timeoutMs = this.#options.timeoutMs ?? 10_000;
    if (timeoutMs <= 0) {
      return 20;
    }
    return Math.max(0, Math.min(20, Math.floor(timeoutMs / 1_000) - 2));
  }

  /** @internal How long to wait before retry number `attempt` + 1. */
  backoffMs(attempt: number): number {
    return this.#backoff(attempt, null);
  }

  /** Full-jitter exponential backoff, at least what the server asked for. */
  #backoff(attempt: number, retryAfter: number | null): number {
    const base = this.#options.retryBaseMs ?? 100;
    const max = this.#options.retryMaxMs ?? 5_000;
    const jittered = Math.random() * Math.min(max, base * 2 ** attempt);
    return Math.max(jittered, (retryAfter ?? 0) * 1_000);
  }
}

/** Key-value operations. */
export class KvApi {
  constructor(private readonly client: Strata) {}

  /** Reads a key as text. Null when it does not exist. */
  async get(key: string, options: GetOptions = {}): Promise<KvValue | null> {
    const response = await this.#read(key, options);
    if (response === null) {
      return null;
    }
    return { ...readMeta(response), value: decode(response.body) };
  }

  /** Reads a key as bytes, exactly as stored. Null when it does not exist. */
  async getBytes(
    key: string,
    options: GetOptions = {},
  ): Promise<KvBytes | null> {
    const response = await this.#read(key, options);
    if (response === null) {
      return null;
    }
    return {
      ...readMeta(response),
      value: response.body,
    };
  }

  /** Reads a key holding JSON. Null when it does not exist. */
  async getJson<T = unknown>(
    key: string,
    options: GetOptions = {},
  ): Promise<(Omit<KvValue, "value"> & { value: T }) | null> {
    const read = await this.get(key, options);
    if (read === null) {
      return null;
    }
    let value: T;
    try {
      value = JSON.parse(read.value);
    } catch {
      // Not the parser's own error, whose message quotes the value.
      throw new StrataError(
        200,
        "bad_response",
        "the key's value is not JSON: read it with get()",
        null,
        null,
      );
    }
    return { ...read, value };
  }

  /** Writes a key (text or bytes, up to 25 MiB). */
  async put(
    key: string,
    value: string | Uint8Array | ArrayBuffer,
    options: PutOptions = {},
  ): Promise<PutResult> {
    if (typeof value === "string") {
      // Sent as UTF-8, where a lone surrogate would become U+FFFD.
      wellFormed(value, "value");
    }
    const response = await this.client.send({
      method: "PUT",
      path: keyPath(key, options.branch),
      ...branchFeature(options.branch),
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
        "if-match": ifMatchOf(options),
        "if-none-match": options.ifAbsent === true ? "*" : undefined,
        "x-stratadb-ttl":
          options.ttlSeconds === undefined
            ? undefined
            : String(options.ttlSeconds),
        "x-stratadb-fence": fenceHeader(options.fence),
        ...dryRunHeader(options.dryRun),
      },
      // A Uint8Array is a valid body; recent DOM typings narrow it to
      // ArrayBuffer-backed arrays, which this API need not demand.
      body: value as BodyInit,
      signal: options.signal,
    });
    const body = json<{
      key: string;
      outcome: string;
      version: number;
      dryRun?: boolean;
      schemaWarnings?: SchemaWarning[];
    }>(response);
    return {
      key: body.key,
      version: body.version,
      created: body.outcome === "created",
      replayed:
        body.outcome === "would_replay" ||
        response.headers.get("idempotent-replayed") === "true",
      dryRun: body.dryRun === true,
      schemaWarnings: body.schemaWarnings ?? [],
    };
  }

  /** Writes a key as JSON. */
  putJson(
    key: string,
    value: unknown,
    options: PutOptions = {},
  ): Promise<PutResult> {
    return this.put(key, JSON.stringify(value), options);
  }

  /**
   * Deletes a key. Succeeds whether or not it existed. With `dryRun`,
   * deletes nothing and answers what the delete would do.
   */
  delete(
    key: string,
    options: DeleteOptions & { readonly dryRun: true },
  ): Promise<DeleteDryRun>;
  delete(key: string, options?: DeleteOptions): Promise<void>;
  async delete(
    key: string,
    options: DeleteOptions = {},
  ): Promise<void | DeleteDryRun> {
    const response = await this.client.send({
      method: "DELETE",
      path: keyPath(key, options.branch),
      ...branchFeature(options.branch),
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
        "if-match": ifMatchOf(options),
        "x-stratadb-fence": fenceHeader(options.fence),
        ...dryRunHeader(options.dryRun),
      },
      signal: options.signal,
    });
    if (options.dryRun === true) {
      return json<DeleteDryRun>(response);
    }
  }

  /**
   * Puts keys back as they were at a point of the change feed (a cursor
   * of `changes`), as one commit: keys created since are deleted, deleted
   * ones come back. Nothing written since the undo read the keys is ever
   * overwritten: then nothing is undone, and the StrataError
   * "transaction_conflict" lists the keys in `details.changed`.
   * @throws StrataError "invalid_request" with `details.changedKeys` when
   *   a prefix has more than 16 changed keys (undo them by `keys`, a page
   *   at a time), or `details.unrestorableKeys` when a large value's
   *   object is gone; "cursor_expired" past the five minutes of history.
   */
  async undo(
    request: UndoRequest,
    options: UndoOptions = {},
  ): Promise<UndoResult> {
    const body: Record<string, unknown> = { cursors: request.cursors };
    if ("prefix" in request) {
      wellFormed(request.prefix, "prefix");
      body["prefix"] = request.prefix;
      if (request.by !== undefined) {
        body["by"] = request.by;
      }
    } else {
      for (const key of request.keys) {
        wellFormed(key, "key");
      }
      body["keys"] = request.keys;
    }
    const response = await this.client.send({
      method: "POST",
      path: "/kv-undo",
      feature: "undo",
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
        ...dryRunHeader(options.dryRun),
      },
      json: body,
      signal: options.signal,
    });
    const answer = json<{
      outcome: UndoResult["outcome"];
      keys: UndoKey[];
      snapshots?: Record<string, number>;
      dryRun?: boolean;
    }>(response);
    return {
      outcome: answer.outcome,
      keys: answer.keys,
      snapshots: answer.snapshots ?? {},
      replayed:
        answer.outcome === "would_replay" ||
        response.headers.get("idempotent-replayed") === "true",
      dryRun: answer.dryRun === true,
    };
  }

  /**
   * Lists one page of the keys starting with `prefix`, which must contain
   * a whole hash tag ("{user:42}:", not "user:").
   */
  async list(prefix: string, options: ListOptions = {}): Promise<ListPage> {
    // A query string carries UTF-8, where a lone surrogate would become
    // U+FFFD and list another prefix.
    wellFormed(prefix, "prefix");
    if (options.after !== undefined) {
      wellFormed(options.after, "after");
    }
    const response = await this.client.send({
      method: "GET",
      path: branchPath(options.branch, "/kv"),
      ...branchFeature(options.branch),
      query: {
        prefix,
        after: options.after,
        limit: options.limit,
        snapshot: options.snapshot,
        values: options.values === false ? "false" : undefined,
      },
      signal: options.signal,
    });
    return json<ListPage>(response);
  }

  /**
   * Every key starting with `prefix`, page by page, all at one snapshot
   * (on a branch, which reads the live keys as they are now, each page at
   * its own moment).
   */
  async *listAll(
    prefix: string,
    options: Omit<ListOptions, "after"> = {},
  ): AsyncGenerator<KvItem> {
    let page = await this.list(prefix, options);
    for (;;) {
      yield* page.items;
      if (page.next === null) {
        return;
      }
      // semguard: -typescript/no-await-in-loop -- each page's cursor and snapshot come from the previous page
      page = await this.list(prefix, {
        ...options,
        after: page.next,
        ...(options.branch === undefined ? { snapshot: page.snapshot } : {}),
      });
    }
  }

  /**
   * One page of the change feed of `prefix` (which must contain a whole
   * hash tag): the changes committed under it after `options.cursor`.
   * With `options.waitSeconds`, the request's time limit is `timeoutMs`
   * plus the wait (the server holds the answer that long).
   * @throws StrataError `cursor_expired` (410) when the history after the
   *   cursor is gone (kept about five minutes after it is superseded):
   *   read the data again (`listAll`), and start a new feed.
   */
  async changes(
    prefix: string,
    options: ChangesOptions = {},
  ): Promise<ChangesPage> {
    return this.#changes(
      prefix,
      options.cursor,
      options.limit,
      options.waitSeconds,
      options.signal,
      options.by,
    );
  }

  async #changes(
    prefix: string,
    cursor: string | undefined,
    limit: number | undefined,
    waitSeconds: number | undefined,
    signal: AbortSignal | undefined,
    by: string | undefined,
  ): Promise<ChangesPage> {
    // A query string carries UTF-8, where a lone surrogate would become
    // U+FFFD and follow another prefix.
    wellFormed(prefix, "prefix");
    const response = await this.client.send({
      method: "GET",
      path: "/kv-changes",
      feature: "changes",
      query: { prefix, cursor, limit, wait: waitSeconds, by },
      signal,
      holdSeconds: waitSeconds,
    });
    return json<ChangesPage>(response);
  }

  /**
   * Follows every change committed under `prefix`, for as long as the
   * caller iterates (stop with `break` or `options.signal`). Each batch
   * is one page of changes, in commit order, with the cursor to resume
   * after it; a batch with no changes only moves the cursor on. Requests
   * long-poll, so a quiet prefix costs one request every `waitSeconds`.
   *
   * A request that gets no answer, or a 429 or 503, is sent again with
   * the same cursor (reading the feed changes nothing), with backoff,
   * however often that happens.
   * @throws StrataError `cursor_expired` when history after the cursor
   *   is gone: read the data again (`listAll`) and watch from a new
   *   cursor. Any other error that a retry cannot fix (a 4xx) as well.
   */
  async *watchPrefix(
    prefix: string,
    options: WatchOptions = {},
  ): AsyncGenerator<KvChangeBatch> {
    const wait = Math.min(
      options.waitSeconds ?? this.client.longPollSeconds(),
      LIMITS.changesWaitSeconds,
    );
    let cursor = options.cursor;
    let more = false;
    let failures = 0;
    // Empty pages in a row that did not wait (with a wait of 0): each is
    // followed by a pause, so a quiet prefix is not asked again at once.
    let idle = 0;
    for (;;) {
      let page: ChangesPage;
      const waited = more || cursor === undefined ? 0 : wait;
      try {
        // semguard: -typescript/no-await-in-loop -- each page's cursor comes from the previous page
        page = await this.#changes(
          prefix,
          cursor,
          options.limit,
          waited,
          options.signal,
          options.by,
        );
      } catch (error) {
        // Sent again: one that got no answer, or a 429 or 503, once
        // `send` has used up its own retries.
        const again =
          error instanceof StrataError &&
          (error.code === "network" ||
            error.code === "timeout" ||
            error.status === 429 ||
            error.status === 503);
        if (!again) {
          throw error;
        }
        // semguard: -typescript/no-await-in-loop -- a failed page is asked again only after a backoff
        await sleep(this.client.backoffMs(failures), options.signal);
        failures += 1;
        continue;
      }
      failures = 0;
      more = page.more;
      const empty = page.changes.length === 0 && !page.more;
      const pause = empty && waited === 0 && cursor !== undefined;
      if (page.changes.length > 0 || page.cursor !== cursor) {
        cursor = page.cursor;
        yield { changes: page.changes, cursor };
      }
      if (pause) {
        // semguard: -typescript/no-await-in-loop -- an empty page is followed by a pause before the next is asked for
        await sleep(
          Math.max(IDLE_PAUSE_MIN_MS, this.client.backoffMs(idle)),
          options.signal,
        );
        idle += 1;
      } else {
        idle = 0;
      }
    }
  }

  /**
   * Reads many keys, from any slots, one snapshot per slot. More than
   * LIMITS.batchKeys keys (or LIMITS.batchBodyBytes of them as JSON) are
   * split into several requests, at most
   * GET_MANY_CONCURRENCY of them in flight at once, keeping each slot's
   * keys in one request so that they are read at one snapshot. A slot
   * with more keys than one request takes cannot be: its keys are read at
   * more than one snapshot, and `snapshots` gives the earliest of them.
   * The first request that fails stops the others, and its error is
   * thrown.
   */
  async getMany(
    keys: readonly string[],
    options: CallOptions & BranchOption = {},
  ): Promise<BatchResult> {
    if (options.branch !== undefined) {
      branchId(options.branch);
    }
    const chunks = batchChunks(keys);
    const stop = new AbortController();
    const caller = options.signal;
    let signal = stop.signal;
    let detach: (() => void) | undefined;
    if (caller !== undefined) {
      if (typeof AbortSignal.any === "function") {
        signal = AbortSignal.any([caller, stop.signal]);
      } else if (caller.aborted) {
        stop.abort(caller.reason);
      } else {
        const onAbort = () => stop.abort(caller.reason);
        caller.addEventListener("abort", onAbort, { once: true });
        detach = () => caller.removeEventListener("abort", onAbort);
      }
    }
    const results: BatchResult[] = new Array(chunks.length);
    let next = 0;
    let failure: { readonly error: unknown } | undefined;
    const worker = async (): Promise<void> => {
      try {
        while (failure === undefined && next < chunks.length) {
          const index = next++;
          results[index] = json<BatchResult>(
            // semguard: -typescript/no-await-in-loop -- a worker sends one chunk at a time; the workers run concurrently, and their count bounds the requests in flight
            await this.client.send({
              method: "POST",
              path: branchPath(options.branch, "/batch/get"),
              ...branchFeature(options.branch),
              json: { keys: chunks[index] },
              signal,
            }),
          );
        }
      } catch (error) {
        if (failure === undefined) {
          failure = { error };
          stop.abort(error);
        }
      }
    };
    try {
      await Promise.all(
        Array.from(
          { length: Math.min(GET_MANY_CONCURRENCY, chunks.length) },
          worker,
        ),
      );
    } finally {
      detach?.();
    }
    if (failure !== undefined) {
      throw failure.error;
    }
    const found = new Map<string, KvItem>();
    const snapshots: Record<string, number> = {};
    for (const result of results) {
      for (const item of result.items) {
        found.set(item.key, item);
      }
      for (const [slot, snapshot] of Object.entries(result.snapshots)) {
        const earlier = snapshots[slot];
        snapshots[slot] =
          earlier === undefined ? snapshot : Math.min(earlier, snapshot);
      }
    }
    return {
      items: keys.map(
        (key) => found.get(key) ?? { key, value: null, version: null },
      ),
      snapshots,
    };
  }

  async #read(key: string, options: GetOptions): Promise<Answer | null> {
    const response = await this.client.send({
      method: "GET",
      path: keyPath(key, options.branch),
      ...branchFeature(options.branch),
      query: { snapshot: options.snapshot },
      headers: {
        "cache-control":
          options.maxStaleSeconds === undefined
            ? undefined
            : `max-stale=${options.maxStaleSeconds}`,
        "x-stratadb-min-snapshot":
          options.minSnapshot === undefined
            ? undefined
            : String(options.minSnapshot),
      },
      accept: [404],
      signal: options.signal,
    });
    if (response.status === 404) {
      // Null only for the key's own absence, which a key read answers
      // with its snapshot (and, on a branch, x-stratadb-branched). Any
      // other 404 (a branch gone, a route a server does not have, as on a
      // release from before branches) is an error, never an absent key.
      const error = errorOf(response);
      if (
        error.code !== "not_found" ||
        response.headers.get("x-stratadb-snapshot") === null ||
        (options.branch !== undefined &&
          response.headers.get("x-stratadb-branched") === null)
      ) {
        throw error;
      }
      return null;
    }
    return response;
  }
}

/**
 * Change sets: key-value writes staged for an operator's review, applied
 * as one commit when approved, only if no key changed since.
 */
export class ChangesetsApi {
  constructor(private readonly client: Strata) {}

  /**
   * Stages writes; nothing is written. With `dryRun`, validates and
   * answers the diff without staging.
   */
  propose(
    writes: readonly TxnWrite[],
    options: ProposeOptions & { readonly dryRun: true },
  ): Promise<ChangesetDryRun>;
  propose(
    writes: readonly TxnWrite[],
    options?: ProposeOptions,
  ): Promise<Changeset>;
  async propose(
    writes: readonly TxnWrite[],
    options: ProposeOptions = {},
  ): Promise<Changeset | ChangesetDryRun> {
    for (const write of writes) {
      wellFormed(write.key, "key");
      if ("value" in write) {
        wellFormed(write.value, "value");
      }
    }
    const response = await this.client.send({
      method: "POST",
      path: "/changesets",
      feature: "changesets",
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
        ...dryRunHeader(options.dryRun),
      },
      json:
        options.ttlSeconds === undefined
          ? { writes }
          : { writes, ttlSeconds: options.ttlSeconds },
      signal: options.signal,
    });
    if (options.dryRun === true) {
      return json<ChangesetDryRun>(response);
    }
    return {
      ...json<Changeset>(response),
      replayed: response.headers.get("idempotent-replayed") === "true",
    };
  }

  /**
   * Where one of this client's change sets stands; null when none is
   * known (another client's, or purged a day after its decision).
   */
  async status(
    id: string,
    options: CallOptions = {},
  ): Promise<Changeset | null> {
    const response = await this.client.send({
      method: "GET",
      path: `/changesets/${segment(id, "id")}`,
      feature: "changesets",
      accept: [404],
      signal: options.signal,
    });
    return response.status === 404 ? null : json<Changeset>(response);
  }
}

/**
 * Sagas: steps (key-value commits, transfers) the server runs to the end:
 * every one applied, or the applied ones compensated, newest first. Not
 * atomic: other readers see the steps land one by one.
 */
export class SagasApi {
  constructor(private readonly client: Strata) {}

  /**
   * Starts a saga, and answers where it stands after the server ran what
   * it could at once. Send it again with the same `idempotencyKey` after
   * an unknown outcome: it answers the same saga. With `dryRun`, checks
   * the plan and the token's scope, and runs nothing.
   */
  start(
    steps: readonly SagaStep[],
    options: SagaOptions & { readonly dryRun: true },
  ): Promise<SagaDryRun>;
  start(steps: readonly SagaStep[], options?: SagaOptions): Promise<Saga>;
  async start(
    steps: readonly SagaStep[],
    options: SagaOptions = {},
  ): Promise<Saga | SagaDryRun> {
    for (const step of steps) {
      if ("kv" in step) {
        for (const write of step.kv.writes) {
          wellFormed(write.key, "key");
          if ("value" in write) {
            wellFormed(write.value, "value");
          }
        }
      }
    }
    const response = await this.client.send({
      method: "POST",
      path: "/sagas",
      feature: "sagas",
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
        ...dryRunHeader(options.dryRun),
      },
      json:
        options.ttlSeconds === undefined
          ? { steps }
          : { steps, ttlSeconds: options.ttlSeconds },
      signal: options.signal,
    });
    if (options.dryRun === true) {
      return json<SagaDryRun>(response);
    }
    return {
      ...json<Saga>(response),
      replayed: response.headers.get("idempotent-replayed") === "true",
    };
  }

  /** Where one of this client's sagas stands; null when none is known. */
  async status(id: string, options: CallOptions = {}): Promise<Saga | null> {
    const response = await this.client.send({
      method: "GET",
      path: `/sagas/${segment(id, "id")}`,
      feature: "sagas",
      accept: [404],
      signal: options.signal,
    });
    return response.status === 404 ? null : json<Saga>(response);
  }

  /** This client's sagas (100 at most), optionally only those in `status`. */
  async list(
    options: CallOptions & { readonly status?: SagaStatusName } = {},
  ): Promise<readonly Saga[]> {
    const response = await this.client.send({
      method: "GET",
      path: "/sagas",
      query: { status: options.status },
      feature: "sagas",
      signal: options.signal,
    });
    return json<{ sagas: Saga[] }>(response).sagas;
  }

  /**
   * Stops a running saga: it compensates what it applied (once a step in
   * doubt, or one waiting for approval, is resolved). `cancelled: false`
   * when it was not running. Safe to send again.
   */
  async cancel(
    id: string,
    options: CallOptions = {},
  ): Promise<Saga & { readonly cancelled: boolean }> {
    const response = await this.client.send({
      method: "POST",
      path: `/sagas/${segment(id, "id")}/cancel`,
      feature: "sagas",
      json: {},
      signal: options.signal,
    });
    return json<Saga & { cancelled: boolean }>(response);
  }
}

/**
 * Branches: a private, copy-on-write copy of a key prefix to try writes
 * in. Pass a branch's id as `branch` to the `kv` reads and writes; what
 * it wrote reaches the live keys only once `propose` makes it a change
 * set and an operator approves it.
 */
export class BranchesApi {
  constructor(private readonly client: Strata) {}

  /**
   * Makes a branch of `prefix` (in the token's scope, with a whole
   * {hash tag}). Retried with one `Idempotency-Key`, so a retry answers
   * the branch the first attempt made rather than making another.
   * @throws StrataError "branch_full" past 8 branches of this client on
   *   the prefix's shard.
   */
  async create(
    prefix: string,
    options: BranchCreateOptions = {},
  ): Promise<Branch> {
    wellFormed(prefix, "prefix");
    const response = await this.client.send({
      method: "POST",
      path: "/branches",
      feature: "branches",
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
      },
      json:
        options.ttlSeconds === undefined
          ? { prefix }
          : { prefix, ttlSeconds: options.ttlSeconds },
      signal: options.signal,
    });
    return json<Branch>(response);
  }

  /**
   * The branch and its diff against the live keys; null when it is gone
   * (discarded, expired, dropped by a promotion or a restore). Any other
   * 404 (a server without branches) is thrown.
   */
  async get(
    branch: Pick<Branch, "id" | "prefix">,
    options: CallOptions = {},
  ): Promise<BranchWithDiff | null> {
    wellFormed(branch.prefix, "prefix");
    const response = await this.client.send({
      method: "GET",
      path: `/branches/${segment(branchId(branch.id), "id")}`,
      feature: "branches",
      query: { prefix: branch.prefix },
      accept: [404],
      signal: options.signal,
    });
    if (response.status === 404) {
      // Only the branch's own absence is null; a server without branches
      // answers not_found for the route, which is an error.
      const error = errorOf(response);
      if (error.code !== "branch_not_found") {
        throw error;
      }
      return null;
    }
    return json<BranchWithDiff>(response);
  }

  /**
   * Proposes what the branch wrote as a change set (see `changesets`),
   * each key required to be still at the live version the branch wrote
   * over. The branch then takes no writes.
   * @throws StrataError "transaction_conflict" with `details.changed`
   *   when live keys changed since the branch wrote them: nothing staged,
   *   and the branch takes writes again.
   */
  async propose(
    branch: Pick<Branch, "id" | "prefix">,
    options: BranchProposeOptions = {},
  ): Promise<Changeset & { readonly branch: Branch | null }> {
    wellFormed(branch.prefix, "prefix");
    const response = await this.client.send({
      method: "POST",
      path: `/branches/${segment(branchId(branch.id), "id")}/changeset`,
      feature: "branches",
      query: { prefix: branch.prefix },
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
      },
      json:
        options.ttlSeconds === undefined
          ? {}
          : { ttlSeconds: options.ttlSeconds },
      signal: options.signal,
    });
    return {
      ...json<Changeset & { branch: Branch | null }>(response),
      replayed: response.headers.get("idempotent-replayed") === "true",
    };
  }

  /**
   * Throws the branch away. False when it was already gone: expired,
   * dropped, or discarded by an attempt of this same call whose answer was
   * lost (a discard is sent again after a transient failure).
   */
  async discard(
    branch: Pick<Branch, "id" | "prefix">,
    options: CallOptions = {},
  ): Promise<boolean> {
    wellFormed(branch.prefix, "prefix");
    const response = await this.client.send({
      method: "DELETE",
      path: `/branches/${segment(branchId(branch.id), "id")}`,
      feature: "branches",
      query: { prefix: branch.prefix },
      signal: options.signal,
    });
    return json<{ discarded: boolean }>(response).discarded;
  }
}

/** Transactions over several keys. */
export class TransactionsApi {
  constructor(private readonly client: Strata) {}

  /** Reads keys of one slot (one hash tag) at one consistent snapshot. */
  async read(
    keys: readonly string[],
    options: { snapshot?: number } & CallOptions = {},
  ): Promise<TxnReadResult> {
    for (const key of keys) {
      wellFormed(key, "key");
    }
    const response = await this.client.send({
      method: "POST",
      path: "/transactions/read",
      json:
        options.snapshot === undefined
          ? { keys }
          : { keys, snapshot: options.snapshot },
      signal: options.signal,
    });
    return json<TxnReadResult>(response);
  }

  /**
   * Applies `writes` atomically if every key in `reads` is still at its
   * version (else a `StrataError` with code "transaction_conflict"). May
   * span slots.
   */
  async commit(
    commit: { reads?: readonly TxnRead[]; writes: readonly TxnWrite[] },
    options: CommitOptions = {},
  ): Promise<CommitResult> {
    for (const read of commit.reads ?? []) {
      wellFormed(read.key, "key");
    }
    for (const write of commit.writes) {
      wellFormed(write.key, "key");
      if ("value" in write) {
        wellFormed(write.value, "value");
      }
    }
    const response = await this.client.send({
      method: "POST",
      path: "/transactions/commit",
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
        "x-stratadb-fence": fenceHeader(options.fence),
        ...dryRunHeader(options.dryRun),
      },
      json: { reads: commit.reads ?? [], writes: commit.writes },
      signal: options.signal,
    });
    const body = json<{
      snapshot?: number;
      snapshots?: Record<string, number>;
      versions?: Record<string, number>;
      outcome?: string;
      dryRun?: boolean;
      schemaWarnings?: SchemaWarning[];
      failure?: { code: string; reason: string };
    }>(response);
    return {
      ...(body.failure === undefined ? {} : { failure: body.failure }),
      snapshot: body.snapshot ?? null,
      snapshots: body.snapshots ?? {},
      versions: body.versions ?? {},
      replayed:
        body.outcome === "would_replay" ||
        response.headers.get("idempotent-replayed") === "true",
      dryRun: body.dryRun === true,
      schemaWarnings: body.schemaWarnings ?? [],
    };
  }

  /**
   * Read, compute, commit; again from the read on a conflict, after a
   * jittered backoff so that contending writers spread out. `run` gets
   * the keys' current items and returns the writes. Keys must share a slot.
   */
  async update(
    keys: readonly string[],
    run: (
      items: ReadonlyMap<string, KvItem>,
    ) => readonly TxnWrite[] | Promise<readonly TxnWrite[]>,
    options: { attempts?: number } & CallOptions = {},
  ): Promise<CommitResult> {
    const attempts = options.attempts ?? 5;
    const signal = options.signal;
    const call: CallOptions = signal === undefined ? {} : { signal };
    for (let attempt = 1; ; attempt++) {
      // semguard: -typescript/no-await-in-loop -- each attempt reads afresh after the previous attempt's commit conflicted
      const view = await this.read(keys, call);
      const items = new Map(view.items.map((item) => [item.key, item]));
      // semguard: -typescript/no-await-in-loop -- the writes are computed from this attempt's read
      const writes = await run(items);
      try {
        // semguard: -typescript/no-await-in-loop -- the commit is tried again only if this attempt's conflicted
        return await this.commit(
          {
            reads: view.items.map((item) => ({
              key: item.key,
              version: item.version,
            })),
            writes,
          },
          call,
        );
      } catch (error) {
        if (
          error instanceof StrataError &&
          error.code === "transaction_conflict" &&
          attempt < attempts
        ) {
          // semguard: -typescript/no-await-in-loop -- a conflicted commit is retried after a backoff
          await sleep(this.client.backoffMs(attempt - 1), signal);
          continue;
        }
        throw error;
      }
    }
  }
}

/** The ledger: accounts and transfers. */
export class LedgerApi {
  constructor(private readonly client: Strata) {}

  /**
   * Opens an account, or returns it if it exists. With `dryRun`, opens
   * nothing and answers whether it would be created.
   */
  openAccount(
    accountId: string,
    kind: AccountKind | undefined,
    options: CallOptions & { readonly dryRun: true },
  ): Promise<AccountDryRun>;
  openAccount(
    accountId: string,
    kind?: AccountKind,
    options?: CallOptions & { readonly dryRun?: boolean },
  ): Promise<Account>;
  async openAccount(
    accountId: string,
    kind: AccountKind = "user",
    options: CallOptions & { readonly dryRun?: boolean } = {},
  ): Promise<Account | AccountDryRun> {
    const response = await this.client.send({
      method: "PUT",
      path: `/ledger/accounts/${segment(accountId, "accountId")}`,
      headers: dryRunHeader(options.dryRun),
      json: { kind },
      signal: options.signal,
    });
    return options.dryRun === true
      ? json<AccountDryRun>(response)
      : json<Account>(response);
  }

  /** An account and its balance. Null when it does not exist. */
  async account(
    accountId: string,
    options: CallOptions = {},
  ): Promise<Account | null> {
    const response = await this.client.send({
      method: "GET",
      path: `/ledger/accounts/${segment(accountId, "accountId")}`,
      accept: [404],
      signal: options.signal,
    });
    if (response.status === 404) {
      return null;
    }
    return json<Account>(response);
  }

  /** One page of an account's history, oldest first. */
  async entries(
    accountId: string,
    options: { after?: number; limit?: number } & CallOptions = {},
  ): Promise<EntryPage> {
    const response = await this.client.send({
      method: "GET",
      path: `/ledger/accounts/${segment(accountId, "accountId")}/entries`,
      query: { after: options.after, limit: options.limit },
      signal: options.signal,
    });
    return json<EntryPage>(response);
  }

  /**
   * Where a transfer run by a coordinator stands: one waiting for
   * approval, and for a day after it is decided. Null when none is known
   * (one run on a single shard: send it again with the same id).
   */
  async transferStatus(
    transferId: string,
    options: CallOptions = {},
  ): Promise<TransferStatus | null> {
    const response = await this.client.send({
      method: "GET",
      path: `/ledger/transfers/${segment(transferId, "transferId")}`,
      feature: "approvals",
      accept: [404],
      signal: options.signal,
    });
    return response.status === 404 ? null : json<TransferStatus>(response);
  }

  /**
   * Moves money, exactly once per transfer id. A transfer the token's
   * policy holds for an operator comes back `status: "pending_approval"`.
   */
  async transfer(
    request: TransferRequest,
    options: CallOptions & {
      /**
       * Check the transfer (scope, accounts, funds, the id's earlier use)
       * on each account's shard, moving nothing. Not a reservation.
       */
      readonly dryRun?: boolean;
    } = {},
  ): Promise<Transfer> {
    const response = await this.client.send({
      method: "POST",
      path: "/ledger/transfers",
      headers: {
        "idempotency-key": request.id ?? defaultTransferId(request),
        ...dryRunHeader(options.dryRun),
      },
      json: {
        fromAccount: request.from,
        toAccount: request.to,
        amount: request.amount,
      },
      signal: options.signal,
    });
    if (options.dryRun === true) {
      const rehearsed = json<{
        outcome: string;
        transfer: Omit<Transfer, "replayed" | "dryRun" | "status">;
      }>(response);
      return {
        ...rehearsed.transfer,
        replayed: rehearsed.outcome === "would_replay",
        dryRun: true,
        status:
          rehearsed.outcome === "would_pend_approval"
            ? "pending_approval"
            : "committed",
      };
    }
    if (response.status === 202) {
      const pending =
        json<Pick<Transfer, "transferId" | "approvalId" | "expiresAt">>(
          response,
        );
      return {
        fromAccount: request.from,
        toAccount: request.to,
        amount: request.amount,
        ...pending,
        replayed: false,
        dryRun: false,
        status: "pending_approval",
      };
    }
    const body =
      json<Omit<Transfer, "replayed" | "dryRun" | "status">>(response);
    return {
      ...body,
      replayed: response.headers.get("idempotent-replayed") === "true",
      dryRun: false,
      status: "committed",
    };
  }
}

/**
 * Leases: locks that expire, each grant with a fencing token that only
 * grows, for `fence` on `kv.put`, `kv.delete` and `transactions.commit`.
 */
export class LeasesApi {
  constructor(private readonly client: Strata) {}

  /** The lease's state: who holds it, with which token, until when. */
  async get(name: string, options: CallOptions = {}): Promise<LeaseState> {
    const response = await this.client.send({
      method: "GET",
      path: `/leases/${segment(name, "lease")}`,
      feature: "leases",
      signal: options.signal,
    });
    return json<LeaseState>(response);
  }

  /** Takes the lease for `ttlMs`, with a new token (or `lease_held`). */
  async acquire(
    name: string,
    holder: string,
    ttlMs: number,
    options: KeyedOptions = {},
  ): Promise<LeaseGrant> {
    return grantOf(
      await this.#post(name, "acquire", { holder, ttlMs }, options),
    );
  }

  /** Extends a held lease, keeping its token; `lease_lost` once it is not. */
  async renew(
    name: string,
    token: number,
    ttlMs: number,
    options: KeyedOptions = {},
  ): Promise<LeaseGrant> {
    return grantOf(await this.#post(name, "renew", { token, ttlMs }, options));
  }

  /** Gives the lease up; `lease_lost` when the token no longer holds it. */
  async release(
    name: string,
    token: number,
    options: KeyedOptions = {},
  ): Promise<void> {
    await this.#post(name, "release", { token }, options);
  }

  #post(
    name: string,
    action: string,
    body: Record<string, unknown>,
    options: KeyedOptions,
  ): Promise<Answer> {
    return this.client.send({
      method: "POST",
      path: `/leases/${segment(name, "lease")}/${segment(action, "action")}`,
      feature: "leases",
      headers: { "idempotency-key": keyOf(options) },
      json: body,
      signal: options.signal,
    });
  }
}

/** A claimed item, as ack, release and extend name it. */
export type ClaimRef = Pick<ClaimedItem, "id" | "claimToken">;

/** Work queues: each item handed to one claimer at a time, in order. */
export class QueuesApi {
  constructor(private readonly client: Strata) {}

  /** Adds an item (any JSON value); once per `idempotencyKey` (24 h). */
  async enqueue(
    queue: string,
    value: unknown,
    options: {
      /** Hidden for this long first, in milliseconds. */
      readonly delayMs?: number;
      /** Claims without an ack before it is dead (default 5). */
      readonly maxAttempts?: number;
    } & KeyedOptions = {},
  ): Promise<{ readonly id: number; readonly replayed: boolean }> {
    const response = await this.client.send({
      method: "POST",
      path: `/queues/${segment(queue, "queue")}/items`,
      feature: "queues",
      headers: { "idempotency-key": keyOf(options) },
      json: {
        value,
        delayMs: options.delayMs,
        maxAttempts: options.maxAttempts,
      },
      signal: options.signal,
    });
    return {
      id: json<{ id: number }>(response).id,
      replayed: response.headers.get("idempotent-replayed") === "true",
    };
  }

  /** Claims up to `max` ready items (default 1), oldest first, hidden
   * for `visibilityTimeoutMs` (default 30 s). Empty when none is ready. */
  async claim<T = unknown>(
    queue: string,
    options: {
      readonly max?: number;
      readonly visibilityTimeoutMs?: number;
    } & KeyedOptions = {},
  ): Promise<readonly ClaimedItem<T>[]> {
    const response = await this.client.send({
      method: "POST",
      path: `/queues/${segment(queue, "queue")}/claim`,
      feature: "queues",
      headers: { "idempotency-key": keyOf(options) },
      json: {
        max: options.max,
        visibilityTimeoutMs: options.visibilityTimeoutMs,
      },
      signal: options.signal,
    });
    return json<{ items: ClaimedItem<T>[] }>(response).items;
  }

  /** Deletes a claimed item; `claim_lost` once its claim lapsed. */
  async ack(
    queue: string,
    item: ClaimRef,
    options: KeyedOptions = {},
  ): Promise<void> {
    await this.#item(queue, item, "ack", {}, options);
  }

  /** Hands a claimed item back (dead after its last attempt). */
  async release(
    queue: string,
    item: ClaimRef,
    options: { readonly delayMs?: number } & KeyedOptions = {},
  ): Promise<{ readonly dead: boolean; readonly visibleAt: number | null }> {
    const delayMs = options.delayMs;
    const response = await this.#item(
      queue,
      item,
      "release",
      { delayMs },
      options,
    );
    return json<{ dead: boolean; visibleAt: number | null }>(response);
  }

  /** Keeps a claimed item hidden for `visibilityTimeoutMs` from now. */
  async extend(
    queue: string,
    item: ClaimRef,
    visibilityTimeoutMs: number,
    options: KeyedOptions = {},
  ): Promise<{ readonly claimExpiresAt: number }> {
    const extra = { visibilityTimeoutMs };
    const response = await this.#item(queue, item, "extend", extra, options);
    return json<{ claimExpiresAt: number }>(response);
  }

  /** The queue's counts. */
  async stats(queue: string, options: CallOptions = {}): Promise<QueueStats> {
    const response = await this.client.send({
      method: "GET",
      path: `/queues/${segment(queue, "queue")}`,
      feature: "queues",
      signal: options.signal,
    });
    return json<QueueStats>(response);
  }

  /** One page of dead items, by id; pass `next` as `after` for the next. */
  async dead<T = unknown>(
    queue: string,
    options: {
      readonly after?: number;
      readonly limit?: number;
    } & CallOptions = {},
  ): Promise<{
    readonly items: readonly DeadItem<T>[];
    readonly next: number | null;
  }> {
    const response = await this.client.send({
      method: "GET",
      path: `/queues/${segment(queue, "queue")}/dead`,
      feature: "queues",
      query: { after: options.after, limit: options.limit },
      signal: options.signal,
    });
    return json<{ items: DeadItem<T>[]; next: number | null }>(response);
  }

  /** Makes a dead item ready again, its attempts reset. */
  async requeue(
    queue: string,
    id: number,
    options: CallOptions = {},
  ): Promise<void> {
    await this.client.send({
      method: "POST",
      path: `/queues/${segment(queue, "queue")}/dead/${segment(String(id), "id")}/requeue`,
      feature: "queues",
      signal: options.signal,
    });
  }

  /** Deletes a dead item. */
  async deleteDead(
    queue: string,
    id: number,
    options: CallOptions = {},
  ): Promise<void> {
    await this.client.send({
      method: "DELETE",
      path: `/queues/${segment(queue, "queue")}/dead/${segment(String(id), "id")}`,
      feature: "queues",
      signal: options.signal,
    });
  }

  #item(
    queue: string,
    item: ClaimRef,
    action: string,
    body: Record<string, unknown>,
    options: KeyedOptions,
  ): Promise<Answer> {
    return this.client.send({
      method: "POST",
      path: `/queues/${segment(queue, "queue")}/items/${segment(String(item.id), "id")}/${segment(action, "action")}`,
      feature: "queues",
      headers: { "idempotency-key": keyOf(options) },
      json: { ...body, claimToken: item.claimToken },
      signal: options.signal,
    });
  }
}

function grantOf(response: Answer): LeaseGrant {
  return {
    ...json<Omit<LeaseGrant, "replayed">>(response),
    replayed: response.headers.get("idempotent-replayed") === "true",
  };
}

function keyOf(options: KeyedOptions): string {
  return options.idempotencyKey ?? crypto.randomUUID();
}

/**
 * The `x-stratadb-fence` header of a fence, or undefined without one. The
 * server refuses a token that is not a positive integer.
 */
function fenceHeader(fence: Fence | undefined): string | undefined {
  return fence && `${segment(fence.lease, "lease")}=${fence.token}`;
}

/** The header that asks for a dry run, when one is asked for. */
function dryRunHeader(dryRun: boolean | undefined): Record<string, string> {
  return dryRun === true ? { "x-stratadb-dry-run": "true" } : {};
}

/** A branch id: what `branches.create` answers. */
const BRANCH_ID = /^br_[0-9a-f]{24}$/;

/**
 * The feature of a key-value request: `branches` on a branch, so that a
 * server known to lack branches is never sent it, and its 404 for the
 * route is told from a missing key.
 */
function branchFeature(branch: string | undefined): {
  feature?: ServerFeature;
} {
  return branch === undefined ? {} : { feature: "branches" };
}

/**
 * A key-value path, through a branch when one is named: under
 * /branches/<id>/, which a server without branches answers 404 to,
 * never as a write of the live keys.
 * @throws TypeError for an id `branches.create` cannot have answered.
 */
function branchPath(branch: string | undefined, path: string): string {
  return branch === undefined
    ? path
    : `/branches/${segment(branchId(branch), "id")}${path}`;
}

/**
 * The If-Match of a write: a base version `"<n>"`; on a branch, the
 * branch's own version `"b<n>"`, or with `ifBaseVersion` the live one.
 */
function ifMatchOf(options: {
  readonly ifVersion?: number;
  readonly ifBaseVersion?: number;
  readonly branch?: string;
}): string | undefined {
  if (options.ifBaseVersion !== undefined) {
    if (options.branch === undefined) {
      throw new TypeError("ifBaseVersion is for a write on a branch");
    }
    if (options.ifVersion !== undefined) {
      throw new TypeError("pass ifVersion or ifBaseVersion, not both");
    }
    return `"${options.ifBaseVersion}"`;
  }
  if (options.ifVersion === undefined) {
    return undefined;
  }
  return options.branch === undefined
    ? `"${options.ifVersion}"`
    : `"b${options.ifVersion}"`;
}

function branchId(id: string): string {
  if (typeof id !== "string" || !BRANCH_ID.test(id)) {
    throw new TypeError("branch must be an id from branches.create");
  }
  return id;
}

/** Longest transfer id the server accepts. */
const MAX_TRANSFER_ID_LENGTH = 128;

/**
 * `<from>.<uuid>`, with `from` cut short when that would be too long: a
 * token with account prefixes needs the id to start with one, so the id
 * keeps as much of the debited account's id as fits (a UUID is 36
 * characters, so 91 of it). Account ids are ASCII.
 */
function defaultTransferId(request: TransferRequest): string {
  const uuid = crypto.randomUUID();
  const room = MAX_TRANSFER_ID_LENGTH - uuid.length - 1;
  return `${request.from.slice(0, room)}.${uuid}`;
}

/**
 * The slot of a key: the server's `slotOf` (src/slots/partition.ts), which never
 * changes. FNV-1a over the UTF-8 bytes of the key's hash tag (the text
 * between its first "{" and the next "}", when not empty) or of the key.
 */
function slotOf(key: string): number {
  const open = key.indexOf("{");
  const close = open === -1 ? -1 : key.indexOf("}", open + 1);
  const routing = close > open + 1 ? key.slice(open + 1, close) : key;
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(routing)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return ((hash ^ (hash >>> 16)) >>> 0) % 256;
}

/** Bytes the keys of one batch body may take: `{"keys":[...]}` around them. */
const BATCH_KEYS_BYTES = LIMITS.batchBodyBytes - '{"keys":[]}'.length;

/** Bytes a key takes in a batch body: its JSON and a comma. */
function batchBytes(key: string): number {
  return new TextEncoder().encode(JSON.stringify(key)).byteLength + 1;
}

interface BatchChunk {
  readonly keys: string[];
  bytes: number;
}

/**
 * Splits keys into batch requests of at most LIMITS.batchKeys keys and
 * LIMITS.batchBodyBytes of body, keeping each slot's keys in one request
 * (first fit, in the order slots first appear). Only a slot with more
 * keys than one request takes is split.
 */
function batchChunks(keys: readonly string[]): string[][] {
  const bySlot = new Map<number, string[]>();
  for (const key of new Set(keys)) {
    wellFormed(key, "key");
    const slot = slotOf(key);
    const group = bySlot.get(slot);
    if (group === undefined) {
      bySlot.set(slot, [key]);
    } else {
      group.push(key);
    }
  }
  const chunks: BatchChunk[] = [];
  for (const group of bySlot.values()) {
    // The slot's keys in pieces that each fit one request: all but the
    // last are full and go alone.
    let piece: BatchChunk = { keys: [], bytes: 0 };
    for (const key of group) {
      const bytes = batchBytes(key);
      if (bytes > BATCH_KEYS_BYTES) {
        // No request could carry it (the server would refuse the key in
        // any case): say so here rather than send one it answers 413.
        throw new StrataError(
          0,
          "invalid_request",
          `stratadb: a key of ${bytes - 1} bytes as JSON does not fit a batch request`,
          null,
          null,
        );
      }
      if (
        piece.keys.length === LIMITS.batchKeys ||
        piece.bytes + bytes > BATCH_KEYS_BYTES
      ) {
        chunks.push(piece);
        piece = { keys: [], bytes: 0 };
      }
      piece.keys.push(key);
      piece.bytes += bytes;
    }
    const room = chunks.find(
      (chunk) =>
        chunk.keys.length + piece.keys.length <= LIMITS.batchKeys &&
        chunk.bytes + piece.bytes <= BATCH_KEYS_BYTES,
    );
    if (room === undefined) {
      chunks.push(piece);
    } else {
      room.keys.push(...piece.keys);
      room.bytes += piece.bytes;
    }
  }
  return chunks.map((chunk) => chunk.keys);
}

function keyPath(key: string, branch?: string): string {
  // Every character encoded, slashes too: an unencoded "/" would let URL
  // normalization fold "." and ".." segments into another key's path.
  return branchPath(branch, `/kv/${segment(key, "key")}`);
}

/**
 * One path segment. encodeURIComponent leaves "." as it is, and URL
 * parsing folds a whole "." or ".." segment (even as %2e) into another
 * route, so `kv.get("..")` would read `/`. The server refuses both as keys
 * and ids; refuse them here before they change the route.
 */
function segment(value: string, label: string): string {
  if (value === "." || value === "..") {
    throw new TypeError(`${label} must not be "." or ".."`);
  }
  wellFormed(value, label);
  return encodeURIComponent(value);
}

/**
 * A lone UTF-16 surrogate: with the `u` flag a well-formed pair is one
 * code point, which is not in the category, so only a half of one matches.
 */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * Refuses a string with a lone surrogate (half of a pair), which has no
 * UTF-8: encodeURIComponent would throw a URIError for it, a body or a
 * query string would carry U+FFFD in its place, and the server refuses
 * such a key, prefix or value.
 * @throws StrataError `invalid_request` (status 0, nothing sent).
 */
function wellFormed(value: string, label: string): void {
  if (LONE_SURROGATE.test(value)) {
    throw new StrataError(
      0,
      "invalid_request",
      `stratadb: ${label} must be well-formed Unicode (no lone surrogate)`,
      null,
      null,
    );
  }
}

function readMeta(response: Answer): Omit<KvValue, "value"> {
  const expiresAt = response.headers.get("x-stratadb-expires-at");
  const branched = response.headers.get("x-stratadb-branched");
  return {
    // A branch's own version reads "b<n>".
    version: Number(
      (response.headers.get("etag") ?? "")
        .replaceAll('"', "")
        .replace(/^b/, ""),
    ),
    snapshot: Number(response.headers.get("x-stratadb-snapshot")),
    expiresAt: expiresAt === null ? null : Number(expiresAt),
    cache: response.headers.get("x-stratadb-cache"),
    ...(branched === null ? {} : { branched: branched === "true" }),
  };
}

function errorOf(response: Answer): StrataError {
  const retryAfter = response.headers.get("retry-after");
  let code = "http_error";
  let reason = response.statusText;
  let requestId = response.headers.get("x-request-id");
  let retryable: boolean | null = null;
  let hint: string | null = null;
  let details: Record<string, unknown> = {};
  try {
    const parsed: unknown = json<unknown>(response);
    // Only an object is the server's: a proxy's JSON (a string, a list)
    // has no fields to take, and none to spread into `details`.
    const body: {
      error?: unknown;
      reason?: unknown;
      requestId?: unknown;
      retryable?: unknown;
      hint?: unknown;
    } =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? parsed
        : {};
    const {
      error: _error,
      reason: _reason,
      requestId: _requestId,
      retryable: _retryable,
      hint: _hint,
      ...rest
    } = body;
    details = rest;
    // Each taken only when it is text: another service's error body
    // (`{"error": {"code": 1102}}`) must not become a code that is no
    // string, which no comparison would match.
    code = typeof body.error === "string" ? body.error : code;
    reason = typeof body.reason === "string" ? body.reason : reason;
    requestId = typeof body.requestId === "string" ? body.requestId : requestId;
    // Taken only when well formed: an older server sends neither.
    retryable = typeof body.retryable === "boolean" ? body.retryable : null;
    hint = typeof body.hint === "string" ? body.hint : null;
  } catch {
    // Not JSON (a proxy's error page, say): keep the status text.
  }
  return new StrataError(
    response.status,
    code,
    reason,
    requestId,
    retryAfter === null || Number.isNaN(Number(retryAfter))
      ? null
      : Number(retryAfter),
    false,
    retryable,
    hint,
    details,
  );
}

/** How long a failed probe of the server is remembered, in ms. */
const PROBE_FAILURE_MS = 60_000;

/** A server release as `whoami` names it (Semantic Versioning). */
const SERVER_VERSION_PATTERN =
  /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

/** A feature name as `whoami` lists it: short, lower case. */
const FEATURE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/** What a `whoami` answer says of the server; anything malformed dropped. */
function serverInfoOf(answer: Whoami): ServerInfo {
  const reported = Array.isArray(answer.features);
  return {
    version:
      typeof answer.serverVersion === "string" &&
      SERVER_VERSION_PATTERN.test(answer.serverVersion)
        ? answer.serverVersion
        : null,
    features: reported
      ? (answer.features ?? []).filter(
          (feature): feature is string =>
            typeof feature === "string" && FEATURE_PATTERN.test(feature),
        )
      : BASELINE_FEATURES,
    reported,
  };
}

/** `promise`, or `signal`'s reason as soon as it aborts. */
function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const cleanup = () => signal.removeEventListener("abort", onAbort);
  // The caller sees the promise's own rejection through the race.
  promise.finally(cleanup).catch(() => {});
  return Promise.race([promise, aborted]);
}

/** The "unsupported" error of a call of a feature `server` lacks. */
function unsupportedError(
  feature: ServerFeature,
  server: ServerInfo,
): StrataError {
  return new StrataError(
    0,
    "unsupported",
    `the server (${server.version ?? "before 0.2.0"}) does not serve the feature "${feature}"`,
    null,
    null,
    false,
    false,
    "Nothing was sent: the server lacks this feature; upgrade it, or do without (server() lists what it serves).",
  );
}

/** `error`, marked as following an attempt whose outcome is unknown. */
function afterUnknown(error: StrataError): StrataError {
  if (error.earlierOutcomeUnknown) {
    return error;
  }
  return new StrataError(
    error.status,
    error.code,
    error.reason,
    error.requestId,
    error.retryAfter,
    true,
    error.retryable,
    error.hint,
    error.details,
  );
}

/**
 * A success's JSON body.
 * @throws StrataError `bad_response` (outcome unknown) when it is not JSON:
 *   something in front of stratadb answered, and a write may or may not
 *   have reached it.
 */
function json<T>(response: Answer): T {
  try {
    return JSON.parse(decode(response.body)) as T;
  } catch {
    throw new StrataError(
      response.status,
      "bad_response",
      `the answer is not JSON (${response.headers.get("content-type") ?? "no content type"})`,
      response.headers.get("x-request-id"),
      null,
    );
  }
}

/**
 * A request that got no answer, or only part of one (its status, with the
 * body broken off), as a StrataError the caller can test: "network" or
 * "timeout", whose outcome is unknown.
 */
function transportError(error: unknown): StrataError {
  const status = error instanceof BodyFailure ? error.status : 0;
  const cause = error instanceof BodyFailure ? error.cause : error;
  const timedOut =
    cause instanceof DOMException && cause.name === "TimeoutError";
  // Not the cause's message: Deno's quotes the URL (a key), and a
  // caller's own fetch can say anything. Its name, and fixed text.
  return new StrataError(
    status,
    timedOut ? "timeout" : "network",
    timedOut
      ? "stratadb: the request timed out"
      : transient(cause)
        ? `stratadb: the request failed (${errorName(cause)})`
        : "stratadb: the Worker has made too many subrequests",
    null,
    null,
  );
}

/** An error's name (`TypeError`), or what a thrown non-error is. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Reads a response's body to its end, or until `signal` aborts (which
 * cancels it even when the response does not follow the signal itself).
 * The one place the client reads a body from the network.
 * @throws BodyFailure when the body breaks off or `signal` aborts.
 */
async function readBody(
  response: Response,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const stream = response.body;
  if (stream === null) {
    return new Uint8Array(0);
  }
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_RESPONSE_BYTES) {
    void stream.cancel().catch(() => {});
    throw tooLarge(response);
  }
  const reader = stream.getReader();
  // A cancel resolves a pending read as done; the check after it throws.
  const onAbort = () => void reader.cancel(signal.reason).catch(() => {});
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      signal.throwIfAborted();
      // semguard: -typescript/no-await-in-loop -- streams one body chunk at a time, counting the size as it goes
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        throw tooLarge(response);
      }
      chunks.push(value);
    }
    signal.throwIfAborted();
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
    return bytes;
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    if (error instanceof StrataError) {
      throw error;
    }
    throw new BodyFailure(response.status, error);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** An answer larger than {@link MAX_RESPONSE_BYTES}: not read. */
function tooLarge(response: Response): StrataError {
  return new StrataError(
    response.status,
    "bad_response",
    `stratadb: the answer is larger than ${MAX_RESPONSE_BYTES} bytes, which the client does not read`,
    response.headers.get("x-request-id"),
    null,
  );
}

/** How every request treats a redirect: handed back, never followed. */
const REDIRECT = "manual";

/** A token: printable ASCII, no spaces (it follows "Bearer "). */
const TOKEN = /^[\x21-\x7e]+$/;

/** What a header value may hold: Latin-1 without control characters. */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/** A W3C `traceparent` stratadb takes: version 00, lower-case hex. */
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** An `x-request-id` stratadb logs (the server's own pattern). */
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A `traceparent` as stratadb reads it: neither id all zeros. */
function isTraceparent(value: string): boolean {
  const match = TRACEPARENT.exec(value);
  return (
    match !== null &&
    !/^0+$/.test(match[1] ?? "0") &&
    !/^0+$/.test(match[2] ?? "0")
  );
}

/** Hosts a plain-http URL may name: this machine only. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Checks the deployment's URL without quoting it (it may carry a
 * password): an http(s) URL with no user name or password, and https
 * unless it names this machine (or a binding carries the requests).
 * @throws TypeError when it is not.
 */
function checkUrl(url: string, overNetwork: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError("stratadb: the url is not a valid URL");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new TypeError(
      "stratadb: the url must not carry a user name or password",
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new TypeError("stratadb: the url must be https");
  }
  if (
    overNetwork &&
    parsed.protocol === "http:" &&
    !LOCAL_HOSTS.has(parsed.hostname)
  ) {
    throw new TypeError(
      "stratadb: the url must be https (http only for localhost, 127.0.0.1 or [::1]): the token would cross the network in the clear",
    );
  }
}

/**
 * Refuses a redirect (requests are sent with `redirect: "manual"`): a
 * 3xx other than 304, or the opaque answer a browser gives for one.
 * @throws StrataError `bad_response` (outcome unknown): something in front
 *   of stratadb answered, and a write may or may not have reached it.
 */
function refuseRedirect(response: Response): void {
  if (
    String(response.type) === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400 && response.status !== 304)
  ) {
    void response.body?.cancel().catch(() => {});
    throw new StrataError(
      response.status,
      "bad_response",
      "stratadb: the answer is a redirect, which the client does not follow",
      response.headers.get("x-request-id"),
      null,
    );
  }
}

/** UTF-8 text, as Response.text() decodes it. */
function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/**
 * Whether a thrown fetch may succeed when sent again. A Worker out of
 * subrequests fails the same way every time; anything else (a dropped
 * connection, a timed-out attempt) may not.
 */
function transient(error: unknown): boolean {
  // semguard: -client-errors-quote-no-input -- tested against a fixed pattern, never quoted
  const message = error instanceof Error ? error.message : String(error);
  return !/too many subrequests/i.test(message);
}

/** Waits, or rejects with the signal's reason as soon as it aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
