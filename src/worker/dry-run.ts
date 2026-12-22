/**
 * Dry runs: a write asked with `X-Stratadb-Dry-Run: true` runs every check
 * the write would (authentication, rate limit, scope, validation, its
 * conditions, balances and limits, the idempotency key's earlier use) and
 * answers what it would do, writing nothing (THREAT-MODEL.md, I27).
 *
 * Why a header and not a query parameter: it is an option of the request,
 * as `Idempotency-Key`, `If-Match` and `X-Stratadb-Ttl` are, not part of
 * the resource it names; and a URL is what proxies, caches and access
 * logs keep, where a dry run and the write it rehearses must not be told
 * apart by accident.
 *
 * Only the routes in DRY_RUN_ROUTES have a dry run. A request that asks
 * for one anywhere else is refused (400) before it is routed, never
 * carried out for real: a route that does not know the header would
 * otherwise write. Those routes call only the Shard's `dryRun*` RPCs on
 * a dry run, which rehearse the write in a transaction they roll back
 * (src/shard/base.ts `rehearse`; semguard `dry-runs-write-nothing`): the
 * header picks the RPC, and the RPC, not the header, guarantees nothing
 * is written. A dry run writes to no coordinator, no R2 object and no
 * cache (an undo's reads a coordinator's note of a commit and the sizes
 * of R2 objects), and so may be sent by a read-only client and while the
 * deployment is read-only (routes/data.ts refuseWritesWhenReadOnly).
 */

import { DomainError } from "../core/errors";
import { BRANCH_HEADER } from "../kv/branches";

/** Request header: "true" asks for a dry run, "false" (or none) not. */
export const DRY_RUN_HEADER = "x-stratadb-dry-run";

/**
 * Whether the request asks for a dry run.
 * @throws DomainError `invalid_request` for a value other than true or
 *   false: a typo must never be taken for "no", and run the write.
 */
export function isDryRun(request: Request): boolean {
  const raw = request.headers.get(DRY_RUN_HEADER);
  if (raw === null) {
    return false;
  }
  const value = raw.trim().toLowerCase();
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  throw new DomainError(
    "invalid_request",
    "X-Stratadb-Dry-Run must be true or false",
  );
}

const KV_KEY_PATH = /^\/kv\/./;
const ACCOUNT_PATH = /^\/ledger\/accounts\/[^/]+$/;

/**
 * Whether a route has a dry run: `PUT` and `DELETE /kv/<key>`, `POST
 * /transactions/commit`, `PUT /ledger/accounts/<id>`, `POST
 * /ledger/transfers`, `POST /kv-undo`, `POST /changesets` (which
 * validates and builds its diff, and stages nothing) and `POST /sagas`
 * (which checks the plan, and starts nothing). `path` is the URL's path as
 * sent (percent-encoded).
 */
export function hasDryRun(method: string, path: string): boolean {
  switch (method) {
    case "PUT":
      return KV_KEY_PATH.test(path) || ACCOUNT_PATH.test(path);
    case "DELETE":
      return KV_KEY_PATH.test(path);
    case "POST":
      return (
        path === "/transactions/commit" ||
        path === "/ledger/transfers" ||
        path === "/kv-undo" ||
        path === "/changesets" ||
        path === "/sagas"
      );
    default:
      return false;
  }
}

/**
 * Whether this request is a dry run of a route that has one.
 * @throws DomainError `invalid_request` when it asks for a dry run of a
 *   route that has none, or sends a malformed header.
 */
export function dryRunOf(
  method: string,
  path: string,
  request: Request,
): boolean {
  if (!isDryRun(request)) {
    return false;
  }
  if (request.headers.get(BRANCH_HEADER) !== null) {
    throw new DomainError(
      "invalid_request",
      "a branch has no dry run: it is a rehearsal already, and nothing on it reaches the base until its change set is approved",
    );
  }
  if (!hasDryRun(method, path)) {
    throw new DomainError(
      "invalid_request",
      "this route has no dry run; X-Stratadb-Dry-Run is for PUT and DELETE /kv/<key>, POST /transactions/commit, PUT /ledger/accounts/<id>, POST /ledger/transfers, POST /kv-undo, POST /changesets and POST /sagas",
    );
  }
  return true;
}
