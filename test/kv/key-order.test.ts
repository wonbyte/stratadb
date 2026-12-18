/**
 * Keys are ordered by SQLite (UTF-8 bytes, which is code point order),
 * not by JavaScript's `<` (UTF-16 code units). The two disagree once a
 * key holds a character above U+FFFF next to one in U+E000..U+FFFF. These
 * property tests draw random keys from exactly those ranges and check that
 * every JavaScript comparison of keys, prefix pages and restore-keys pages
 * agree with SQLite's own ordering.
 */
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { compareKeys } from "../../src/kv/kv";
import type { RestoreKeysReport } from "../../src/operator/restore-keys";
import type { Shard } from "../../src/shard/shard";
import { directory, resetCluster, shardStub } from "../support/cluster";
import {
  call,
  callJson,
  freshShard,
  unique,
  uniqueOnShard,
} from "../support/helpers";
import { instantBetween } from "../support/clock";
import { Gen } from "../support/fuzz";

/** A small seeded generator, so a failure can be replayed from its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Code points around the places where the two orders disagree. */
const POINTS = [
  0x30, 0x41, 0x61, 0x7a, 0x7f, 0xe9, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xf8ff,
  0xfffd, 0xfffe, 0xffff, 0x10000, 0x10001, 0x1f600, 0x10fffe, 0x10ffff,
];

/** Only the code points right at the disagreement, to hit it often. */
const NARROW = [0x61, 0xfffe, 0xffff, 0x10000, 0x10001];

function randomSuffix(
  next: () => number,
  maxLength = 4,
  points: readonly number[] = POINTS,
): string {
  const length = 1 + Math.floor(next() * maxLength);
  let suffix = "";
  for (let index = 0; index < length; index++) {
    suffix += String.fromCodePoint(
      points[Math.floor(next() * points.length)] as number,
    );
  }
  return suffix;
}

function randomKeys(
  next: () => number,
  prefix: string,
  count: number,
  points: readonly number[] = POINTS,
) {
  const keys = new Set<string>();
  while (keys.size < count) {
    keys.add(prefix + randomSuffix(next, 3, points));
  }
  return [...keys];
}

const SEEDS = [1, 2, 3, 0xfffe, 0x10000, 20261213];

async function put(key: string, value: string): Promise<void> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: value,
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  await response.body?.cancel();
}

async function remove(key: string): Promise<void> {
  const response = await call(`/kv/${encodeURIComponent(key)}`, {
    method: "DELETE",
  });
  await response.body?.cancel();
}

async function read(key: string): Promise<string | null> {
  const response = await call(`/kv/${encodeURIComponent(key)}`);
  if (response.status !== 200) {
    await response.body?.cancel();
    return null;
  }
  return response.text();
}

describe("compareKeys", () => {
  it("orders random keys exactly as SQLite does", async () => {
    const shard = await freshShard();
    for (const seed of SEEDS) {
      const keys = randomKeys(random(seed), "", 200);
      const sqlite = await runInDurableObject(
        shard,
        (_instance: Shard, state) => {
          const sql = state.storage.sql;
          sql.exec("CREATE TABLE IF NOT EXISTS key_order (k TEXT PRIMARY KEY)");
          sql.exec("DELETE FROM key_order");
          for (const key of keys) {
            sql.exec("INSERT INTO key_order (k) VALUES (?)", key);
          }
          return sql
            .exec<{ k: string }>("SELECT k FROM key_order ORDER BY k")
            .toArray()
            .map((row) => row.k);
        },
      );
      expect([...keys].sort(compareKeys), `seed ${seed}`).toEqual(sqlite);
    }
  });

  it("compares any two keys as SQLite's = and < do", async () => {
    // Every plane, not only the ranges above: any code point but a
    // surrogate (no key holds a lone one), and pairs that share a prefix,
    // so the comparison is decided deep in the key.
    const codePoint = (gen: Gen): number => {
      const point = gen.chance(0.5)
        ? Math.min(0x10ffff, Math.max(0, gen.pick(POINTS) + gen.between(-2, 2)))
        : gen.int(0x110000);
      return point >= 0xd800 && point <= 0xdfff ? point + 0x800 : point;
    };
    const piece = (gen: Gen): string =>
      gen.join(gen.int(4), () => String.fromCodePoint(codePoint(gen)));
    const shard = await freshShard();
    for (const seed of SEEDS) {
      const gen = new Gen(seed);
      const pairs = Array.from({ length: 300 }, (): [string, string] => {
        const shared = piece(gen);
        const a = shared + piece(gen);
        return [a, gen.chance(0.1) ? a : shared + piece(gen)];
      });
      // semguard: -typescript/no-await-in-loop -- one batch of SQLite comparisons per seed
      const sqlite = await runInDurableObject(
        shard,
        (_instance: Shard, state) =>
          pairs.map(
            ([a, b]) =>
              state.storage.sql
                .exec<{ order: number }>(
                  'SELECT CASE WHEN ? < ? THEN -1 WHEN ? = ? THEN 0 ELSE 1 END AS "order"',
                  a,
                  b,
                  a,
                  b,
                )
                .one().order,
          ),
      );
      pairs.forEach(([a, b], index) => {
        const where = `seed ${seed}, case ${index}: ${JSON.stringify([a, b])}`;
        expect(Math.sign(compareKeys(a, b)), where).toBe(sqlite[index]);
        expect(Math.sign(compareKeys(b, a)), where).toBe(
          -(sqlite[index] as number) || 0,
        );
      });
    }
  });
});

describe("prefix pages", () => {
  it("cover every key once, in SQLite's order, from any cursor", async () => {
    const shard = await freshShard();
    for (const seed of SEEDS) {
      const next = random(seed);
      // The prefix ends in one of the characters the orders disagree on.
      const prefix = `{${unique("order")}}:${randomSuffix(next, 1, NARROW)}`;
      const keys = randomKeys(next, prefix, 30);
      for (const key of keys) {
        const put = await shard.putValue(
          key,
          "v",
          { kind: "any" },
          unique("i"),
        );
        expect(put.ok).toBe(true);
      }
      const sorted = [...keys].sort(compareKeys);
      const scan = async (after: string | null, limit: number) => {
        const items: string[] = [];
        let cursor = after;
        for (let pages = 0; pages <= keys.length; pages++) {
          const page = await shard.scanKeys({
            prefix,
            after: cursor,
            limit,
            snapshot: null,
            withValues: false,
          });
          if (!page.ok) throw new Error(page.error.reason);
          items.push(...page.value.items.map((item) => item.key));
          cursor = page.value.next;
          if (cursor === null) return items;
        }
        throw new Error("pages never ended");
      };
      expect(await scan(null, 1 + Math.floor(next() * 4))).toEqual(sorted);
      // Cursors that are not keys, inside and beyond the prefix's range.
      for (let index = 0; index < 10; index++) {
        // Half inside the prefix's range; half differing from the prefix in
        // its last character, so before or after the whole range.
        const after =
          next() < 0.5
            ? prefix + randomSuffix(next)
            : Array.from(prefix).slice(0, -1).join("") +
              randomSuffix(next, 3, NARROW);
        expect(await scan(after, 3), `seed ${seed}`).toEqual(
          sorted.filter((key) => compareKeys(key, after) > 0),
        );
      }
    }
  });
});

describe("restore-keys pages", () => {
  beforeEach(async () => {
    await resetCluster();
    await directory().getMap();
  });

  it("leave the live tag exactly as the copy has it", async () => {
    const source = "shard-1";
    for (const seed of SEEDS.slice(0, 3)) {
      const next = random(seed);
      const tag = `{${uniqueOnShard("rk-order", source)}}:`;
      const before = randomKeys(next, tag, 12, NARROW);
      for (const key of before) {
        await put(key, `old-${key}`);
      }
      await shardStub(source).flushLog();
      const time = await instantBetween();
      const copy = `shard-1-order-${seed}`;
      const restored = await callJson("POST", `/admin/shards/${copy}/restore`, {
        from: source,
        time,
      });
      expect(restored.status, await restored.clone().text()).toBe(200);
      await restored.body?.cancel();
      // The mistake: new keys, deleted keys, overwritten keys.
      const born = randomKeys(next, tag, 12, NARROW).filter(
        (key) => !before.includes(key),
      );
      for (const key of born) {
        await put(key, "stray");
      }
      for (const key of before.filter(() => next() < 0.3)) {
        await remove(key);
      }
      for (const key of before.filter(() => next() < 0.3)) {
        await put(key, "overwritten");
      }

      let after: string | null = null;
      for (let pages = 0; ; pages++) {
        expect(pages).toBeLessThan(before.length + 2);
        const response = await callJson("POST", "/admin/restore-keys", {
          from: copy,
          prefix: tag,
          limit: 2,
          ...(after === null ? {} : { after }),
        });
        const body: RestoreKeysReport = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(200);
        after = body.next;
        if (after === null) break;
      }
      for (const key of before) {
        expect(await read(key), `seed ${seed}`).toBe(`old-${key}`);
      }
      for (const key of born) {
        expect(await read(key), `seed ${seed}`).toBeNull();
      }
    }
  });
});
