/**
 * The MCP endpoint's tools (src/routes/mcp.ts serves them): each tool's
 * name, description, argument and result schemas, how a call of it
 * becomes a request for an existing data route (`build`), and how that
 * route's answer is read back (`read`). What a tool is, and the pieces
 * they share, are in src/routes/mcp-tool-kit.ts.
 *
 * Nothing here sends a request: a tool only describes one, and
 * src/routes/mcp.ts answers it through `handleData`, in-process, with the
 * caller's client and scope (semguard `mcp-reaches-data-routes-only`
 * covers this file too). Tool arguments are never logged (G1).
 */

import {
  DEFAULT_CHANGESET_TTL_SECONDS,
  DEFAULT_SAGA_TTL_SECONDS,
  MAX_CHANGESET_TTL_SECONDS,
  MAX_SAGA_STEPS,
  MAX_SAGA_TTL_SECONDS,
  MIN_CHANGESET_TTL_SECONDS,
  MIN_SAGA_TTL_SECONDS,
} from "../core/limits";
import {
  DEFAULT_BRANCH_TTL_SECONDS,
  MAX_BRANCH_KEYS,
  MAX_BRANCH_TTL_SECONDS,
  MIN_BRANCH_TTL_SECONDS,
} from "../kv/branches";
import {
  DEFAULT_CHILD_TTL_SECONDS,
  MAX_CHILD_TTL_SECONDS,
  MIN_CHILD_TTL_SECONDS,
} from "../worker/delegation";
import { MAX_QUERY_CHARS, MAX_SEARCH_LIMIT, SEARCH_PATH } from "./search";
import { MAX_BATCH_KEYS, MAX_TRANSFER_MINOR } from "../core/validation";
import { MAX_CLIENT_NAME_LENGTH } from "../worker/clients";
import {
  MAX_CHANGES_LIMIT,
  MAX_READ_KEYS,
  MAX_SCAN_LIMIT,
  MAX_TXN_READS,
  MAX_TXN_WRITES,
} from "../kv/kv";
import { MAX_ENTRY_PAGE_SIZE } from "../ledger/ledger";
import { MAX_TTL_SECONDS, SNAPSHOT_HEADER, TTL_HEADER } from "./kv";
import { IDEMPOTENCY_KEY_HEADER } from "../worker/scope";
import {
  MAX_ATTEMPTS_LIMIT,
  MAX_CLAIM_ITEMS,
  MAX_DEAD_PAGE,
} from "../kv/queues";

import {
  MAX_CHANGES_WAIT_SECONDS,
  type Tool,
  READ,
  write,
  KEY,
  PREFIX,
  ID,
  SNAPSHOT,
  IDEMPOTENCY_KEY,
  DRY_RUN,
  VERSION,
  BASE_VERSION,
  object,
  output,
  str,
  opt,
  encode,
  idempotencyKeyOf,
  FENCE,
  LEASE_NAME,
  QUEUE_NAME,
  LEASE_TOKEN,
  LEASE_TTL,
  ITEM_ID,
  CLAIM_TOKEN,
  VISIBILITY,
  DELAY,
  fenceHeaders,
  leasePath,
  queuePath,
  keyedCall,
  BRANCH,
  BRANCH_ID,
  BRANCH_PREFIX,
  onBranch,
  dryRunHeaders,
  conditionHeaders,
  wholeNumber,
  replayed,
  jsonBody,
  readValue,
} from "./mcp-tool-kit";

const TOOLS: readonly Tool[] = [
  {
    name: "kv_get",
    title: "Read a key",
    description:
      "Reads one key's latest value (or its value at `snapshot`). Answers `found: false` when the key does not exist. Returns the `version` to pass as `if_version` to kv_put or kv_delete, and the slot `snapshot` it was read at. Values over 1 MiB are described, not returned; binary values come base64-encoded.",
    inputSchema: object({ key: KEY, snapshot: SNAPSHOT, branch: BRANCH }, [
      "key",
    ]),
    outputSchema: output({
      key: { type: "string" },
      found: { type: "boolean" },
      value: { type: ["string", "null"] },
      version: { type: ["integer", "null"] },
      snapshot: { type: ["integer", "null"] },
      expiresAt: { type: ["integer", "null"] },
      branched: { type: "boolean" },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: onBranch(args, `/kv/${encode(str(args, "key"))}`),
      query: { snapshot: opt(args, "snapshot") },
    }),
    read: readValue,
  },
  {
    name: "kv_put",
    title: "Write a key",
    description:
      "Writes a text value to a key, replacing what is there. `if_version` writes only if the key is still at that version, `if_absent` only if it does not exist (else `precondition_failed`, nothing written); `ttl` makes it expire after that many seconds. Returns `outcome` (created or updated), the new `version`, and the `idempotencyKey` used: retry an unknown outcome with it.",
    inputSchema: object(
      {
        key: KEY,
        value: {
          type: "string",
          description: "The value, stored byte for byte as UTF-8 text.",
        },
        ttl: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TTL_SECONDS,
          description: "Seconds until the key expires; leave out to keep it.",
        },
        if_version: VERSION,
        if_base_version: BASE_VERSION,
        if_absent: {
          type: "boolean",
          description: "Create the key only if it does not exist.",
        },
        fence: FENCE,
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
        branch: BRANCH,
      },
      ["key", "value"],
    ),
    outputSchema: output({
      key: { type: "string" },
      outcome: {
        type: "string",
        enum: ["created", "updated", "would_replay"],
      },
      dryRun: { type: "boolean" },
      version: { type: "integer" },
      replayed: { type: "boolean" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(true, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "PUT",
        path: onBranch(args, `/kv/${encode(str(args, "key"))}`),
        text: str(args, "value"),
        headers: {
          ...conditionHeaders(args),
          ...fenceHeaders(args),
          ...(args["ttl"] === undefined
            ? {}
            : { [TTL_HEADER]: String(args["ttl"]) }),
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "kv_delete",
    title: "Delete a key",
    description:
      "Deletes a key. Succeeds whether or not it existed. `if_version` deletes only if the key is still at that version. Returns the `idempotencyKey` used: retry an unknown outcome with it. With `dry_run`, answers `outcome` (deleted, absent or would_replay) and deletes nothing.",
    inputSchema: object(
      {
        key: KEY,
        if_version: VERSION,
        if_base_version: BASE_VERSION,
        fence: FENCE,
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
        branch: BRANCH,
      },
      ["key"],
    ),
    outputSchema: output({
      key: { type: "string" },
      deleted: { type: "boolean" },
      dryRun: { type: "boolean" },
      outcome: { type: "string", enum: ["deleted", "absent", "would_replay"] },
      snapshot: { type: ["integer", "null"] },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(true, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "DELETE",
        path: onBranch(args, `/kv/${encode(str(args, "key"))}`),
        headers: {
          ...conditionHeaders(args),
          ...fenceHeaders(args),
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response, args) => {
      if (args["dry_run"] === true || args["branch"] !== undefined) {
        return { ok: true, value: await jsonBody(response) };
      }
      await response.body?.cancel();
      return {
        ok: true,
        value: {
          key: str(args, "key"),
          deleted: true,
          snapshot: wholeNumber(response.headers.get(SNAPSHOT_HEADER)),
        },
      };
    },
  },
  {
    name: "kv_list",
    title: "List keys under a prefix",
    description:
      "Lists the live keys that start with `prefix` (which must contain a whole {hash tag}), in key order, with values unless `values` is false. A page holds at most `limit` items; while `next` is not null, call again with `after: next` and the same `snapshot` to get the following page (a page may be empty and still have a next).",
    inputSchema: object(
      {
        prefix: PREFIX,
        after: {
          type: "string",
          description: "The `next` of the previous page.",
        },
        limit: { type: "integer", minimum: 1, maximum: MAX_SCAN_LIMIT },
        snapshot: SNAPSHOT,
        values: {
          type: "boolean",
          description: "false lists keys and versions only.",
        },
        branch: BRANCH,
      },
      ["prefix"],
    ),
    outputSchema: output({
      slot: { type: "integer" },
      snapshot: { type: "integer" },
      items: { type: "array" },
      next: { type: ["string", "null"] },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: onBranch(args, "/kv"),
      query: {
        prefix: str(args, "prefix"),
        after: opt(args, "after"),
        limit: opt(args, "limit"),
        snapshot: opt(args, "snapshot"),
        values: opt(args, "values"),
      },
    }),
  },
  {
    name: "kv_batch_get",
    title: "Read several keys",
    description: `Reads up to ${MAX_BATCH_KEYS} keys from any slots in one call. Items come in request order; a missing key has value and version null. Keys of one slot are read at one snapshot, but the batch is not one snapshot across slots (use transaction_read for that).`,
    inputSchema: object(
      {
        keys: {
          type: "array",
          items: KEY,
          minItems: 1,
          maxItems: MAX_BATCH_KEYS,
        },
        branch: BRANCH,
      },
      ["keys"],
    ),
    outputSchema: output({
      items: { type: "array" },
      snapshots: { type: "object" },
    }),
    annotations: READ,
    build: (args) => ({
      method: "POST",
      path: onBranch(args, "/batch/get"),
      json: { keys: args["keys"] },
    }),
  },
  {
    name: "kv_changes",
    title: "Follow changes under a prefix",
    description: `The change feed of a prefix (with a whole {hash tag}): puts and deletes in commit order. Without \`cursor\` it returns the cursor of now and no changes: take it, read the current data, then call again with it. Pass back the returned \`cursor\` each time; \`more: true\` means call again at once. \`wait\` (0 to ${MAX_CHANGES_WAIT_SECONDS} seconds) waits for a change when there is none. \`cursor_expired\` means read the data again and start from a new cursor.`,
    inputSchema: object(
      {
        prefix: PREFIX,
        cursor: {
          type: "string",
          description: "The cursor the previous call returned.",
        },
        limit: { type: "integer", minimum: 1, maximum: MAX_CHANGES_LIMIT },
        wait: {
          type: "integer",
          minimum: 0,
          maximum: MAX_CHANGES_WAIT_SECONDS,
        },
        by: {
          type: "string",
          minLength: 1,
          maxLength: MAX_CLIENT_NAME_LENGTH,
          description:
            "Only the changes this client made (a client name, as whoami shows it); the cursor still moves past the others.",
        },
      },
      ["prefix"],
    ),
    outputSchema: output({
      slot: { type: "integer" },
      cursor: { type: "string" },
      changes: { type: "array" },
      more: { type: "boolean" },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: "/kv-changes",
      query: {
        prefix: str(args, "prefix"),
        cursor: opt(args, "cursor"),
        limit: opt(args, "limit"),
        wait: opt(args, "wait"),
        by: opt(args, "by"),
      },
    }),
  },
  {
    name: "transaction_read",
    title: "Read keys at one snapshot",
    description: `Reads up to ${MAX_READ_KEYS} keys, which must share a slot (one {hash tag}), at one consistent snapshot. Returns each key's value and version: list them as \`reads\` in transaction_commit.`,
    inputSchema: object(
      {
        keys: {
          type: "array",
          items: KEY,
          minItems: 1,
          maxItems: MAX_READ_KEYS,
        },
        snapshot: SNAPSHOT,
      },
      ["keys"],
    ),
    outputSchema: output({
      snapshot: { type: "integer" },
      items: { type: "array" },
    }),
    annotations: READ,
    build: (args) => ({
      method: "POST",
      path: "/transactions/read",
      json: { keys: args["keys"], snapshot: args["snapshot"] },
    }),
  },
  {
    name: "transaction_commit",
    title: "Commit writes atomically",
    description: `Applies every write (\`{key, value}\`, optionally with \`ttl\` seconds, or \`{key, delete: true}\`) atomically, only if every key in \`reads\` is still at the listed version (null: still absent); otherwise \`transaction_conflict\` and nothing is written. List every key the decision was based on, not only those written. At most ${MAX_TXN_READS} reads and ${MAX_TXN_WRITES} writes; values are text up to 64 KiB. Writes may span slots. Returns the new versions and the \`idempotencyKey\` used: retry an unknown outcome with it.`,
    inputSchema: object(
      {
        reads: {
          type: "array",
          maxItems: MAX_TXN_READS,
          items: object(
            {
              key: KEY,
              version: {
                type: ["integer", "null"],
                minimum: 1,
                description:
                  "The version read; null for a key that was absent.",
              },
            },
            ["key", "version"],
          ),
        },
        writes: {
          type: "array",
          minItems: 1,
          maxItems: MAX_TXN_WRITES,
          items: object(
            {
              key: KEY,
              value: { type: "string" },
              ttl: { type: "integer", minimum: 1, maximum: MAX_TTL_SECONDS },
              delete: { type: "boolean" },
            },
            ["key"],
          ),
        },
        fence: {
          ...FENCE,
          description: `${FENCE.description ?? ""} A fenced commit's keys all share the lease's slot.`,
        },
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
      },
      ["writes"],
    ),
    outputSchema: output({
      dryRun: { type: "boolean" },
      outcome: { type: "string", enum: ["committed", "would_replay"] },
      snapshots: { type: "object" },
      versions: { type: "object" },
      replayed: { type: "boolean" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(true, false),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "POST",
        path: "/transactions/commit",
        json: { reads: args["reads"] ?? [], writes: args["writes"] },
        headers: {
          ...fenceHeaders(args),
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "ledger_create_account",
    title: "Open a ledger account",
    description:
      'Opens a ledger account, or answers the existing one (`created: false`). A "user" account (the default) can never go negative; a "system" account can, so money enters the ledger by a transfer out of one (needs ledger access system).',
    inputSchema: object(
      {
        account_id: ID,
        kind: { type: "string", enum: ["user", "system"] },
        dry_run: DRY_RUN,
      },
      ["account_id"],
    ),
    outputSchema: output({
      dryRun: { type: "boolean" },
      outcome: { type: "string", enum: ["created", "existed"] },
      account: { type: "object" },
      accountId: { type: "string" },
      kind: { type: "string" },
      balance: { type: "integer" },
      created: { type: "boolean" },
    }),
    annotations: write(false, true),
    build: (args) => ({
      method: "PUT",
      path: `/ledger/accounts/${encode(str(args, "account_id"))}`,
      json: args["kind"] === undefined ? {} : { kind: args["kind"] },
      headers: dryRunHeaders(args),
    }),
    read: async (response, args) => {
      const body = await jsonBody(response);
      return {
        ok: true,
        value:
          args["dry_run"] === true
            ? body
            : { ...body, created: response.status === 201 },
      };
    },
  },
  {
    name: "ledger_get_account",
    title: "Read a ledger account",
    description:
      "Reads an account: its kind and balance (integer minor units, such as cents). Never cached.",
    inputSchema: object({ account_id: ID }, ["account_id"]),
    outputSchema: output({
      accountId: { type: "string" },
      kind: { type: "string" },
      balance: { type: "integer" },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/ledger/accounts/${encode(str(args, "account_id"))}`,
    }),
  },
  {
    name: "ledger_list_entries",
    title: "List a ledger account's entries",
    description: `Pages through an account's history, oldest first: at most \`limit\` entries (up to ${MAX_ENTRY_PAGE_SIZE}) after the entry sequence \`after\`; the answer's \`nextAfter\` is the next page's \`after\`, null at the end.`,
    inputSchema: object(
      {
        account_id: ID,
        after: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: MAX_ENTRY_PAGE_SIZE },
      },
      ["account_id"],
    ),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/ledger/accounts/${encode(str(args, "account_id"))}/entries`,
      query: {
        after: opt(args, "after"),
        limit: opt(args, "limit"),
      },
    }),
  },
  {
    name: "ledger_transfer",
    title: "Transfer money",
    description:
      "Moves `amount` (a positive integer in minor units) from one account to another, at most once per `transfer_id`: choose a new, unique id for each transfer and keep it. Repeating the same call replays the stored transfer (`replayed: true`) and moves no money; the same id with other parameters is `idempotency_conflict`. On an unknown outcome (`unavailable`, `transfer_in_progress`), retry with the same transfer_id. `insufficient_funds` means nothing moved. A transfer the token's policy holds for an operator answers `status: \"pending_approval\"` with an `approvalId` and `expiresAt`: its money is held and nothing has moved; follow it with transfer_status, never by sending it under a new id. `approval_refused` means an operator rejected it or it expired; `budget_exceeded` means the token's budget is used up until `retryAfter` seconds pass.",
    inputSchema: object(
      {
        transfer_id: {
          ...ID,
          description:
            "The transfer's id, unique for the whole deployment; with account prefixes in the token's scope it must start with one of them.",
        },
        from_account: ID,
        to_account: ID,
        amount: { type: "integer", minimum: 1, maximum: MAX_TRANSFER_MINOR },
        dry_run: {
          ...DRY_RUN,
          description:
            "true checks the transfer (scope, accounts, funds, the transfer id's earlier use) on each account's shard and moves nothing; a check at this moment, not a reservation of the funds. A transfer the token's policy would hold for approval answers `outcome: \"would_pend_approval\"`; a dry run spends no budget.",
        },
      },
      ["transfer_id", "from_account", "to_account", "amount"],
    ),
    annotations: write(true, true),
    build: (args) => ({
      method: "POST",
      path: "/ledger/transfers",
      json: {
        fromAccount: args["from_account"],
        toAccount: args["to_account"],
        amount: args["amount"],
      },
      headers: {
        ...dryRunHeaders(args),
        [IDEMPOTENCY_KEY_HEADER]: str(args, "transfer_id"),
      },
      idempotencyKey: str(args, "transfer_id"),
    }),
    read: async (response) => {
      const body = await jsonBody(response);
      // A held transfer (202) and a dry run answer their own `status` or
      // `outcome`; a transfer that ran answers the transfer.
      return {
        ok: true,
        value:
          response.status === 202 || body["dryRun"] === true
            ? body
            : { ...body, status: "committed", replayed: replayed(response) },
      };
    },
  },
  {
    name: "transfer_status",
    title: "Follow a transfer",
    description:
      "Where a transfer run by a coordinator stands, above all one waiting for approval: `pending_approval`, `approved`, `committed`, `rejected`, `expired` (nothing moved), or a step of the commit. Known while it waits and for a day after; `not_found` for one run on a single shard: send it again with the same transfer_id to learn its outcome.",
    inputSchema: object({ transfer_id: ID }, ["transfer_id"]),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/ledger/transfers/${encode(str(args, "transfer_id"))}`,
    }),
  },
  {
    name: "token_mint",
    title: "Mint a token for a sub-agent",
    description: `Mints a short-lived token for a sub-agent, at most as powerful as this one: \`scope\` fields left out are this token's, those given must be within it (key and account prefixes under this token's, ledger access no higher, read-only if this one is); a \`budget\` at most this token's, counted against both. Lives \`ttl_seconds\` (default ${DEFAULT_CHILD_TTL_SECONDS}, at most ${MAX_CHILD_TTL_SECONDS}). Answers the token once: hand it to the sub-agent, never log it. Needs a client whose policy allows delegation; a minted token cannot mint.`,
    inputSchema: object({
      label: { type: "string", minLength: 1, maxLength: 64 },
      ttl_seconds: {
        type: "integer",
        minimum: MIN_CHILD_TTL_SECONDS,
        maximum: MAX_CHILD_TTL_SECONDS,
      },
      scope: {
        type: "object",
        description:
          "Any of keys (key prefixes or null), ledger (none, read, write, system), accounts (account id prefixes or null) and readOnly.",
      },
      budget: {
        type: "object",
        description: "Any of transferMinorPerDay and writesPerHour.",
      },
    }),
    annotations: write(false, false),
    build: (args) => ({
      method: "POST",
      path: "/tokens",
      json: {
        label: args["label"],
        ttlSeconds: args["ttl_seconds"],
        scope: args["scope"],
        budget: args["budget"],
      },
    }),
  },
  {
    name: "token_list",
    title: "List minted tokens",
    description:
      "Lists the live tokens this client minted: id, label, scope, budget and expiry, never the tokens themselves.",
    inputSchema: object({}),
    annotations: READ,
    build: () => ({ method: "GET", path: "/tokens" }),
  },
  {
    name: "token_revoke",
    title: "Revoke a minted token",
    description:
      "Revokes a token this client minted, by its id. It stops working within about two minutes everywhere. Revoking one already gone succeeds.",
    inputSchema: object(
      { id: { type: "string", minLength: 16, maxLength: 16 } },
      ["id"],
    ),
    annotations: write(true, true),
    build: (args) => ({
      method: "DELETE",
      path: `/tokens/${encode(str(args, "id"))}`,
    }),
    read: async (response) => {
      await response.body?.cancel();
      return { ok: true, value: { revoked: true } };
    },
  },
  {
    name: "lease_acquire",
    title: "Acquire a lease",
    description:
      "Takes a lease (a lock with a fencing token) for `holder` (any id naming you) for `ttl_ms`, if it is free or expired; otherwise `lease_held` with when it ends. Returns `token`, which only grows: pass it as `fence` on every write the lease guards, and to lease_renew and lease_release. Renew before `expiresAt`; once it passes, another agent may take the lease and your fenced writes are refused. Retry an unknown outcome with the same `idempotency_key`.",
    inputSchema: object(
      {
        name: LEASE_NAME,
        holder: { ...ID, description: "Who holds it: an id naming you." },
        ttl_ms: LEASE_TTL,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["name", "holder", "ttl_ms"],
    ),
    outputSchema: output({
      name: { type: "string" },
      holder: { type: "string" },
      token: { type: "integer" },
      expiresAt: { type: "integer" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(false, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: leasePath(args, "acquire"),
        json: { holder: args["holder"], ttlMs: args["ttl_ms"] },
      }),
  },
  {
    name: "lease_renew",
    title: "Renew a lease",
    description:
      "Extends a lease you hold to `ttl_ms` from now. `lease_lost` means it expired or another holder has it: stop the work it guards and acquire it again. Renew at about a third of the ttl, so one failed renewal leaves time for another.",
    inputSchema: object(
      {
        name: LEASE_NAME,
        token: LEASE_TOKEN,
        ttl_ms: LEASE_TTL,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["name", "token", "ttl_ms"],
    ),
    outputSchema: output({
      name: { type: "string" },
      token: { type: "integer" },
      expiresAt: { type: "integer" },
    }),
    annotations: write(false, true),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: leasePath(args, "renew"),
        json: { token: args["token"], ttlMs: args["ttl_ms"] },
      }),
  },
  {
    name: "lease_release",
    title: "Release a lease",
    description:
      "Ends a lease you hold, so another agent can take it at once. `lease_lost` means it was no longer yours.",
    inputSchema: object(
      {
        name: LEASE_NAME,
        token: LEASE_TOKEN,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["name", "token"],
    ),
    outputSchema: output({
      name: { type: "string" },
      released: { type: "boolean" },
    }),
    annotations: write(true, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: leasePath(args, "release"),
        json: { token: args["token"] },
      }),
  },
  {
    name: "lease_get",
    title: "Read a lease",
    description:
      "Whether a lease is held now, and by whom, with its token and expiry.",
    inputSchema: object({ name: LEASE_NAME }, ["name"]),
    outputSchema: output({
      name: { type: "string" },
      held: { type: "boolean" },
      holder: { type: ["string", "null"] },
      token: { type: ["integer", "null"] },
      expiresAt: { type: ["integer", "null"] },
    }),
    annotations: READ,
    build: (args) => ({ method: "GET", path: leasePath(args) }),
  },
  {
    name: "queue_enqueue",
    title: "Add work to a queue",
    description: `Adds an item (\`value\`: any JSON, up to 64 KiB) at the queue's tail; items are claimed oldest first. Pass an \`idempotency_key\` to enqueue exactly once: a retry with it returns the same \`id\` and adds nothing. \`max_attempts\` (1 to ${MAX_ATTEMPTS_LIMIT}, default 5) is how many claims it gets before it is dead.`,
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        value: { description: "The work item: any JSON value." },
        delay_ms: DELAY,
        max_attempts: {
          type: "integer",
          minimum: 1,
          maximum: MAX_ATTEMPTS_LIMIT,
        },
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["queue", "value"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      id: { type: "integer" },
    }),
    annotations: write(false, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: queuePath(args, "items"),
        json: {
          value: args["value"],
          delayMs: args["delay_ms"],
          maxAttempts: args["max_attempts"],
        },
      }),
  },
  {
    name: "queue_claim",
    title: "Claim work from a queue",
    description: `Claims up to \`max\` (1 to ${MAX_CLAIM_ITEMS}) visible items, oldest first; an empty \`items\` means none is ready. Each comes with a \`claimToken\` and stays invisible to other workers for \`visibility_timeout_ms\` (default 30000). Do the work, then queue_ack it; queue_extend if it takes longer; queue_release to give it back. An unacked item is delivered again after the timeout, so work must be safe to do twice.`,
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        max: { type: "integer", minimum: 1, maximum: MAX_CLAIM_ITEMS },
        visibility_timeout_ms: VISIBILITY,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["queue"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      items: { type: "array" },
    }),
    annotations: write(false, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: queuePath(args, "claim"),
        json: {
          max: args["max"],
          visibilityTimeoutMs: args["visibility_timeout_ms"],
        },
      }),
  },
  {
    name: "queue_ack",
    title: "Finish a claimed item",
    description:
      "Acknowledges an item you finished: it is deleted. `claim_lost` means your claim lapsed and the item may be with another worker; do not ack it again.",
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        id: ITEM_ID,
        claim_token: CLAIM_TOKEN,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["queue", "id", "claim_token"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      id: { type: "integer" },
      acked: { type: "boolean" },
    }),
    annotations: write(true, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: queuePath(args, "items", String(args["id"]), "ack"),
        json: { claimToken: args["claim_token"] },
      }),
  },
  {
    name: "queue_release",
    title: "Give a claimed item back",
    description:
      "Gives back an item you cannot finish: visible again after `delay_ms`, or dead if it has had its attempts (`dead: true`).",
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        id: ITEM_ID,
        claim_token: CLAIM_TOKEN,
        delay_ms: DELAY,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["queue", "id", "claim_token"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      id: { type: "integer" },
      dead: { type: "boolean" },
      visibleAt: { type: ["integer", "null"] },
    }),
    annotations: write(false, false),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: queuePath(args, "items", String(args["id"]), "release"),
        json: { claimToken: args["claim_token"], delayMs: args["delay_ms"] },
      }),
  },
  {
    name: "queue_extend",
    title: "Keep a claimed item longer",
    description:
      "Moves your claim's timeout to `visibility_timeout_ms` from now, for work that takes longer than claimed. Call it before `claimExpiresAt`.",
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        id: ITEM_ID,
        claim_token: CLAIM_TOKEN,
        visibility_timeout_ms: VISIBILITY,
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["queue", "id", "claim_token", "visibility_timeout_ms"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      id: { type: "integer" },
      claimExpiresAt: { type: "integer" },
    }),
    annotations: write(false, true),
    build: (args) =>
      keyedCall(args, {
        method: "POST",
        path: queuePath(args, "items", String(args["id"]), "extend"),
        json: {
          claimToken: args["claim_token"],
          visibilityTimeoutMs: args["visibility_timeout_ms"],
        },
      }),
  },
  {
    name: "queue_stats",
    title: "Count a queue's items",
    description:
      "How many items are ready, delayed, claimed and dead, and when the oldest ready one was enqueued.",
    inputSchema: object({ queue: QUEUE_NAME }, ["queue"]),
    outputSchema: output({
      queue: { type: "string" },
      ready: { type: "integer" },
      delayed: { type: "integer" },
      claimed: { type: "integer" },
      dead: { type: "integer" },
      total: { type: "integer" },
    }),
    annotations: READ,
    build: (args) => ({ method: "GET", path: queuePath(args) }),
  },
  {
    name: "queue_dead",
    title: "List a queue's dead items",
    description: `Lists items that used up their attempts, oldest first, at most \`limit\` (up to ${MAX_DEAD_PAGE}); while \`next\` is not null, call again with \`after: next\`.`,
    inputSchema: object(
      {
        queue: QUEUE_NAME,
        after: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: MAX_DEAD_PAGE },
      },
      ["queue"],
    ),
    outputSchema: output({
      queue: { type: "string" },
      items: { type: "array" },
      next: { type: ["integer", "null"] },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: queuePath(args, "dead"),
      query: { after: opt(args, "after"), limit: opt(args, "limit") },
    }),
  },
  {
    name: "kv_undo",
    title: "Undo changes to keys",
    description: `Puts keys back as they were at a kv_changes \`cursor\` (one per slot): with \`prefix\` (and one cursor), every key under it that changed since, only those changed by client \`by\` when given; or the listed \`keys\`. Keys that did not exist then are deleted, deleted ones come back. Applied as one commit that fails with \`transaction_conflict\` (listing the keys in \`changed\`) if any of them changed meanwhile: it never overwrites a later write. At most ${MAX_TXN_WRITES} keys: with more, \`invalid_request\` lists them in \`changedKeys\`; undo them by \`keys\` a page at a time. Only within five minutes (\`cursor_expired\` past that). Ledger entries are never undone: reverse a transfer with a new one. \`dry_run\` answers the plan and writes nothing.`,
    inputSchema: object(
      {
        cursors: {
          type: "array",
          items: { type: "string", minLength: 1 },
          minItems: 1,
          maxItems: MAX_TXN_WRITES,
          description:
            "The point to go back to: a kv_changes cursor for each slot of the keys (one for a prefix).",
        },
        prefix: PREFIX,
        by: {
          type: "string",
          minLength: 1,
          maxLength: MAX_CLIENT_NAME_LENGTH,
          description:
            "With prefix: only the keys this client changed (a client name).",
        },
        keys: {
          type: "array",
          items: KEY,
          minItems: 1,
          maxItems: MAX_TXN_WRITES,
          description: "The keys to put back, instead of a prefix.",
        },
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
      },
      ["cursors"],
    ),
    outputSchema: output({
      dryRun: { type: "boolean" },
      outcome: {
        type: "string",
        enum: ["undone", "nothing_to_undo", "would_replay"],
      },
      keys: { type: "array" },
      snapshots: { type: "object" },
      replayed: { type: "boolean" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(true, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "POST",
        path: "/kv-undo",
        json: {
          cursors: args["cursors"],
          ...(args["prefix"] === undefined ? {} : { prefix: args["prefix"] }),
          ...(args["by"] === undefined ? {} : { by: args["by"] }),
          ...(args["keys"] === undefined ? {} : { keys: args["keys"] }),
        },
        headers: {
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "changeset_propose",
    title: "Stage writes for review",
    description: `Stages key-value writes (\`{key, value}\`, optionally with \`ttl\` seconds, or \`{key, delete: true}\`; at most ${MAX_TXN_WRITES}, values text up to 64 KiB) for an operator to review: nothing is written or locked. Returns the change set's \`id\`, \`status: "pending"\`, \`expiresAt\` and a \`diff\` (per key its \`change\`: created, updated, deleted or none; its version now; previews of the value now and proposed; for a JSON object or array, the \`fields\` changed by JSON Pointer; and any \`schemaWarnings\`). Once approved the writes are applied as one commit, only if no key changed since: follow with changeset_status. Use it where a direct write answers \`changeset_required\`, or for any change a person should see first. \`ttl_seconds\` (${MIN_CHANGESET_TTL_SECONDS} to ${MAX_CHANGESET_TTL_SECONDS}, default ${DEFAULT_CHANGESET_TTL_SECONDS}) is how long it waits.`,
    inputSchema: object(
      {
        writes: {
          type: "array",
          minItems: 1,
          maxItems: MAX_TXN_WRITES,
          items: object(
            {
              key: KEY,
              value: { type: "string" },
              ttl: { type: "integer", minimum: 1, maximum: MAX_TTL_SECONDS },
              delete: { type: "boolean" },
            },
            ["key"],
          ),
        },
        ttl_seconds: {
          type: "integer",
          minimum: MIN_CHANGESET_TTL_SECONDS,
          maximum: MAX_CHANGESET_TTL_SECONDS,
          description: "How long the change set waits for a decision.",
        },
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
      },
      ["writes"],
    ),
    outputSchema: output({
      id: { type: "string" },
      status: { type: "string" },
      expiresAt: { type: "integer" },
      diff: { type: "array" },
      dryRun: { type: "boolean" },
      replayed: { type: "boolean" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(false, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "POST",
        path: "/changesets",
        json: {
          writes: args["writes"],
          ...(args["ttl_seconds"] === undefined
            ? {}
            : { ttlSeconds: args["ttl_seconds"] }),
        },
        headers: {
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "changeset_status",
    title: "Follow a change set",
    description:
      "Where a change set this client staged stands: `pending` (waiting for an operator), `approved` (being applied), `applied` (written; `versions` has each key's new version; with a `failure`, `transaction_not_prepared`, decided but not confirmed: a null version may not have been written, read those keys to check), `conflicted` (a key changed since it was staged, listed in `changed`; nothing written: re-read and propose again), `rejected` or `expired` (nothing written). An operator's `note` with the decision says why. Known while it waits and for a day after it is decided.",
    inputSchema: object(
      {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "The change set's id, from changeset_propose.",
        },
      },
      ["id"],
    ),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/changesets/${encode(str(args, "id"))}`,
    }),
  },
  {
    name: "branch_create",
    title: "Make a branch to try changes in",
    description: `Makes a private, copy-on-write branch of a key prefix in your scope (with a whole {hash tag}). Pass its \`id\` as \`branch\` to kv_get, kv_put, kv_delete, kv_list and kv_batch_get: reads see your branch writes, and the live data for every other key; nothing reaches the live keys until the branch is proposed with branch_propose and an operator approves it. At most ${MAX_BRANCH_KEYS} keys per branch, text values of up to 64 KiB. \`ttl_seconds\` (${MIN_BRANCH_TTL_SECONDS} to ${MAX_BRANCH_TTL_SECONDS}, default ${DEFAULT_BRANCH_TTL_SECONDS}) is how long it lives.`,
    inputSchema: object(
      {
        prefix: PREFIX,
        ttl_seconds: {
          type: "integer",
          minimum: MIN_BRANCH_TTL_SECONDS,
          maximum: MAX_BRANCH_TTL_SECONDS,
          description: "How long the branch lives.",
        },
      },
      ["prefix"],
    ),
    outputSchema: output({
      id: { type: "string" },
      prefix: { type: "string" },
      status: { type: "string" },
      expiresAt: { type: "integer" },
    }),
    annotations: write(false, false),
    build: (args) => ({
      method: "POST",
      path: "/branches",
      json: {
        prefix: str(args, "prefix"),
        ...(args["ttl_seconds"] === undefined
          ? {}
          : { ttlSeconds: args["ttl_seconds"] }),
      },
    }),
  },
  {
    name: "branch_diff",
    title: "See what a branch changes",
    description:
      "The branch's `status` (open, proposing, proposed) and its `diff`: per key it wrote, its `change` (created, updated, deleted or none), the live `version` its write was made over, and previews of the live value and the branch's. `baseChanged: true` means the live key changed since the branch first wrote it: read it without `branch`, write it on the branch again with `if_base_version` set to its live version (a key the live store does not have, `now: null`: delete it on the branch, then write it with `if_absent`), then propose.",
    inputSchema: object({ id: BRANCH_ID, prefix: BRANCH_PREFIX }, [
      "id",
      "prefix",
    ]),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/branches/${encode(str(args, "id"))}`,
      query: { prefix: str(args, "prefix") },
    }),
  },
  {
    name: "branch_propose",
    title: "Propose a branch for review",
    description:
      'Turns what the branch wrote into a change set for an operator to approve (as changeset_propose would stage it), each key required to be still at the live version the branch\'s write was made over. Returns the change set (`id`, `status: "pending"`, `diff`): follow it with changeset_status. The branch then takes no more writes. `transaction_conflict` (with `changed`) means live keys moved since the branch first wrote them (rebase each with kv_put `if_base_version`, or, for one the live store does not have, kv_delete then kv_put `if_absent` on the branch); nothing was staged and the branch is open again.',
    inputSchema: object(
      {
        id: BRANCH_ID,
        prefix: BRANCH_PREFIX,
        ttl_seconds: {
          type: "integer",
          minimum: MIN_CHANGESET_TTL_SECONDS,
          maximum: MAX_CHANGESET_TTL_SECONDS,
          description: "How long the change set waits for a decision.",
        },
        idempotency_key: IDEMPOTENCY_KEY,
      },
      ["id", "prefix"],
    ),
    annotations: write(false, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "POST",
        path: `/branches/${encode(str(args, "id"))}/changeset`,
        query: { prefix: str(args, "prefix") },
        json:
          args["ttl_seconds"] === undefined
            ? {}
            : { ttlSeconds: args["ttl_seconds"] },
        headers: { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "branch_discard",
    title: "Throw a branch away",
    description:
      "Deletes the branch and everything written on it; the live keys are untouched. `discarded: false` when it was already gone. A branch being proposed is refused (branch_closed) once its proposal staged a change set: send the proposal again instead.",
    inputSchema: object({ id: BRANCH_ID, prefix: BRANCH_PREFIX }, [
      "id",
      "prefix",
    ]),
    annotations: write(true, true),
    build: (args) => ({
      method: "DELETE",
      path: `/branches/${encode(str(args, "id"))}`,
      query: { prefix: str(args, "prefix") },
    }),
  },
  {
    name: "saga_start",
    title: "Run steps to completion, or undo them",
    description: `Runs up to ${MAX_SAGA_STEPS} steps in order, each a key-value commit (\`{kv: {writes, reads?}}\`, writes as for transaction_commit, reads \`{key, version}\` where version may be \`{step: n}\`, what step n wrote) or a transfer (\`{transfer: {transferId, fromAccount, toAccount, amount}}\`), with a \`compensation\`: for kv, "restore" (the default: its keys put back unless written since), "none" (last step only), or an explicit \`{kv}\` or \`{transfer}\`; a transfer step must name one (\`{transfer: {transferId}}\` reverses it). If a step fails for good, the steps applied are compensated newest first. Not atomic. Returns the saga (\`id\`, \`status\`, \`steps\`): follow with saga_status. Retry an unknown outcome with the same idempotency_key. \`ttl_seconds\` (${MIN_SAGA_TTL_SECONDS} to ${MAX_SAGA_TTL_SECONDS}, default ${DEFAULT_SAGA_TTL_SECONDS}): when it stops and compensates; with a minted token, at most the token's remaining life.`,
    inputSchema: object(
      {
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: { type: "object" },
          description: "The steps, in the order they run.",
        },
        ttl_seconds: {
          type: "integer",
          minimum: MIN_SAGA_TTL_SECONDS,
          maximum: MAX_SAGA_TTL_SECONDS,
          description: "How long the saga may run before it compensates.",
        },
        idempotency_key: IDEMPOTENCY_KEY,
        dry_run: DRY_RUN,
      },
      ["steps"],
    ),
    outputSchema: output({
      id: { type: "string" },
      status: { type: "string" },
      steps: { type: "array" },
      dryRun: { type: "boolean" },
      outcome: { type: "string" },
      replayed: { type: "boolean" },
      idempotencyKey: { type: "string" },
    }),
    annotations: write(true, true),
    build: (args) => {
      const idempotencyKey = idempotencyKeyOf(args);
      return {
        method: "POST",
        path: "/sagas",
        json: {
          steps: args["steps"],
          ...(args["ttl_seconds"] === undefined
            ? {}
            : { ttlSeconds: args["ttl_seconds"] }),
        },
        headers: {
          ...dryRunHeaders(args),
          [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
        },
        idempotencyKey,
      };
    },
    read: async (response) => ({
      ok: true,
      value: { ...(await jsonBody(response)), replayed: replayed(response) },
    }),
  },
  {
    name: "saga_status",
    title: "Follow a saga",
    description:
      "Where a saga this client started stands: `running`, `compensating`, `completed` (every step applied), `compensated` (the applied steps undone), `stuck` (an operator must act; `stuckReason` says why: `failing`, a compensation kept failing, or `in_doubt`, a step's outcome is no longer known) or `abandoned`. Each step has its `state`, the `versions` it wrote and any `error`; `waiting` says when it waits: for an approval, a suspended client, or maintenance mode (`read_only`). Known for a day after it ends.",
    inputSchema: object(
      {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "The saga's id, from saga_start.",
        },
      },
      ["id"],
    ),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: `/sagas/${encode(str(args, "id"))}`,
    }),
  },
  {
    name: "saga_list",
    title: "List your sagas",
    description:
      "This client's sagas, newest first, 100 at most: running ones and those ended within a day. `status` keeps only those in one state (running, compensating, completed, compensated, stuck, abandoned).",
    inputSchema: object({
      status: {
        type: "string",
        enum: [
          "running",
          "compensating",
          "completed",
          "compensated",
          "stuck",
          "abandoned",
        ],
      },
    }),
    annotations: READ,
    build: (args) => {
      const status = opt(args, "status");
      return {
        method: "GET",
        path: "/sagas",
        ...(status === undefined ? {} : { query: { status: String(status) } }),
      };
    },
  },
  {
    name: "saga_cancel",
    title: "Stop a saga and undo it",
    description:
      "Stops a running saga: no further step starts, and the steps applied are compensated newest first (a step in doubt or waiting for an approval is resolved first). `cancelled: false` when it was no longer running. Safe to send again.",
    inputSchema: object(
      {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "The saga's id, from saga_start.",
        },
      },
      ["id"],
    ),
    annotations: write(true, true),
    build: (args) => ({
      method: "POST",
      path: `/sagas/${encode(str(args, "id"))}/cancel`,
      json: {},
    }),
  },
  {
    name: "schema_get",
    title: "Read the JSON Schemas for keys",
    description:
      "The JSON Schemas an operator set for key prefixes this token may touch: a value written under a prefix with a schema must be JSON that matches it (the longest matching prefix's), or the write answers `schema_violation`. Each has a `summary`: what the schema asks, in plain lines per JSON Pointer, to shape a value by. A `candidate` (with `candidateSummary`) is a schema being tried: violating it writes anyway, with `schemaWarnings` in the answer; it may soon be enforced. With `prefix`, only the schemas that bear on keys under it.",
    inputSchema: object({
      prefix: {
        ...PREFIX,
        description: "Only the schemas that apply to keys under this prefix.",
      },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: "/schemas",
      query: { prefix: opt(args, "prefix") },
    }),
  },
  {
    name: "search",
    title: "Search keys by text or meaning",
    description: `Finds keys by what their values say, among the keys this token may read, under prefixes an operator indexed for search. \`mode\`: \`text\` (the default) matches words (any of them, the last also as a prefix, ranked by relevance); \`semantic\` matches meaning (needs vectors set up, else \`search_unavailable\`); \`hybrid\` fuses both. \`prefix\` narrows it (without one, all your keys). Returns up to \`limit\` (at most ${MAX_SEARCH_LIMIT}) results \`{key, version, score, snippet?}\`, best first, each checked against the data as it is now; then read a key with kv_get. The index trails writes by about a second: \`index.lagRecords\` says how far, and a key written just now may not be found yet. \`search_unavailable\` means no index covers that prefix.`,
    inputSchema: object(
      {
        query: {
          type: "string",
          minLength: 1,
          maxLength: MAX_QUERY_CHARS,
          description: "What to look for, in words.",
        },
        prefix: {
          ...PREFIX,
          description:
            "Only keys under this prefix (inside this token's prefixes).",
        },
        mode: { type: "string", enum: ["text", "semantic", "hybrid"] },
        limit: { type: "integer", minimum: 1, maximum: MAX_SEARCH_LIMIT },
      },
      ["query"],
    ),
    outputSchema: output({
      mode: { type: "string" },
      results: { type: "array" },
      index: { type: ["object", "null"] },
    }),
    annotations: READ,
    build: (args) => ({
      method: "POST",
      path: SEARCH_PATH,
      json: {
        query: str(args, "query"),
        prefix: opt(args, "prefix"),
        mode: opt(args, "mode"),
        limit: opt(args, "limit"),
      },
    }),
  },
  {
    name: "my_activity",
    title: "What did I do last?",
    description:
      "Lists this client's own recent writes, newest first, from its activity log: each one's route name, method, status or error code, time, request id and Idempotency-Key reference, never keys or values. Use it after a restart to recover what was already done before redoing anything. An entry whose outcome is `unknown` may or may not have been applied: retry it with the same idempotency key. Pass the answer's `cursor` back for older entries.",
    inputSchema: object({
      cursor: {
        type: "string",
        description: "The `cursor` of the previous page, for older entries.",
      },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    }),
    annotations: READ,
    build: (args) => ({
      method: "GET",
      path: "/me/activity",
      query: { cursor: opt(args, "cursor"), limit: opt(args, "limit") },
    }),
  },
  {
    name: "whoami",
    title: "Describe this token",
    description:
      "Describes the token this connection uses: its client name, the key prefixes, ledger access and account prefixes it may use, and its limits. Call it first to know what the other tools may touch.",
    inputSchema: object({}),
    annotations: READ,
    build: () => ({ method: "GET", path: "/whoami" }),
  },
];

export const TOOLS_BY_NAME: ReadonlyMap<string, Tool> = new Map(
  TOOLS.map((tool) => [tool.name, tool]),
);

/** The tools as tools/list answers them. */
export function toolList(): Record<string, unknown>[] {
  return TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema === undefined
      ? {}
      : { outputSchema: tool.outputSchema }),
    annotations: { title: tool.title, ...tool.annotations },
  }));
}
