/**
 * An example consumer of stratadb's change push (docs/api.md, "Change
 * push"; the messages: docs/push/message-schema.json). Not part of
 * stratadb and not deployed by it: copy it, bind your queue, a D1
 * database (schema.sql) and a stratadb token that may read the pushed
 * prefixes, and deploy it to your own account.
 *
 * It keeps a copy of the pushed keys in D1, exactly once in effect although
 * the queue delivers at least once and in any order:
 *  - a change is applied only when its `seq` is above the highest seq seen
 *    for the key and above its slot's floor, in one conditional statement,
 *    so concurrent deliveries cannot go backwards;
 *  - a `gap` (changes the shard could not send) reads the keys it holds in
 *    those slots again and takes what is newer;
 *  - a `superseded` (a promotion put back an earlier state of a slot)
 *    raises the slot's floor to `maxSeq`, so an undone version delivered
 *    late is ignored, and replaces the slot's keys with what they read now.
 * Keys it never saw cannot be found from a slot number alone: list a
 * prefix by its hash tag to find them (docs/api.md, "Key-value").
 */

/** The messages, version 1 (docs/push/message-schema.json). */
type Message =
  | {
      v: 1;
      type: "change";
      shard: string;
      lsn: number;
      at: number;
      op: "put" | "del";
      key: string;
      slot: number;
      seq: number;
      value?: string;
      large?: true;
      size?: number;
      expiresAt: number | null;
      writtenAt: number;
      by: string | null;
    }
  | {
      v: 1;
      type: "gap";
      shard: string;
      lsn: number;
      at: number;
      fromLsn: number;
      toLsn: number;
      slots: number[] | null;
    }
  | {
      v: 1;
      type: "superseded";
      shard: string;
      lsn: number;
      at: number;
      promotion: string;
      copy: string;
      restoredLsn: number;
      slot: number;
      maxSeq: number;
    };

interface Env {
  readonly DB: D1Database;
  /** The stratadb deployment, e.g. https://stratadb.example.com. */
  readonly STRATADB_URL: string;
  /** A token that may read the pushed prefixes (a secret). */
  readonly STRATADB_TOKEN: string;
}

/**
 * A key as stratadb has it now: its value and version, or, for a key
 * that is absent (`value` null), the slot sequence it was read absent at
 * (the 404's `x-stratadb-snapshot`), which is at or after its delete.
 */
async function readNow(
  env: Env,
  key: string,
): Promise<{ value: string | null; seq: number }> {
  const response = await fetch(
    `${env.STRATADB_URL}/kv/${encodeURIComponent(key)}`,
    { headers: { authorization: `Bearer ${env.STRATADB_TOKEN}` } },
  );
  if (response.status === 404) {
    await response.body?.cancel();
    const snapshot = Number(response.headers.get("x-stratadb-snapshot"));
    return { value: null, seq: Number.isFinite(snapshot) ? snapshot : 0 };
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`stratadb answered ${response.status}`);
  }
  const seq = Number(response.headers.get("etag")?.replaceAll('"', ""));
  return { value: await response.text(), seq };
}

/** Applies one change if it is newer than anything seen for its key. */
async function applyChange(
  env: Env,
  change: Extract<Message, { type: "change" }>,
): Promise<void> {
  let value: string | null =
    change.op === "del" ? null : (change.value ?? null);
  let deleted = change.op === "del";
  if (change.large === true) {
    // The value is not in the message: read as it is now. Deleted since
    // (its own change follows): kept as deleted, not as a null value.
    value = (await readNow(env, change.key)).value;
    deleted = value === null;
  }
  await env.DB.prepare(
    `INSERT INTO items (key, slot, seq, high, value, deleted)
     SELECT ?1, ?2, ?3, ?3, ?4, ?5
     WHERE ?3 > COALESCE((SELECT seq FROM floors WHERE slot = ?2), 0)
     ON CONFLICT (key) DO UPDATE
       SET seq = excluded.seq, high = excluded.high,
           value = excluded.value, deleted = excluded.deleted
       WHERE excluded.seq > items.high`,
  )
    .bind(change.key, change.slot, change.seq, value, deleted ? 1 : 0)
    .run();
}

/**
 * Reads again every key held in `slot` and stores what it reads: newer
 * versions only, or (`replace`) whatever stratadb has now.
 */
async function rereadSlot(
  env: Env,
  slot: number,
  replace: boolean,
): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT key FROM items WHERE slot = ?",
  )
    .bind(slot)
    .all<{ key: string }>();
  for (const { key } of results) {
    const now = await readNow(env, key);
    await env.DB.prepare(
      `UPDATE items SET seq = ?2, high = MAX(high, ?2), value = ?3, deleted = ?4
       WHERE key = ?1 AND (?5 OR ?2 > high)`,
    )
      // A key deleted during the gap: the sequence it was read absent
      // at is newer than what is held, so the delete is applied.
      .bind(
        key,
        now.seq,
        now.value,
        now.value === null ? 1 : 0,
        replace ? 1 : 0,
      )
      .run();
  }
}

async function handle(env: Env, message: Message): Promise<void> {
  if (message.v !== 1) {
    throw new Error("an unknown message version: update the consumer");
  }
  switch (message.type) {
    case "change":
      await applyChange(env, message);
      return;
    case "gap": {
      const slots =
        message.slots ??
        (
          await env.DB.prepare("SELECT DISTINCT slot FROM items").all<{
            slot: number;
          }>()
        ).results.map((row) => row.slot);
      for (const slot of slots) {
        await rereadSlot(env, slot, false);
      }
      return;
    }
    case "superseded":
      await env.DB.prepare(
        `INSERT INTO floors (slot, seq) VALUES (?1, ?2)
         ON CONFLICT (slot) DO UPDATE SET seq = MAX(seq, excluded.seq)`,
      )
        .bind(message.slot, message.maxSeq)
        .run();
      await rereadSlot(env, message.slot, true);
      return;
  }
}

export default {
  async queue(batch: MessageBatch<Message>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        await handle(env, message.body);
        message.ack();
      } catch {
        // Delivered again later: applying a message twice changes nothing.
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env, Message>;
