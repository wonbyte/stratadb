-- A pipeline for stratadb's export stream (src/backup/export.ts): one stream,
-- three Iceberg tables, one per kind of record. Replace the names with
-- yours: `stratadb_export` is the stream, the three `*_sink` names are
-- sinks created with `npx wrangler basin pipelines sinks create`.
--
-- Records arrive at least once: keep the duplicates out when you query,
-- by the natural keys below alone (GROUP BY them, or a MERGE on them).
--   kv_versions: (key, seq)
--   accounts:    (account_id, version)
--   entries:     (account_id, version)
-- `(shard, lsn)` names one change on one shard. `committed_at` (the
-- record's `at`) is when that shard logged the change: a redelivery
-- carries the same one, but a copy of the same row from another change
-- (a version exported again when superseded, or a moved slot exported by
-- its new shard, by servers from before 2026-12-17) carries its own, so
-- leave it out of the dedupe key and take its min(); for a key-value
-- version, `written_at` is the version's own time.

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
  blob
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
  version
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
  balance_after
FROM stratadb_export
WHERE tbl = 'entries';
