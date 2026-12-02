# Миграции базы: номера

Файлы `db/migrations/NNNN_*.sql` применяются по порядку имён (`worker migrate`, `deploy/scripts/migrate.sh`), журнал `ops.schema_migration` ведётся по имени файла и sha256. Номер у каждой миграции свой, без пропусков: это проверяет `apps/worker/test/migrations.test.ts` (часть `scripts/check.sh`), вместе с этой таблицей и строкой о следующем свободном номере.

Правила:
- новая ветка берёт номер из строки «Следующий свободный номер» и сразу правит её и таблицу;
- содержимое миграции, которая уже есть в `main`, не меняется – только новая миграция поверх;
- при слиянии веток с одинаковыми номерами перенумеровывается та, что ещё не применялась нигде, кроме локальных тестовых баз, и правятся все ссылки на её номер.

| Номер | Файл | Назначение |
|---|---|---|
| `0001` | `0001_roles_schemas.sql` | роли, схемы `raw/core/mart/ops/app`, журнал миграций |
| `0002` | `0002_raw.sql` | слой `raw`: ответы API как есть |
| `0003` | `0003_core.sql` | слой `core`: общая модель WB и Ozon |
| `0004` | `0004_app.sql` | слой `app`: ручной ввод и доступ |
| `0005` | `0005_mart.sql` | слой `mart`: дневные витрины |
| `0006` | `0006_ops.sql` | слой `ops`: запуски, курсоры, бэкфилл, срок ключей |
| `0007` | `0007_access.sql` | права, RLS и политики ролей |
| `0008` | `0008_indexes_limits.sql` | индексы FK и фильтров, лимиты соединений |
| `0009` | `0009_auth_lookup_item_link.sql` | поиск ключа и пользователя, связка товаров |
| `0010` | `0010_mart_period_compare.sql` | `mart.period_compare`: период и предыдущий |
| `0011` | `0011_sync_run_error_code.sql` | `ops.sync_run.error` – только код из закрытого списка |
| `0012` | `0012_raw_dedup_account.sql` | ключ дедупликации `raw` с `account_id` |
| `0013` | `0013_mart_period_compare_coverage.sql` | покрытие себестоимости в `mart.period_compare` |
| `0014` | `0014_api_key_touch_key_status.sql` | `app.touch_api_key`, чтение `ops.key_status` для REST API |
| `0015` | `0015_review_untrusted.sql` | `core.review.text_untrusted` и комментарий колонки |
| `0016` | `0016_sync_run_error_detail.sql` | `ops.sync_run.error_detail`: очищенный ответ маркетплейса на ошибку |
| `0017` | `0017_mcp_access_token_hook.sql` | `app.mcp_access_token_hook`: `aud` MCP для OAuth-клиентов |
| `0018` | `0018_mcp_role_clients.sql` | роль `mpdash_mcp`, `app.mcp_client`, хук только для этих клиентов, `app.allowed_user.auth_user_id` |
| `0019` | `0019_login_nonce.sql` | `app.login_nonce` и `app.consume_login_nonce()`: одноразовость входа через Telegram (initData, ссылка бота); у `mpdash_app` только EXECUTE |
| `0020` | `0020_perf_indexes.sql` | индексы для медленных экранов: `ops.sync_run` (успешные запуски), `core.ad_stat_daily` (прямая статистика по датам), `core.order_line` («сегодня» вживую); обычный `CREATE INDEX` – применять только через `deploy/shared/up.sh` (останавливает писателей), вручную – после остановки всех писателей; в файле `lock_timeout 5s`, проверка `indisvalid` – `docs/deploy-shared.md` |
| `0021` | `0021_mcp_resource.sql` | `app.mcp_config` и `app.mcp_resource()`: адрес MCP (`aud` токенов) берётся из настройки установки, а не из SQL; строку пишет `deploy/shared/up.sh` |

Следующий свободный номер: `0022`.
