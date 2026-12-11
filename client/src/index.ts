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
   * Default 10,000; 0 for no limit.
   */
  readonly timeoutMs?: number;
  /**
   * The longest `Retry-After` waited for, in milliseconds. A longer one
   * (an operator's read-only window, say) is not waited out: the error is
   * thrown at once, for the caller to pass on. Default 30,000.
   */
  readonly maxRetryAfterMs?: number;
}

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
  /** Items in one listing page. */
  listItems: 1_000,
  /** Keys a transaction may read, and write. */
  transactionReads: 64,
  transactionWrites: 16,
} as const;

/**
 * Error codes stratadb answers with, plus the client's own two for a
 * request that got no answer: "network" and "timeout".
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
  | "keys_not_colocated"
  | "snapshot_expired"
  | "transfer_in_progress"
  | "rate_limited"
  | "read_only"
  | "overloaded"
  | "unavailable"
  | "internal"
  | "network"
  | "timeout"
  // Any other code a newer server may send.
  | (string & {});

/** Codes after which a write may or may not have been applied. */
const OUTCOME_UNKNOWN = new Set(["unavailable", "network", "timeout"]);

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
  ) {
    super(`${status} ${code}: ${reason}`);
  }

  /**
   * True when a write's outcome is unknown: no answer came, or stratadb
   * answered "unavailable". It may or may not have been applied: send it
   * again with the same idempotency key to find out. Other refusals (a
   * 503 "read_only", say) were not applied.
   */
  get outcomeUnknown(): boolean {
    return (
      OUTCOME_UNKNOWN.has(this.code) ||
      (this.status === 503 && this.code === "http_error")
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

export interface GetOptions extends CallOptions {
  /** Read as of this slot snapshot (kept for five minutes). */
  readonly snapshot?: number;
  /** Accept an answer from the edge cache up to this many seconds old. */
  readonly maxStaleSeconds?: number;
  /** With `maxStaleSeconds`: the answer must include this snapshot. */
  readonly minSnapshot?: number;
}

export interface PutOptions extends CallOptions {
  /** Write only if the key is still at this version (else 412). */
  readonly ifVersion?: number;
  /** Create only: fail with 412 if the key exists. */
  readonly ifAbsent?: boolean;
  /** Expire the key after this many seconds (1 to 10 years). */
  readonly ttlSeconds?: number;
  /** Defaults to a fresh UUID per call, reused by this call's retries. */
  readonly idempotencyKey?: string;
}

export interface PutResult {
  readonly key: string;
  readonly version: number;
  /** True when the key did not exist before. */
  readonly created: boolean;
  /** True when this was a replay of an earlier write with the same key. */
  readonly replayed: boolean;
}

export interface DeleteOptions extends CallOptions {
  readonly ifVersion?: number;
  readonly idempotencyKey?: string;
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
}

export interface ListOptions extends CallOptions {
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
  /** Pass as `after` for the next page; null on the last page. */
  readonly next: string | null;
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
  readonly replayed: boolean;
}

export type AccountKind = "user" | "system";

export interface Account {
  readonly accountId: string;
  readonly kind: AccountKind;
  /** In minor units, such as cents. */
  readonly balance: number;
  readonly version: number;
}

export interface Entry {
  readonly version: number;
  readonly transferId: string;
  readonly counterparty: string;
  /** Negative for a debit. */
  readonly amount: number;
  readonly balanceAfter: number;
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
   * The transfer id. Defaults to a fresh UUID; pass your own (an order id,
   * say) so that a retry from a later process cannot move money twice.
   */
  readonly id?: string;
}

export interface Transfer {
  readonly transferId: string;
  readonly fromAccount: string;
  readonly toAccount: string;
  readonly amount: number;
  readonly replayed: boolean;
}

const DEFAULT_ORIGIN = "https://stratadb.internal";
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
}

/** The stratadb client. */
export class Strata {
  readonly kv: KvApi;
  readonly transactions: TransactionsApi;
  readonly ledger: LedgerApi;
  readonly #options: StrataOptions;
  readonly #origin: string;

  constructor(options: StrataOptions) {
    if (options.url === undefined && options.binding === undefined) {
      throw new TypeError("stratadb: pass a url or a binding");
    }
    this.#options = options;
    this.#origin = (options.url ?? DEFAULT_ORIGIN).replace(/\/+$/, "");
    this.kv = new KvApi(this);
    this.transactions = new TransactionsApi(this);
    this.ledger = new LedgerApi(this);
  }

  /** Whether stratadb answers its health check. Never throws. */
  async health(): Promise<boolean> {
    try {
      const response = await this.#fetch(
        this.#build(
          { method: "GET", path: "/health" },
          AbortSignal.timeout(this.#options.timeoutMs ?? 10_000),
        ),
      );
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }

  /** @internal Sends one request, retrying what is safe to retry. */
  async send(request: Send): Promise<Response> {
    const retries = this.#options.retries ?? 3;
    for (let attempt = 0; ; attempt++) {
      request.signal?.throwIfAborted();
      let response: Response;
      try {
        response = await this.#attempt(request);
      } catch (error) {
        if (request.signal?.aborted) {
          throw request.signal.reason;
        }
        if (attempt >= retries || !transient(error)) {
          throw transportError(error);
        }
        await sleep(this.#backoff(attempt, null));
        continue;
      }
      if (response.ok || request.accept?.includes(response.status)) {
        return response;
      }
      const failure = await errorOf(response);
      if (
        !RETRYABLE.has(response.status) ||
        attempt >= retries ||
        (failure.retryAfter ?? 0) * 1_000 >
          (this.#options.maxRetryAfterMs ?? 30_000)
      ) {
        throw failure;
      }
      await sleep(this.#backoff(attempt, failure.retryAfter));
    }
  }

  /**
   * One attempt. The time limit runs until the response's headers arrive,
   * not through its body, so a large value is not cut off mid-transfer;
   * the caller's signal still cancels the body.
   */
  async #attempt(request: Send): Promise<Response> {
    const controller = new AbortController();
    const timeoutMs = this.#options.timeoutMs ?? 10_000;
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
    const caller = request.signal;
    if (caller !== undefined) {
      if (caller.aborted) {
        controller.abort(caller.reason);
      } else {
        caller.addEventListener(
          "abort",
          () => controller.abort(caller.reason),
          {
            once: true,
          },
        );
      }
    }
    try {
      return await this.#fetch(this.#build(request, controller.signal));
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  #build(request: Send, signal: AbortSignal): Request {
    const url = new URL(`${this.#origin}${request.path}`);
    for (const [name, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(name, String(value));
      }
    }
    const headers = new Headers({
      authorization: `Bearer ${this.#options.token}`,
    });
    if (this.#options.caller !== undefined) {
      headers.set("x-stratadb-caller", this.#options.caller);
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
    return new Request(url, { method: request.method, headers, body, signal });
  }

  #fetch(request: Request): Promise<Response> {
    if (this.#options.fetch !== undefined) {
      return this.#options.fetch(request);
    }
    if (this.#options.binding !== undefined) {
      return this.#options.binding.fetch(request);
    }
    return fetch(request);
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
    return { ...readMeta(response), value: await response.text() };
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
      value: new Uint8Array(await response.arrayBuffer()),
    };
  }

  /** Reads a key holding JSON. Null when it does not exist. */
  async getJson<T = unknown>(
    key: string,
    options: GetOptions = {},
  ): Promise<(Omit<KvValue, "value"> & { value: T }) | null> {
    const read = await this.get(key, options);
    return read === null ? null : { ...read, value: JSON.parse(read.value) };
  }

  /** Writes a key (text or bytes, up to 25 MiB). */
  async put(
    key: string,
    value: string | Uint8Array | ArrayBuffer,
    options: PutOptions = {},
  ): Promise<PutResult> {
    const response = await this.client.send({
      method: "PUT",
      path: keyPath(key),
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
        "if-match":
          options.ifVersion === undefined
            ? undefined
            : `"${options.ifVersion}"`,
        "if-none-match": options.ifAbsent === true ? "*" : undefined,
        "x-stratadb-ttl":
          options.ttlSeconds === undefined
            ? undefined
            : String(options.ttlSeconds),
      },
      // A Uint8Array is a valid body; recent DOM typings narrow it to
      // ArrayBuffer-backed arrays, which this API need not demand.
      body: value as BodyInit,
      signal: options.signal,
    });
    const body = await json<{
      key: string;
      outcome: string;
      version: number;
    }>(response);
    return {
      key: body.key,
      version: body.version,
      created: body.outcome === "created",
      replayed: response.headers.get("idempotent-replayed") === "true",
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

  /** Deletes a key. Succeeds whether or not it existed. */
  async delete(key: string, options: DeleteOptions = {}): Promise<void> {
    const response = await this.client.send({
      method: "DELETE",
      path: keyPath(key),
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
        "if-match":
          options.ifVersion === undefined
            ? undefined
            : `"${options.ifVersion}"`,
      },
      signal: options.signal,
    });
    await response.body?.cancel();
  }

  /**
   * Lists one page of the keys starting with `prefix`, which must contain
   * a whole hash tag ("{user:42}:", not "user:").
   */
  async list(prefix: string, options: ListOptions = {}): Promise<ListPage> {
    const response = await this.client.send({
      method: "GET",
      path: "/kv",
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

  /** Every key starting with `prefix`, page by page, all at one snapshot. */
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
      page = await this.list(prefix, {
        ...options,
        after: page.next,
        snapshot: page.snapshot,
      });
    }
  }

  /** Reads up to 100 keys, from any slots, in one request. */
  /**
   * Reads many keys, from any slots, one snapshot per slot. More than
   * LIMITS.batchKeys keys are split into several requests, sent together.
   */
  async getMany(
    keys: readonly string[],
    options: CallOptions = {},
  ): Promise<BatchResult> {
    const chunks: (readonly string[])[] = [];
    for (let start = 0; start < keys.length; start += LIMITS.batchKeys) {
      chunks.push(keys.slice(start, start + LIMITS.batchKeys));
    }
    const results = await Promise.all(
      chunks.map(async (chunk) =>
        json<BatchResult>(
          await this.client.send({
            method: "POST",
            path: "/batch/get",
            json: { keys: chunk },
            signal: options.signal,
          }),
        ),
      ),
    );
    return {
      items: results.flatMap((result) => result.items),
      snapshots: Object.assign({}, ...results.map((r) => r.snapshots)),
    };
  }

  async #read(key: string, options: GetOptions): Promise<Response | null> {
    const response = await this.client.send({
      method: "GET",
      path: keyPath(key),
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
      await response.body?.cancel();
      return null;
    }
    return response;
  }
}

/** Transactions over several keys. */
export class TransactionsApi {
  constructor(private readonly client: Strata) {}

  /** Reads keys of one slot (one hash tag) at one consistent snapshot. */
  async read(
    keys: readonly string[],
    options: { snapshot?: number } = {},
  ): Promise<TxnReadResult> {
    const response = await this.client.send({
      method: "POST",
      path: "/transactions/read",
      json:
        options.snapshot === undefined
          ? { keys }
          : { keys, snapshot: options.snapshot },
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
    options: { readonly idempotencyKey?: string } & CallOptions = {},
  ): Promise<CommitResult> {
    const response = await this.client.send({
      method: "POST",
      path: "/transactions/commit",
      headers: {
        "idempotency-key": options.idempotencyKey ?? crypto.randomUUID(),
      },
      json: { reads: commit.reads ?? [], writes: commit.writes },
      signal: options.signal,
    });
    const body = await json<{
      snapshot?: number;
      snapshots?: Record<string, number>;
      versions?: Record<string, number>;
    }>(response);
    return {
      snapshot: body.snapshot ?? null,
      snapshots: body.snapshots ?? {},
      versions: body.versions ?? {},
      replayed: response.headers.get("idempotent-replayed") === "true",
    };
  }

  /**
   * Read, compute, commit; again from the read on a conflict. `run` gets
   * the keys' current items and returns the writes. Keys must share a slot.
   */
  async update(
    keys: readonly string[],
    run: (
      items: ReadonlyMap<string, KvItem>,
    ) => readonly TxnWrite[] | Promise<readonly TxnWrite[]>,
    options: { attempts?: number } = {},
  ): Promise<CommitResult> {
    const attempts = options.attempts ?? 5;
    for (let attempt = 1; ; attempt++) {
      const view = await this.read(keys);
      const items = new Map(view.items.map((item) => [item.key, item]));
      const writes = await run(items);
      try {
        return await this.commit({
          reads: view.items.map((item) => ({
            key: item.key,
            version: item.version,
          })),
          writes,
        });
      } catch (error) {
        if (
          error instanceof StrataError &&
          error.code === "transaction_conflict" &&
          attempt < attempts
        ) {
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

  /** Opens an account, or returns it if it exists. */
  async openAccount(
    accountId: string,
    kind: AccountKind = "user",
  ): Promise<Account> {
    const response = await this.client.send({
      method: "PUT",
      path: `/ledger/accounts/${segment(accountId, "accountId")}`,
      json: { kind },
    });
    return json<Account>(response);
  }

  /** An account and its balance. Null when it does not exist. */
  async account(accountId: string): Promise<Account | null> {
    const response = await this.client.send({
      method: "GET",
      path: `/ledger/accounts/${segment(accountId, "accountId")}`,
      accept: [404],
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    return json<Account>(response);
  }

  /** One page of an account's history, oldest first. */
  async entries(
    accountId: string,
    options: { after?: number; limit?: number } = {},
  ): Promise<EntryPage> {
    const response = await this.client.send({
      method: "GET",
      path: `/ledger/accounts/${segment(accountId, "accountId")}/entries`,
      query: { after: options.after, limit: options.limit },
    });
    return json<EntryPage>(response);
  }

  /** Moves money, exactly once per transfer id. */
  async transfer(request: TransferRequest): Promise<Transfer> {
    const response = await this.client.send({
      method: "POST",
      path: "/ledger/transfers",
      headers: { "idempotency-key": request.id ?? crypto.randomUUID() },
      json: {
        fromAccount: request.from,
        toAccount: request.to,
        amount: request.amount,
      },
    });
    const body = await json<Omit<Transfer, "replayed">>(response);
    return {
      ...body,
      replayed: response.headers.get("idempotent-replayed") === "true",
    };
  }
}

function keyPath(key: string): string {
  // Every character encoded, slashes too: an unencoded "/" would let URL
  // normalization fold "." and ".." segments into another key's path.
  return `/kv/${segment(key, "key")}`;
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
  return encodeURIComponent(value);
}

function readMeta(response: Response): Omit<KvValue, "value"> {
  const expiresAt = response.headers.get("x-stratadb-expires-at");
  return {
    version: Number((response.headers.get("etag") ?? "").replaceAll('"', "")),
    snapshot: Number(response.headers.get("x-stratadb-snapshot")),
    expiresAt: expiresAt === null ? null : Number(expiresAt),
    cache: response.headers.get("x-stratadb-cache"),
  };
}

async function errorOf(response: Response): Promise<StrataError> {
  const retryAfter = response.headers.get("retry-after");
  let code = "http_error";
  let reason = response.statusText;
  let requestId = response.headers.get("x-request-id");
  try {
    const body = await json<{
      error?: string;
      reason?: string;
      requestId?: string;
    }>(response);
    code = body.error ?? code;
    reason = body.reason ?? reason;
    requestId = body.requestId ?? requestId;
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
  );
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/** A request that got no answer, as a StrataError the caller can test. */
function transportError(error: unknown): StrataError {
  const timedOut =
    error instanceof DOMException && error.name === "TimeoutError";
  return new StrataError(
    0,
    timedOut ? "timeout" : "network",
    error instanceof Error ? error.message : String(error),
    null,
    null,
  );
}

/**
 * Whether a thrown fetch may succeed when sent again. A Worker out of
 * subrequests fails the same way every time; anything else (a dropped
 * connection, a timed-out attempt) may not.
 */
function transient(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return !/too many subrequests/i.test(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
