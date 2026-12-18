/**
 * GET /me/activity: the caller's own activity log, newest first, so that
 * an agent (above all one that restarted and lost its context) can find
 * what it did last: which writes, when, and how each ended.
 *
 *   GET /me/activity?cursor=<from the previous page>&limit=<1..100>
 *     -> { entries: [...], cursor: string | null, recorded: boolean }
 *
 * Read from the caller's client's Budget object (src/budget/gate.ts,
 * through src/worker/gate.ts): no other object, no cache or R2. A client's
 * own token (or a Workers OIDC token bound to it) sees the client's whole
 * log; a minted token only its own entries; an OAuth caller only its
 * grant's. `API_TOKEN` ("default") is not recorded: an empty page,
 * `recorded: false`. An entry holds no path, key, value or account id
 * (I46), so nothing here needs a key or account scope; it is a read, and
 * a suspended client's is refused like any other (handleData).
 */

import { activityQuery, callerActivity } from "../worker/gate";
import { dispatch, jsonResponse, type RequestContext } from "../worker/http";

async function getActivity(ctx: RequestContext): Promise<Response> {
  const query = activityQuery(ctx.url);
  const page = await callerActivity(ctx, query);
  return jsonResponse(
    200,
    page === null
      ? { entries: [], cursor: null, recorded: false }
      : { ...page, recorded: true },
  );
}

/** Routes /me/activity. */
export function handleActivity(
  ctx: RequestContext,
): Promise<Response> | Response {
  return dispatch(ctx, { GET: getActivity });
}
