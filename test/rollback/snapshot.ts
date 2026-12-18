/**
 * A whole test cluster's storage as data: every Durable Object's SQLite
 * tables, triggers, indexes, AUTOINCREMENT counters, key-value storage
 * and alarm, and the KV namespaces' and the R2 bucket's contents. Taken
 * in one vitest run (`takeSnapshot`) and put back in another
 * (`restoreSnapshot`), possibly of another version of the code: the
 * rollback check (scripts/rollback-check.mjs) moves storage written by
 * one release to the other this way, in both directions.
 *
 * This file is copied into the other release's tree as it is, so it
 * imports nothing from src/: only the runtime and the test pool.
 */
import {
  abortAllDurableObjects,
  listDurableObjectIds,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";

/** A SQLite value, with blobs as base64. */
type Cell = string | number | null | { readonly b64: string };

export interface TableDump {
  readonly name: string;
  /** Column names, `rowid` first for a table that has one. */
  readonly columns: readonly string[];
  readonly rows: readonly (readonly Cell[])[];
}

export interface ObjectDump {
  /** The namespace's binding name: SHARD, DIRECTORY, COORDINATOR, BUDGET. */
  readonly binding: string;
  /** The object's id, as `id.toString()`. */
  readonly id: string;
  /** `sqlite_master` entries in their order: tables, indexes, triggers... */
  readonly schema: readonly {
    readonly type: string;
    readonly name: string;
    readonly sql: string;
  }[];
  readonly tables: readonly TableDump[];
  readonly sequences: readonly {
    readonly name: string;
    readonly seq: number;
  }[];
  /** The key-value storage API's entries (JSON-able values only). */
  readonly kv: readonly (readonly [string, unknown])[];
  readonly alarm: number | null;
}

export interface Snapshot {
  readonly format: 1;
  readonly objects: readonly ObjectDump[];
  readonly kv: Readonly<
    Record<
      string,
      readonly {
        readonly key: string;
        readonly value: string;
        readonly metadata: unknown;
        readonly expiration: number | null;
      }[]
    >
  >;
  readonly r2: Readonly<
    Record<
      string,
      readonly {
        readonly key: string;
        readonly body: string;
        readonly httpMetadata: R2HTTPMetadata;
        readonly customMetadata: Record<string, string>;
      }[]
    >
  >;
}

/** The Durable Object namespaces a cluster has. */
export const OBJECT_BINDINGS = [
  "SHARD",
  "DIRECTORY",
  "COORDINATOR",
  "BUDGET",
] as const;
const KV_BINDINGS = ["SHARD_MAP", "CONFIG"] as const;
const R2_BINDINGS = ["BACKUPS"] as const;

type Bindings = Record<string, unknown>;

function namespace(binding: string): DurableObjectNamespace {
  return (env as unknown as Bindings)[binding] as DurableObjectNamespace;
}

function base64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = "";
  for (const byte of view) {
    text += String.fromCharCode(byte);
  }
  return btoa(text);
}

function bytes(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

function cellOf(value: SqlStorageValue): Cell {
  return value instanceof ArrayBuffer ? { b64: base64(value) } : value;
}

function valueOf(cell: Cell): SqlStorageValue {
  return cell !== null && typeof cell === "object"
    ? (bytes(cell.b64).buffer as ArrayBuffer)
    : cell;
}

/** What the runtime keeps to itself: never dumped, never restored. */
function internal(name: string): boolean {
  return name.startsWith("_cf_") || name.startsWith("sqlite_");
}

function dumpSql(
  sql: SqlStorage,
): Pick<ObjectDump, "schema" | "tables" | "sequences"> {
  const schema = sql
    .exec<{ type: string; name: string; sql: string | null }>(
      "SELECT type, name, sql FROM sqlite_master ORDER BY rowid",
    )
    .toArray()
    .filter((entry) => entry.sql !== null && !internal(entry.name))
    .map((entry) => ({
      type: entry.type,
      name: entry.name,
      sql: entry.sql as string,
    }));
  const tables: TableDump[] = [];
  for (const entry of schema) {
    if (entry.type !== "table" || /^CREATE VIRTUAL/i.test(entry.sql)) {
      continue;
    }
    let cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
    try {
      cursor = sql.exec(`SELECT rowid AS "rowid", * FROM "${entry.name}"`);
    } catch {
      // A WITHOUT ROWID table.
      cursor = sql.exec(`SELECT * FROM "${entry.name}"`);
    }
    const columns = cursor.columnNames;
    const rows = [...cursor.raw()].map((row) => row.map(cellOf));
    tables.push({ name: entry.name, columns, rows });
  }
  const hasSequence =
    sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
      )
      .toArray().length > 0;
  const sequences = hasSequence
    ? sql
        .exec<{ name: string; seq: number }>(
          "SELECT name, seq FROM sqlite_sequence",
        )
        .toArray()
    : [];
  return { schema, tables, sequences };
}

/** Takes the storage of every object, KV namespace and bucket. */
export async function takeSnapshot(): Promise<Snapshot> {
  const objects: ObjectDump[] = [];
  for (const binding of OBJECT_BINDINGS) {
    const ns = namespace(binding);
    for (const id of await listDurableObjectIds(ns)) {
      objects.push(
        await runInDurableObject(ns.get(id), async (_instance, state) => {
          const kv = [...(await state.storage.list())].map(
            ([key, value]) => [key, value] as const,
          );
          return {
            binding,
            id: id.toString(),
            ...dumpSql(state.storage.sql),
            kv,
            alarm: await state.storage.getAlarm(),
          };
        }),
      );
    }
  }
  const kv: Record<string, Snapshot["kv"][string]> = {};
  for (const binding of KV_BINDINGS) {
    const store = (env as unknown as Bindings)[binding] as KVNamespace;
    const entries = [];
    let cursor: string | undefined;
    do {
      const page = await store.list(cursor === undefined ? {} : { cursor });
      for (const listed of page.keys) {
        const { value, metadata } = await store.getWithMetadata(listed.name);
        if (value !== null) {
          entries.push({
            key: listed.name,
            value,
            metadata,
            expiration: listed.expiration ?? null,
          });
        }
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor !== undefined);
    kv[binding] = entries;
  }
  const r2: Record<string, Snapshot["r2"][string]> = {};
  for (const binding of R2_BINDINGS) {
    const bucket = (env as unknown as Bindings)[binding] as R2Bucket;
    const objectsOf = [];
    let cursor: string | undefined;
    do {
      const page = await bucket.list({
        include: ["httpMetadata", "customMetadata"],
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const listed of page.objects) {
        const object = await bucket.get(listed.key);
        if (object !== null) {
          objectsOf.push({
            key: listed.key,
            body: base64(await object.arrayBuffer()),
            httpMetadata: object.httpMetadata ?? {},
            customMetadata: object.customMetadata ?? {},
          });
        }
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
    r2[binding] = objectsOf;
  }
  return { format: 1, objects, kv, r2 };
}

/**
 * Statements run on an object's storage after it is restored and before
 * the code meets it: the rollback check's self-test and
 * test/rollback/contract.test.ts use them to play a release whose
 * migration breaks the previous release.
 */
export type Mutation = (dump: ObjectDump) => readonly string[];

/**
 * The search index (src/backup/search-index.ts) is a contentless FTS5
 * table, whose shadow tables the runtime keeps read-only: it is filled
 * again from each indexed key's current value, under the same row id.
 * The text indexed is the value as it is, so a search for a word of a
 * plain-text value finds the same keys as before.
 */
function reindexSearch(sql: SqlStorage, dump: ObjectDump): void {
  const has = (name: string) =>
    dump.schema.some((entry) => entry.name === name);
  if (!has("search_fts") || !has("search_docs") || !has("kv_versions")) {
    return;
  }
  const docs = sql
    .exec<{ id: number; value: string | null }>(
      `SELECT d.id AS id, v.value AS value FROM search_docs AS d
         JOIN kv_versions AS v ON v.key = d.key AND v.superseded_seq IS NULL`,
    )
    .toArray();
  for (const doc of docs) {
    if (doc.value !== null && doc.value !== "") {
      sql.exec(
        "INSERT INTO search_fts (rowid, body) VALUES (?, ?)",
        doc.id,
        doc.value,
      );
    }
  }
}

function restoreSql(
  sql: SqlStorage,
  dump: ObjectDump,
  mutation: readonly string[],
): void {
  // Shadow tables of a virtual table are made by its CREATE VIRTUAL TABLE.
  const virtual = dump.schema
    .filter((entry) => /^CREATE VIRTUAL/i.test(entry.sql))
    .map((entry) => entry.name);
  const shadow = (name: string): boolean =>
    virtual.some((table) => name.startsWith(`${table}_`));
  for (const entry of dump.schema) {
    if (entry.type === "table" && !shadow(entry.name)) {
      sql.exec(entry.sql);
    }
  }
  for (const table of dump.tables) {
    if (shadow(table.name)) {
      // The runtime keeps a virtual table's shadow tables read-only.
      continue;
    }
    if (table.rows.length === 0) {
      continue;
    }
    const names = table.columns.map((column) => `"${column}"`).join(", ");
    const marks = table.columns.map(() => "?").join(", ");
    for (const row of table.rows) {
      sql.exec(
        `INSERT INTO "${table.name}" (${names}) VALUES (${marks})`,
        ...row.map(valueOf),
      );
    }
  }
  reindexSearch(sql, dump);
  if (dump.sequences.length > 0) {
    sql.exec("DELETE FROM sqlite_sequence");
    for (const { name, seq } of dump.sequences) {
      sql.exec(
        "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
        name,
        seq,
      );
    }
  }
  // Indexes and triggers last: no trigger fires for a restored row.
  for (const entry of dump.schema) {
    if (entry.type !== "table" && entry.type !== "view") {
      sql.exec(entry.sql);
    }
  }
  for (const entry of dump.schema) {
    if (entry.type === "view") {
      sql.exec(entry.sql);
    }
  }
  for (const statement of mutation) {
    sql.exec(statement);
  }
}

/** Puts one object's storage back, in place of whatever it holds. */
export async function restoreObject(
  ns: DurableObjectNamespace,
  id: DurableObjectId,
  dump: ObjectDump,
  mutation: readonly string[] = [],
): Promise<void> {
  await runInDurableObject(ns.get(id), async (_instance, state) => {
    // The code's constructor has just run on empty storage: drop all of
    // it, then put the dump back as it was.
    await state.storage.deleteAll();
    state.storage.transactionSync(() =>
      restoreSql(state.storage.sql, dump, mutation),
    );
    for (const [key, value] of dump.kv) {
      await state.storage.put(key, value);
    }
    if (dump.alarm === null) {
      await state.storage.deleteAlarm();
    } else {
      await state.storage.setAlarm(dump.alarm);
    }
  });
}

/**
 * Puts a snapshot back into this run's (empty) storage, then resets
 * every object, so that the code next starts each one afresh on the
 * restored storage, as after a deploy.
 */
export async function restoreSnapshot(
  snapshot: Snapshot,
  mutate: Mutation = () => [],
): Promise<void> {
  // What this run holds beyond the snapshot goes first: objects, keys
  // and R2 objects made since it was taken (in a run that took it).
  const kept = new Set(snapshot.objects.map((dump) => dump.id));
  for (const binding of OBJECT_BINDINGS) {
    const ns = namespace(binding);
    for (const id of await listDurableObjectIds(ns)) {
      if (!kept.has(id.toString())) {
        await runInDurableObject(ns.get(id), async (_instance, state) => {
          await state.storage.deleteAll();
          await state.storage.deleteAlarm();
        });
      }
    }
  }
  for (const binding of KV_BINDINGS) {
    const store = (env as unknown as Bindings)[binding] as KVNamespace;
    const keep = new Set((snapshot.kv[binding] ?? []).map((e) => e.key));
    let cursor: string | undefined;
    do {
      const page = await store.list(cursor === undefined ? {} : { cursor });
      for (const listed of page.keys) {
        if (!keep.has(listed.name)) {
          await store.delete(listed.name);
        }
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor !== undefined);
  }
  for (const binding of R2_BINDINGS) {
    const bucket = (env as unknown as Bindings)[binding] as R2Bucket;
    const keep = new Set((snapshot.r2[binding] ?? []).map((o) => o.key));
    let cursor: string | undefined;
    do {
      const page = await bucket.list(cursor === undefined ? {} : { cursor });
      const gone = page.objects
        .map((listed) => listed.key)
        .filter((key) => !keep.has(key));
      if (gone.length > 0) {
        await bucket.delete(gone);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
  }
  for (const [binding, entries] of Object.entries(snapshot.kv)) {
    const store = (env as unknown as Bindings)[binding] as KVNamespace;
    for (const entry of entries) {
      await store.put(entry.key, entry.value, {
        metadata: entry.metadata,
        ...(entry.expiration === null ? {} : { expiration: entry.expiration }),
      });
    }
  }
  for (const [binding, objects] of Object.entries(snapshot.r2)) {
    const bucket = (env as unknown as Bindings)[binding] as R2Bucket;
    for (const object of objects) {
      await bucket.put(object.key, bytes(object.body), {
        httpMetadata: object.httpMetadata,
        customMetadata: object.customMetadata,
      });
    }
  }
  for (const dump of snapshot.objects) {
    const ns = namespace(dump.binding);
    await restoreObject(ns, ns.idFromString(dump.id), dump, mutate(dump));
  }
  await abortAllDurableObjects();
}
