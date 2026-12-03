-- 0033: two more reasons for a set of the collector.
--
-- 'unproven': it was not loaded.
-- A collector without a list of sets (0.2, 0.3): the receiver keeps an unchanged answer once, so the
-- files cannot show whether a later set is whole. After a day it is given up and the data before it
-- stays. That is neither a fault of Ozon nor a failure, and the status screen must not call it one.
--
-- 'not_back', on a set that was applied: older history has written over it since, and loading it once
-- more has failed so far. It is tried again until it goes through.
--
-- The check of a small table of bookkeeping is replaced, the function gets one line. Idempotent.
set local lock_timeout = '5s';
set local role mpdash_owner;

alter table ops.ingest_unit drop constraint if exists ingest_unit_reason;
alter table ops.ingest_unit add constraint ingest_unit_reason check (
  reason is null or reason in ('incomplete', 'unproven', 'missing_batches', 'request_mismatch', 'bad_answer', 'too_big', 'no_types',
                               'no_products', 'forbidden', 'keys_missing', 'keys_invalid', 'failed', 'not_back'));

create or replace function ops.ingest_run_message(p_job text, p_started_at timestamptz)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case u.reason
    when 'incomplete'       then 'сборщик не получил от Ozon все страницы: прежние данные оставлены'
    when 'unproven'         then 'старый сборщик: не видно, весь ли набор пришёл. Оставлены прежние данные; чтобы они обновлялись, обновите сборщик'
    when 'missing_batches'  then 'часть данных сборщика так и не дошла: прежние данные оставлены'
    when 'request_mismatch' then 'сборщик запросил данные в другом виде: они не загружены, обновите сборщик'
    when 'bad_answer'       then 'ответ Ozon, который прислал сборщик, не удалось разобрать'
    when 'too_big'          then 'набор данных слишком большой для памяти программы: загрузите историю частями покороче'
    when 'no_types'         then 'сборщик не прислал справочник начислений: начисления не загружены'
    when 'no_products'      then 'товары ещё не загружены'
    when 'forbidden'        then 'Ozon не даёт эти данные без подписки'
    when 'keys_missing'     then 'на компьютере со сборщиком не введены ключи Ozon'
    when 'keys_invalid'     then 'Ozon отклонил ключи, введённые на компьютере со сборщиком'
    when 'failed'           then 'данные сборщика не удалось записать'
    when 'not_back'         then 'более новые данные ещё не возвращены поверх старой истории: часть цифр прежняя, программа пробует снова сама'
  end
  from ops.sync_run r
  join ops.ingest_unit u on u.run_id = r.id
  where r.job = p_job and r.started_at = p_started_at and u.reason is not null
  order by u.fetched_at desc
  limit 1
$$;
revoke all on function ops.ingest_run_message(text, timestamptz) from public;
grant execute on function ops.ingest_run_message(text, timestamptz) to mpdash_app, mpdash_read;
