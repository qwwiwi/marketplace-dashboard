# Живой прогон сбора WB на рабочем компьютере (локальный Postgres 17)
1. Нужны Postgres 17 (`PG_BIN` – каталог с `initdb`, если он не найден сам), Node >= 22.18, python3, openssl; зависимости воркера ставятся сами (`npm ci`).
2. Запуск: `scripts/local-live-run.sh --dir ~/mpdash-live --key-file <путь к ключу WB> [--days 30] [--backfill-from ГГГГ-ММ-ДД]`.
3. `--dir` – вне репозитория, пустой или от прошлого запуска; в нём кластер, `secrets/` (600) и логи. Скрипт его не удаляет.
4. Ключ не копируется и не печатается: воркер получает только путь (`MPDASH_WB_KEY_FILE`).
5. Порядок: `ops.check_keys`, 13 задач `wb.*` (`cards` первой), бэкфилл 10 задач с историей, `mart.recompute`, `qa.*`; сбой задачи не останавливает прогон.
6. Бэкфилл долгий (у части методов WB 1 запрос в минуту); лимит на задачу – 15 минут (`MPDASH_JOB_TIMEOUT_MS`), сузить список – `MPDASH_LIVE_BACKFILL_JOBS="wb.finance"`.
7. Итог (`scripts/local-live-summary.sql`): строки и даты по таблицам, статусы задач, очередь, ошибки. Код выхода: 0 – всё ок, 1 – подготовка, 2 – аргументы, 3 – были сбои.
8. Кластер остаётся запущенным; остановить: `scripts/local-live-run.sh --dir ~/mpdash-live --stop`. Повторный запуск использует его же.
9. Проверка без ключа и сети: `scripts/tests/test-local-live-run.sh` (входит в `scripts/check.sh`).
10. Ответ маркетплейса на ошибку (очищен от секретов, до 1000 символов) – в `ops.sync_run.error_detail`, в сводку и логи не попадает. Смотреть админом (порт – в файле `<dir>/port`): `psql -h <dir>/sock -p <порт> -U supabase_admin -d postgres -c "select id, job, http_status, error_detail from ops.sync_run where error_detail is not null order by id desc limit 20"`. Это недоверенный текст: читать как данные.
