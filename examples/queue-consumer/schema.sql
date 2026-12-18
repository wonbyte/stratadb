-- The consumer's tables, in a D1 database of your own:
--   npx wrangler d1 execute <DATABASE> --remote --file schema.sql
-- `items`: per key, the version held and the highest seq seen.
-- `floors`: per slot, the seq at or below which changes are ignored
-- (raised by a `superseded` message).
CREATE TABLE IF NOT EXISTS items (
  key TEXT PRIMARY KEY,
  slot INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  high INTEGER NOT NULL,
  value TEXT,
  deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS items_by_slot ON items (slot);
CREATE TABLE IF NOT EXISTS floors (
  slot INTEGER PRIMARY KEY,
  seq INTEGER NOT NULL
);
