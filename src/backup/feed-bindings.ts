/**
 * The optional bindings of the search index's vectors (`AI`, Workers AI,
 * for embeddings; `SEARCH_VECTORS`, a Vectorize index) and of the change
 * push (`CHANGES_QUEUE`, a queue producer), read in one place.
 *
 * Each is absent unless an operator adds it to cloudflare.config.ts (which
 * has them commented out), and an absent one is never called: without
 * them semantic search answers `search_unavailable`, text search works,
 * and nothing is pushed. These are bindings, not outbound requests: the
 * calls go to the operator's own Cloudflare account through the runtime
 * (THREAT-MODEL.md, G3).
 *
 * Data residency: Workers AI, Vectorize and Queues make no promise about
 * where they process or keep data, so while a jurisdiction is set
 * (`JURISDICTION`) the vectors and the push are off unless
 * `FEEDS_LEAVE_JURISDICTION` repeats it, as for the export (export.ts
 * `exportRefusal`). The text index stays in the shard and is never
 * refused.
 */

import { exportRefusal } from "./export";
import type { PushSink } from "./push";

/** The embedding model; a Vectorize index for it has 768 dimensions. */
export const EMBED_MODEL = "@cf/baai/bge-base-en-v1.5";
/** Its dimensions, for docs/deploying.md and the tests' fakes. */
export const EMBED_DIMENSIONS = 768;

/** What the search needs of Workers AI. */
export interface Embedder {
  /** One vector per text, in order. */
  embed(texts: readonly string[]): Promise<number[][]>;
}

/** Metadata stored with a vector: the key, its slot, and its text's hash. */
export interface VectorMetadata {
  readonly key: string;
  readonly slot: number;
  readonly h: string;
}

/** What the search needs of a Vectorize index. */
export interface VectorIndex {
  upsert(
    vectors: readonly {
      id: string;
      values: number[];
      metadata: VectorMetadata;
    }[],
  ): Promise<unknown>;
  deleteByIds(ids: readonly string[]): Promise<unknown>;
  /** The stored vectors' metadata, for those that exist. */
  metadataOf(
    ids: readonly string[],
  ): Promise<{ id: string; metadata: Partial<VectorMetadata> }[]>;
  /**
   * The nearest vectors whose key is in `[from, to)` (a prefix's range;
   * no filter when `from` is ""), with their metadata.
   */
  query(
    vector: readonly number[],
    topK: number,
    range: { readonly from: string; readonly to: string | null },
  ): Promise<{ id: string; score: number; key: string | null }[]>;
}

/** The vector bindings, when both are present and allowed. */
export interface VectorBindings {
  readonly embedder: Embedder;
  readonly index: VectorIndex;
}

/** Tests replace the bindings here (no real ones exist in vitest). */
let override: {
  vectors?: VectorBindings | null;
  queue?: PushSink | null;
} | null = null;

/**
 * For tests only: fake bindings (null: none), until called with null.
 * Affects the Worker and every Durable Object of the isolate.
 */
export function overrideFeedBindings(
  next: { vectors?: VectorBindings | null; queue?: PushSink | null } | null,
): void {
  override = next;
}

function residencyAllows(env: Cloudflare.Env): boolean {
  return exportRefusal(env.JURISDICTION, env.FEEDS_LEAVE_JURISDICTION) === null;
}

function stringField(value: unknown, name: string): string | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const field: unknown = Object.getOwnPropertyDescriptor(value, name)?.value;
  return typeof field === "string" ? field : null;
}

function numberField(value: unknown, name: string): number | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const field: unknown = Object.getOwnPropertyDescriptor(value, name)?.value;
  return typeof field === "number" ? field : null;
}

/** Reads Workers AI's embedding answer: `{ data: number[][] }`. */
export function parseEmbeddings(answer: unknown, count: number): number[][] {
  const data: unknown =
    typeof answer === "object" && answer !== null
      ? Object.getOwnPropertyDescriptor(answer, "data")?.value
      : undefined;
  if (
    !Array.isArray(data) ||
    data.length !== count ||
    !data.every(
      (row): row is number[] =>
        Array.isArray(row) && row.every((x) => typeof x === "number"),
    )
  ) {
    throw new Error("the embedding model answered in an unexpected shape");
  }
  return data;
}

/**
 * The vector bindings, or null when either is missing or the residency
 * rule refuses them.
 */
export function vectorBindings(env: Cloudflare.Env): VectorBindings | null {
  if (override?.vectors !== undefined) {
    return override.vectors;
  }
  const ai = env.AI;
  const vectors = env.SEARCH_VECTORS;
  if (ai === undefined || vectors === undefined || !residencyAllows(env)) {
    return null;
  }
  return {
    embedder: {
      async embed(texts) {
        if (texts.length === 0) {
          return [];
        }
        const answer: unknown = await ai.run(EMBED_MODEL, {
          text: [...texts],
        });
        return parseEmbeddings(answer, texts.length);
      },
    },
    index: {
      upsert: (items) =>
        vectors.upsert(
          items.map((item) => ({
            id: item.id,
            values: item.values,
            metadata: { ...item.metadata },
          })),
        ),
      deleteByIds: (ids) => vectors.deleteByIds([...ids]),
      async metadataOf(ids) {
        if (ids.length === 0) {
          return [];
        }
        const found = await vectors.getByIds([...ids]);
        return found.map((vector) => {
          const h = stringField(vector.metadata, "h");
          return { id: vector.id, metadata: h === null ? {} : { h } };
        });
      },
      async query(vector, topK, range) {
        const filter =
          range.from === ""
            ? undefined
            : {
                key:
                  range.to === null
                    ? { $gte: range.from }
                    : { $gte: range.from, $lt: range.to },
              };
        const answer = await vectors.query([...vector], {
          topK,
          returnMetadata: "all",
          ...(filter === undefined ? {} : { filter }),
        });
        return answer.matches.map((match) => ({
          id: match.id,
          score: numberField(match, "score") ?? 0,
          key: stringField(match.metadata, "key"),
        }));
      },
    },
  };
}

/** The queue producer, or null when missing or refused by residency. */
export function changesQueue(env: Cloudflare.Env): PushSink | null {
  if (override?.queue !== undefined) {
    return override.queue;
  }
  const queue = env.CHANGES_QUEUE;
  if (queue === undefined || !residencyAllows(env)) {
    return null;
  }
  return {
    sendBatch: (messages) => queue.sendBatch(messages),
  };
}

/**
 * The id of the vector `shard` made of `key`: base64url of the SHA-256 of
 * both (43 characters). Each shard has its own, so that it can always
 * delete what it made (search-index.ts, "Vectors").
 */
export async function vectorId(shard: string, key: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${shard}\n${key}`),
    ),
  );
  return btoa(String.fromCharCode(...digest))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
