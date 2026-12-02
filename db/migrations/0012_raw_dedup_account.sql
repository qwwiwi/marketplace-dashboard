-- 0012: the dedup key of raw.api_response includes account_id.
-- With (source, endpoint, payload_sha) only, byte-identical answers of two cabinets (an
-- empty list, the same report) collapsed into one row of the first cabinet. Idempotent:
-- 0002 (create table if not exists) never brings the old constraint back on a re-apply.
set local role mpdash_owner;

create unique index if not exists api_response_dedup_idx
  on raw.api_response (source, account_id, endpoint, payload_sha);
alter table raw.api_response drop constraint if exists api_response_source_endpoint_payload_sha_key;
