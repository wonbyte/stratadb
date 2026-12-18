-- A pipeline for stratadb's export stream (src/backup/export.ts): one stream,
-- four Iceberg tables, one per kind of record. Replace the names with
-- yours: `stratadb_export` is the stream, the four `*_sink` names are
-- sinks created with `npx wrangler basin pipelines sinks create`.
--
-- Records arrive at least once. Two steps when you query:
--
-- 1. Drop the history a promotion discarded (docs/deploying.md, "Export
--    to Basin"): a `superseded` row in the promotions table says that its
--    shard's records of `slot` (of every slot when `slot` is null) with
--    `restored_lsn < lsn <= ` the marker's `lsn` were replaced by the
--    copy's history. A row of a data table is dropped when such a marker
--    matches its `shard`, `slot` and `lsn`.
-- 2. Keep the duplicates out by the natural keys below alone (GROUP BY
--    them, or a MERGE on them):
--      kv_versions: (key, seq)
--      accounts:    (account_id, version)
--      entries:     (account_id, version)
--      promotions:  (tbl, promotion, shard, slot)
--
-- `(shard, lsn)` names one change on one shard. `committed_at` (the
-- record's `at`) is when that shard logged the change: a redelivery
-- carries the same one, but a copy of the same row from another change
-- (a version exported again when superseded, or a moved slot exported by
-- its new shard, by servers from before 2026-12-17) carries its own, so
-- leave it out of the dedupe key and take its min(); for a key-value
-- version, `written_at` is the version's own time.
--
-- `written_by` (a version, an entry) and `created_by` (an account) name the
-- client whose token made the change; null for rows written before
-- stratadb recorded it (2026-12-17). A sink created before then needs the
-- column added to its schema first.

INSERT INTO stratadb_kv_sink
SELECT
  shard,
  lsn,
  to_timestamp_millis(at) AS committed_at,
  op,
  key,
  seq,
  slot,
  value,
  to_timestamp_millis(written_at) AS written_at,
  to_timestamp_millis(expires_at) AS expires_at,
  blob,
  written_by
FROM stratadb_export
WHERE tbl = 'kv_versions';

INSERT INTO stratadb_accounts_sink
SELECT
  shard,
  lsn,
  to_timestamp_millis(at) AS committed_at,
  account_id,
  kind,
  balance,
  version,
  created_by
FROM stratadb_export
WHERE tbl = 'accounts';

INSERT INTO stratadb_entries_sink
SELECT
  shard,
  lsn,
  to_timestamp_millis(at) AS committed_at,
  account_id,
  version,
  transfer_id,
  counterparty,
  amount,
  balance_after,
  written_by
FROM stratadb_export
WHERE tbl = 'entries';

INSERT INTO stratadb_promotions_sink
SELECT
  shard,
  lsn,
  to_timestamp_millis(at) AS committed_at,
  tbl,
  promotion,
  source,
  copy,
  restored_lsn,
  slot
FROM stratadb_export
WHERE tbl IN ('superseded', 'promoted');
