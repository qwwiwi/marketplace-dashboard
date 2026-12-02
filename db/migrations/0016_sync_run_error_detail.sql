-- 0016: the marketplace's error answer of a failed run, to explain failures like HTTP 400.
-- Idempotent.
--
-- ops.sync_run.error stays a code of the closed list (0011). The answer text is separate:
--   - the worker removes secrets and cuts it before the insert (sources/error-detail.ts);
--   - it is untrusted marketplace text: no column grant to mpdash_app or mpdash_read (0008
--     grants single columns), so REST API and MCP cannot select it. Read it as the admin.
set local role mpdash_owner;

alter table ops.sync_run add column if not exists error_detail text;
alter table ops.sync_run drop constraint if exists sync_run_error_detail;
alter table ops.sync_run add constraint sync_run_error_detail check (char_length(error_detail) <= 1000);
