/**
 * POST /batch/get: reads up to MAX_BATCH_KEYS keys, from any slots, in one
 * request.
 *
 * The keys are grouped by the shard that owns them, and each shard is
 * asked once, in parallel, for all of its keys. Every key is read as of
 * now; keys of one slot are read at one snapshot. The batch as a whole is
 * not one snapshot across slots, but a read never sees part of a
 * multi-slot transaction without the rest (see kv.ts, "waits for
 * commits"). Large values come as `{ large: true, size }`, without their
 * bytes: read those one at a time with GET /kv/<key>.
 */

import { requireKeys } from "../worker/scope";
import { DomainError } from "../core/errors";
import {
  dispatch,
  jsonResponse,
  readJsonObject,
  type RequestContext,
} from "../worker/http";
import type { KvItem, KvSnapshot } from "../kv/kv";
import {
  bySlotPart,
  callSharedOwner,
  groupByOwner,
  NOT_COLOCATED,
  routingMap,
} from "../cluster/router";
import { slotPartOf } from "../cluster/shard-map";
import { itemJson } from "./kv";
import {
  MAX_BATCH_KEYS,
  MAX_KEY_BYTES,
  maxJsonArray,
  validateKey,
} from "../core/validation";

/** Largest request body: the keys, at their longest (escaped JSON), and wrapper. */
const MAX_BATCH_BODY_BYTES = 256 + maxJsonArray(MAX_BATCH_KEYS, MAX_KEY_BYTES);

/**
 * Reads the keys of one shard (by the plan), one snapshot per slot, or
 * per part of a slot a tenant placement splits (each part has its own
 * holder and sequence).
 */
async function readGroup(
  env: Cloudflare.Env,
  keys: readonly string[],
  allowRegroup = true,
): Promise<KvSnapshot[]> {
  const slots = bySlotPart(await routingMap(env), keys);
  const together = await callSharedOwner(env, keys, (shard) =>
    shard.readSlots(slots),
  );
  if (together !== NOT_COLOCATED) {
    return [...together];
  }
  if (allowRegroup) {
    // The plan was stale and these keys no longer share a shard: re-group
    // with the fresh authoritative map before falling back to per-slot RPCs.
    const regrouped = await groupByOwner(env, keys);
    return (
      await Promise.all(regrouped.map((group) => readGroup(env, group, false)))
    ).flat();
  }
  // Still split across shards after regrouping: one call per slot, each routed on its own.
  return Promise.all(
    slots.map(async (slotKeys) => {
      const views = await callSharedOwner(env, slotKeys, (shard) =>
        shard.readSlots([slotKeys]),
      );
      if (views === NOT_COLOCATED) {
        throw new Error("the keys of one slot share a shard");
      }
      const [view] = views;
      if (view === undefined) {
        throw new Error("a shard answered no view for a slot it was asked for");
      }
      return view;
    }),
  );
}

async function batchGet(ctx: RequestContext): Promise<Response> {
  const body = await readJsonObject(ctx.request, MAX_BATCH_BODY_BYTES);
  const keys = body["keys"];
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    keys.length > MAX_BATCH_KEYS ||
    !keys.every((key): key is string => typeof key === "string")
  ) {
    throw new DomainError(
      "invalid_request",
      `keys must be an array of 1 to ${MAX_BATCH_KEYS} strings`,
    );
  }
  keys.forEach(validateKey);
  requireKeys(ctx, keys);
  const unique = [...new Set(keys)];
  const groups = await groupByOwner(ctx.env, unique);
  const views = (
    await Promise.all(groups.map((group) => readGroup(ctx.env, group)))
  ).flat();
  const found = new Map<string, KvItem>();
  // Keyed by slot ("12"), or, under a placement, by slot and placement
  // ("12@3"): one slot's two holders count their snapshots apart.
  const map = await routingMap(ctx.env);
  const snapshots: Record<string, number> = {};
  for (const view of views) {
    for (const item of view.items) {
      found.set(item.key, item);
      snapshots[slotPartOf(map, item.key)] = view.snapshot;
    }
  }
  return jsonResponse(200, {
    items: keys.map((key) => {
      const item = found.get(key);
      return item === undefined || item.version === null
        ? { key, value: null, version: null }
        : itemJson(item);
    }),
    snapshots,
  });
}

/** Handles /batch/<...>. */
export function handleBatch(
  ctx: RequestContext,
  segments: readonly string[],
): Promise<Response> | Response | null {
  if (segments.length === 1 && segments[0] === "get") {
    return dispatch(ctx, { POST: () => batchGet(ctx) });
  }
  return null;
}
