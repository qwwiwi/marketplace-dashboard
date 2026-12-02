-- 0011: ops.sync_run.error holds a code from a closed list, never free text.
-- Idempotent; written so that a full re-apply (MPDASH_MIGRATE_REAPPLY=1) of 0006 and 0008
-- before it still works: the column `error` and the 5 columns of ops.sync_status stay.
--
-- Why: mpdash_read (REST API, MCP) reads ops.sync_status.error. A regex over free text
-- (0006 ops.redact_error) misses a short key without a label or a password inside a DSN,
-- so the worker stores only a code from the list below plus allowed fields (HTTP status).
-- The user-facing message is built from the code (ops.sync_error_message). The worker
-- keeps the original exception, headers, response bodies and DSNs out of SQL and logs.
set local role mpdash_owner;

-- Text written before this migration is dropped: it may hold a secret the regex missed.
update ops.sync_run set error = 'legacy_redacted'
where error is not null
  and error not in ('auth_failed', 'key_expired', 'rate_limited', 'http_error', 'timeout',
                    'network', 'bad_response', 'db_error', 'cancelled', 'internal', 'legacy_redacted');

alter table ops.sync_run drop constraint if exists sync_run_error_code;
alter table ops.sync_run add constraint sync_run_error_code check (
  error is null or error in ('auth_failed', 'key_expired', 'rate_limited', 'http_error', 'timeout',
                             'network', 'bad_response', 'db_error', 'cancelled', 'internal', 'legacy_redacted'));

-- The only allowed detail: HTTP status of the marketplace answer, a number.
alter table ops.sync_run add column if not exists http_status smallint;
alter table ops.sync_run drop constraint if exists sync_run_http_status;
alter table ops.sync_run add constraint sync_run_http_status check (http_status between 100 and 599);

-- The regex redaction of 0006 is no longer needed: no free text reaches the column.
drop trigger if exists sync_run_redact_error on ops.sync_run;

-- Message for people, built only from the code and the status (never stored).
create or replace function ops.sync_error_message(p_code text, p_http_status smallint default null)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_code
    when 'auth_failed'     then 'маркетплейс отклонил ключ API'
    when 'key_expired'     then 'срок ключа API истёк'
    when 'rate_limited'    then 'маркетплейс ограничил частоту запросов'
    when 'http_error'      then 'маркетплейс ответил ошибкой'
    when 'timeout'         then 'маркетплейс не ответил вовремя'
    when 'network'         then 'нет соединения с маркетплейсом'
    when 'bad_response'    then 'ответ маркетплейса не удалось разобрать'
    when 'db_error'        then 'ошибка записи в базу'
    when 'cancelled'       then 'запуск прерван'
    when 'internal'        then 'внутренняя ошибка воркера'
    when 'legacy_redacted' then 'ошибка до перехода на коды, текст удалён'
  end
  || case when p_code is not null and p_http_status is not null then ' (HTTP ' || p_http_status || ')' else '' end
$$;
revoke all on function ops.sync_error_message(text, smallint) from public;
grant execute on function ops.sync_error_message(text, smallint) to mpdash_app, mpdash_read;

-- Readers: the status columns of 0008, the code and the HTTP status. Nothing else.
grant select (http_status) on ops.sync_run to mpdash_app, mpdash_read;
