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
| `0022` | `0022_orders_seller_price.sql` | заказы по предельной цене: `core.order_line.price_seller`, `price_with_disc`; в витринах `orders_sum_buyer`, `drr_buyer`, `orders_unpriced_qty` (заказы без предельной цены); только DDL: колонки nullable без `default`, история не переписывается (`NULL` у старых строк = «без предельной цены» / витрина не пересчитана); `lock_timeout` 5 с; `mart.period_compare` с тремя новыми колонками |
| `0023` | `0023_product_image.sql` | `core.product.image_url` – фото карточки; один раз – сброс курсора `wb.cards` для полной перезагрузки карточек |
| `0024` | `0024_buyouts_unpriced.sql` | в витринах `buyouts_unpriced_qty`, `returns_unpriced_qty` (выкупы и возвраты без цены покупателя, временный `finishedPrice` = 0); только DDL, старые выкупы отмечает `0030`; `lock_timeout` 5 с |
| `0025` | `0025_device_login_api_journal.sql` | вход CLI и агентов по ссылке и 6-значному коду (RFC 8628): `app.device_auth`, `app.device_attempt`, журнал `app.api_event` (хранится 90 дней), `app.api_key.kind`, `scope`, `owner_user_id`; функции `device_*` (EXECUTE у `mpdash_app`), `verify_access_token` (у `mpdash_read`), `log_api_event`, `purge_api_journal` (у `mpdash_sync`, ночная задача `ops.journal_cleanup`); `lock_timeout` 5 с, `statement_timeout` 30 с; только DDL |
| `0026` | `0026_mart_finance_null.sql` | нет финансового отчёта – не 0 ₽: в витринах удержания, «к перечислению» и `storage_unallocated` без `not null` и `default 0`; таблица `core.finance_day`; `mart.period_compare` даёт `payout`, только если он есть у каждого дня; `lock_timeout` 5 с |
| `0027` | `0027_ozon_funnel_relabel.sql` | строки воронки Ozon, записанные по позиции без Premium Plus (просмотры = заказанные штуки, корзина = выручка): штуки – в `orders`, `views` и `add_to_cart` – `null`; один `UPDATE` строк кабинета Ozon; выполняется один раз (узнаёт себя в журнале по имени файла – при переименовании править и его) |
| `0028` | `0028_finance_day_only.sql` | загрузка финансового отчёта за день – только `core.finance_day`: история не засевается, все дни до обновления неизвестны до повторной загрузки отчётов (`docs/deploy-shared.md`); у строк витрин за дни без `core.finance_day` удержания, «к перечислению», маржа – `null`; `mart.period_compare` даёт `payout` и `margin`, только если `core.finance_day` есть у каждого дня каждого кабинета; `UPDATE` строк витрин (воркер остановлен); данные меняются один раз, `lock_timeout` 5 с |
| `0029` | `0029_perf_indexes.sql` | `order_line_live_idx` по цене `0022`: новый индекс строится рядом с индексом `0020` и занимает его имя (чтение заказов не ждёт построения); два других индекса `0020` уже есть; применять как `0020` – `docs/deploy-shared.md` |
| `0030` | `0030_wb_buyouts_unknown.sql` | выкупы и возвраты WB, записанные до обновления, – без цены покупателя (там была цена продавца): `core.sale_event.amount_buyer` = `null`, в витринах суммы 0, счётчики `0024` равны количествам строки; Ozon не меняется; один раз; только блокировки строк – чтение не ждёт, 25 секунд на 1 млн выкупов и 1 млн строк витрины; `lock_timeout` 5 с |
| `0031` | `0031_ingest.sql` | `ops.ingest_unit`, `ops.ingest_batch` – данные Ozon от сборщика на компьютере продавца (`MPDASH_OZON_SOURCE=ingest`, [ozon-ingest.md](ozon-ingest.md)); функции `ops.ingest_run_message` (причина отказа словами) и `ops.ozon_ads_unknown` (дни, рекламу которых не покрывает ни один отчёт); только новые объекты, существующие таблицы не меняются |
| `0032` | `0032_seller_warehouse_stocks.sql` | `core.stock_snapshot.seller_warehouse`: остатки своих складов продавца (Ozon FBS) рядом со складами маркетплейса; колонка входит в первичный ключ (у своего склада может быть имя склада Ozon), индекс последнего снимка – по товару и виду склада; строки не переписываются, ключ и индекс строятся заново – применять через `deploy/shared/up.sh`; `lock_timeout` 5 с |
| `0033` | `0033_ingest_unproven.sql` | ещё две причины в `ops.ingest_unit` и `ops.ingest_run_message`: `unproven` – старый сборщик, полнота набора не доказана; `not_back` – более новый набор ещё не возвращён поверх опоздавшей истории; данные не меняются |
| `0034` | `0034_ozon_old_sku.sql` | продажи под старым SKU Ozon: `core.order_line.offer_id` (для строк без товара – из сохранённых ответов), `core.product.listed`, вид ссылки `ozon_sku_old` в `core.product_ref`; `ops.backfill_task.rev` и `retry_at` – очередь пересчёта витрин за дни привязанных строк. Строки привязывает ближайший прогон `ozon.products` (или отправлений), витрины воркер пересчитывает сам: после обновления ничего запускать не нужно |

Миграции `0001`–`0021` опубликованы: их имена и контрольные суммы закреплены в `apps/worker/test/upgrade-path.test.ts`; тот же тест сравнивает схему новой установки и обновлённой с `0021`. Номера миграций исходного продукта и их номера здесь – `scripts/upstream-migrations.json` (`docs/upstream-port.md`).

## Известные блокировки

- `0023`: `ADD CHECK` (`product_image_url_https`) проверяет все строки `core.product` под блокировкой `ACCESS EXCLUSIVE` до конца транзакции миграции – чтение и запись таблицы всё это время ждут. `deploy/shared/up.sh` при уже существующей базе останавливает `worker`, `api`, `mcp`, `web` до миграций. Применяя её другим путём (`worker migrate`, `deploy/scripts/migrate.sh`) на живой базе, сначала остановить сервисы.

## Повторное применение (`--reapply`)

`worker migrate --reapply` выполняет все файлы ещё раз на базе с новыми данными. Поэтому оператор, который меняет строки, выполняется один раз: миграция ищет своё имя файла в `ops.schema_migration` (`0023`, `0027`, `0028`, `0030`). При переименовании файла имя внутри него правится тоже. Проверка – `apps/worker/test/upgrade-data.test.ts`.

Следующий свободный номер: `0035`.
