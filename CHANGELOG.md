# Changelog

## 0.1.1 - 2026-12-07

- Fixed the retention purge reporting zero rows deleted. The deletes in lib/retention.js never selected rows, so PostgREST returned null and the cron response always said 0 even when rows were purged. The deletes now select id, and the test stub only returns rows when select was called, so the count assertion is a real regression test.
