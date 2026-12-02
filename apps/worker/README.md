# Воркер синхронизации – Wildberries, Ozon Seller, Ozon Performance

Node 22 (запуск TypeScript без сборки – встроенное снятие типов), `postgres` (postgres.js), `zod`. План – `docs/architecture.md`, разделы 2, 3; методы – `docs/apis/wildberries.md`, `docs/apis/ozon-seller.md`, `docs/apis/ozon-performance.md`.

## Команды

```
node src/main.ts run                                          # планировщик (МСК) + очередь бэкфилла
node src/main.ts job <имя> [--from Д --to Д | --days N] [--mode manual|hourly|nightly|backfill] [--period daily|weekly] [--full]
node src/main.ts backfill <wb|ozon|ozon_perf> <имя> --from Д [--to Д] [--run]  # окна в ops.backfill_task; --run – выполнить сразу
node src/main.ts migrate [--reapply]                          # db/migrations, тот же журнал, что у deploy/scripts/migrate.sh
node src/main.ts check-keys                                   # срок ключа WB из JWT -> ops.key_status
```

Задачи: `wb.orders`, `wb.sales`, `wb.order_feed`, `wb.stocks`, `wb.funnel`, `wb.ads`, `wb.ad_costs`, `wb.finance`, `wb.storage`, `wb.returns`, `wb.cards`, `wb.prices`, `wb.feedbacks` (сводная таблица `wildberries.md`, раздел 11); `ozon.postings_fbo`, `ozon.postings_fbs`, `ozon.stocks`, `ozon.analytics`, `ozon.finance`, `ozon.realization`, `ozon.products`, `ozon.prices`, `ozon.returns`, `ozon.reviews`, `ozon.key_expiry` (сводная таблица `ozon-seller.md`, раздел 9), `ozon_perf.ads` (кампании и статистика, `ozon-performance.md`, раздел 4); `mart.recompute`, `qa.wb_finance_week`, `qa.mart_gaps`, `qa.stocks_fresh`, `qa.key_expiry`, `ops.check_keys`, `ops.raw_cleanup`. Расписание – `config/schedule.json` (конфиг, не код).

## Окружение

| Переменная | По умолчанию |
|---|---|
| `MPDASH_DB_HOST`, `MPDASH_DB_PORT`, `MPDASH_DB_NAME`, `MPDASH_DB_USER` | `db`, `5432`, `postgres`, `mpdash_sync` |
| `MPDASH_DB_PASSWORD_FILE` | `/run/secrets/db-mpdash_sync.password` |
| `MPDASH_MIGRATE_DB_USER`, `MPDASH_MIGRATE_DB_PASSWORD_FILE` | `supabase_admin`, `/run/secrets/db-supabase_admin.password` |
| `MPDASH_WB_KEY_FILE` | `/run/secrets/wildberries-api.key` |
| `MPDASH_OZON_SELLER_ENV_FILE` | `/run/secrets/ozon-seller-api.env` (переменные `OZON_CLIENT_ID`, `OZON_API_KEY`) |
| `MPDASH_OZON_PERF_ENV_FILE` | `/run/secrets/ozon-performance-api.env` |
| `MPDASH_OZON_PERF_CLIENT_ID_VAR`, `MPDASH_OZON_PERF_CLIENT_SECRET_VAR` | `OZON_PERF_CLIENT_ID`, `OZON_PERF_CLIENT_SECRET` |
| `MPDASH_OZON_ACCOUNT_NAME` | `Ozon` (кабинет `core.account` создаётся при первой задаче Ozon) |
| `MPDASH_SCHEDULE_FILE`, `MPDASH_JOB_TIMEOUT_MS` | `config/schedule.json`, 15 минут |

Ключи Ozon читаются только при первом запросе к Ozon (запуск только WB их не трогает). Пароли и ключи – только из файлов-секретов, в логи и SQL не попадают. Логи – JSON-строки с закрытым набором полей (`src/log.ts`), ошибки – только код из списка `0011` и HTTP-статус. Ответ маркетплейса на ошибку (4xx, 5xx) воркер очищает от секретов (все уже прочитанные ключи: WB, `Client-Id` и `Api-Key` Ozon Seller, токен, `client_id` и `client_secret` Performance), режет до 1000 символов (`src/sources/error-detail.ts`) и пишет только в `ops.sync_run.error_detail` (миграция `0016`); роли `mpdash_app` и `mpdash_read` эту колонку не читают. Для `bad_response` там же – описание без значений ответа (`src/sources/schema-detail.ts`): пути полей с `[]` вместо индексов, код Zod, ожидаемый и пришедший тип, число неподходящих строк и номер первой; тело не JSON – только размер в байтах. Тело ответа 200, не дочитанное до таймаута запроса, – `timeout` с HTTP 200, не `bad_response`; детализация финансов WB (5.2) ждёт до 5 минут вместо 120 с.

## Что гарантирует код

- Белый список (метод, хост, путь) – только чтение (`src/sources/wb/endpoints.ts`, `src/sources/ozon/endpoints.ts`); любой другой запрос – исключение до лимитера и сети. У ключа Ozon Performance нет режима «только чтение»: его клиент отказывает любому пути вне списка до сети и даже до запроса токена (`test/ozon-http.test.ts`); маршрут токена есть только у отдельного клиента токена, `{uuid}` в пути принимает только UUID.
- Токен Performance – в памяти, обновляется за 60 с до `expires_in` и после 401 (один повтор); в `raw`, логи и `ops.sync_run` не попадает.
- Асинхронные отчёты Performance: строго одна задача в очереди Ozon (создать → опрос раз в 10 с → скачать → следующая), тайм-аут задачи 10 минут, по 10 кампаний, окна по 31 дню.
- Token bucket на группу методов по лимитам документации с запасом 20%; `X-Ratelimit-Remaining: 0` опустошает ведро; ретраи только 429/5xx/сеть, до 5 попыток, на 429 – `X-Ratelimit-Retry`.
- Страница = одна транзакция: сырой ответ + upsert `core` + курсор. Повтор с теми же данными – `rows_upserted = 0`.
- Витрины пересчитываются за диапазон дней в одной транзакции (удаление строк без источника + upsert изменившихся). Кабинеты WB и Ozon – отдельные строки `mart.account_day`, `mart.total_day` – их сумма.
- Реклама без двойного счёта (`docs/architecture.md` 2.6): `ad_spend` – из статистики (WB `fullstats`, Ozon Performance); строки журнала категории `advertising` не входят в `payout`; в `ad_spend` из журнала добавляется только продвижение Ozon, оплаченное начислениями (`source_type` `ozon_promo:…`). Списания Performance, если они видны в начислениях (`ozon_perf_dup:…`), второй раз не считаются.

## Допущения – проверить на первом живом прогоне

В `wildberries.md` не описано, сделано по публичному API WB (пометка `ASSUMED` в `src/sources/wb/schemas.ts`). Схемы принимают оба варианта обёртки, где это было возможно; падение схемы даёт `bad_response`, данные не пишутся.

1. Обёртки ответов: `sales-reports/list` и `detailed` – массив или `{data: [...]}`; `item-returns` – `{report: [...]}`; воронка – `{data: [...]}`; `promotion/count` – `{adverts: [{type, status, advert_list: [{advertId, changeTime}]}]}`; `v3/adverts` – `{adverts: [...]}`; `paid_storage` – `{data: {taskId}}`, статус `{data: {status}}` со значениями `done` / `canceled` / `purged`.
2. Тип документа возврата в детализации – `docTypeName = "Возврат"`; знак возврата – минус. `forPaySum` списка = сумма `forPay` продаж минус возвраты.
3. Разложение строки отчёта: `retailAmount` (продажа/возврат) + комиссия (остаток до `forPay`) + `acquiringFee` = `forPay`; отдельно логистика, штрафы, хранение, удержания, приёмка, доплаты. Поля `rebillLogisticCost`, `cashback*`, `sellerPromo*`, `loyalty*` в журнал пока не идут.
4. Журнал финансов строится из **ежедневных** отчётов (`period=daily`, ночью 14 дней и бэкфилл по месяцам с 29.01.2024); недельные (`weekly`, по понедельникам) – только список для сверки, чтобы одна операция не считалась дважды. Если ежедневные отчёты за 2024 год WB не отдаёт – бэкфилл финансов придётся запускать с `--period weekly` и сверку – по `reportId`.
5. Форматы дат в теле: `selectedPeriod {start, end}` воронки и `dateFrom/dateTo` финансов – `YYYY-MM-DD`; `fullstats` и `upd` – `YYYY-MM-DD`; отзывы – Unix-время. Лента заказов – исключение: `selectedPeriod` там дата и время с поясом (`wildberries.md`, раздел 3; даты без времени – HTTP 400).
6. Префикс `saleID`: `S` – продажа, остальное – возврат (как в `wildberries.md`, раздел 2).
7. Реклама, оплаченная из выплаты, приходит в детализации удержанием (`deduction`) с `bonusTypeName`, содержащим «продвижени» или «реклам», – такие строки идут в категорию `advertising` (не в `payout`, расход уже есть в статистике рекламы). Точное название проверить на живых данных.
8. Отчёты платного хранения и возвратов (`paid_storage`, `item-returns`) хранятся только в `raw`: деньги хранения уже есть в детализации (`paidStorage`), возвраты – в продажах.

## Допущения Ozon – проверить на первом живом прогоне

Методы и поля сверены по копиям официальной спецификации (`ozon-seller.md`, `ozon-performance.md`, «Статус проверки», 28.11.2026); docs.ozon.ru напрямую не открывался. Пометка `ASSUMED` – в `src/sources/ozon/schemas.ts`, `src/jobs/ozon.ts`, `src/jobs/ozon-perf.ts`. Схемы принимают ответ и в обёртке `{"result": ...}`, и без неё; падение схемы даёт `bad_response`, данные не пишутся. Неполная загрузка (ответ говорит «есть ещё», а курсор пустой или не сдвинулся, лимит 1000 страниц, квота Performance, файл отчёта на неразрешённом хосте) – статус `partial`, не `ok`.

1. Отправления `/v3/posting/fbo/list`, `/v4/posting/fbs/list`: тело `filter.since` / `filter.to` (ISO, границы суток – МСК), `limit` 100, `cursor`, `sort_dir = ASC`, `with.analytics_data`, `with.financial_data`; ответ `postings[]`, `cursor`, `has_next`. Короткая страница с `has_next = true` не останавливает загрузку. `customer` и `addressee` (имя, телефон, адрес покупателя) вырезаются до записи в `raw`. Статус `cancelled` → отменён, `delivered` → доставлен, остальные → заказан. Ключ строки – `posting_number:sku`.
2. Остатки `/v1/analytics/stocks`: тело `{skus: [до 100]}`, ответ `items[]` с `sku`, `warehouse_name` (иначе `cluster_name`), `available_stock_count`, `return_from_customer_stock_count`.
3. `/v1/analytics/data`: метрики `hits_view`, `hits_tocart`, `ordered_units`, `revenue`, `dimension = [sku, day]`, `limit` 1000, `offset`. Без Premium Plus Ozon отдаёт только `revenue` и `ordered_units` (`ozon-seller.md` 2) – запрос с `hits_*` нужно проверить своим ключом; при отказе оставить две метрики.
4. Начисления `/v1/finance/accrual/by-day` (`ozon-seller.md` 4.1): тело `{date, last_id}`; ответ `accruals[]`, `last_id` (пустой – конец). Начисление: `accrual_id`, `unit_number`, `accrued_category` (`POSTING`, `ITEM`, `NON_ITEM`, `CONTAINER_FEES`), `total_amount {amount, currency}` и блок категории. Строки журнала: `posting.products[].commission.sale_amount` (выручка, знак как пришёл) и `sale_commission` (знак против продажи), `posting.delivery.services[]`, `item_fees.fees[].fees[]`, `non_item_fee`, `container_fees.fees[]` – по `type_id` из `/v1/finance/accrual/types` (`accrual_types[]`). Форма `accrued` (число, строка или `{amount, currency}`) не подтверждена – принимаются все. Не объяснённый компонентами остаток `total_amount` – строка `other` / `unmapped:<категория>`, так что журнал всегда равен сумме `total_amount`. Валюта не RUB → `bad_response`; без валюты – считаем RUB. Ключ строки – `oza:день:accrual_id:вид:type_id:sku`, от порядка ответа не зависит. День пишется целиком в одной транзакции; строки дня, пропавшие из ответа, обнуляются (роль воркера не удаляет в `core`). `/v1/finance/accrual/postings` пока не вызывается: пересечение с `by-day` не известно.
5. Категория журнала – по подтверждённому `type_id` (`OZON_AD_TYPE_IDS`, пока пусто), затем по названию типа (`classifyAccrual`). Сверить со списком типов живого кабинета и заполнить `OZON_AD_TYPE_IDS`.
6. Правило рекламы: «Оплата за заказ» → `advertising` + `ozon_cpo:` (в `ad_spend` только в день без статистики CPO Performance того же кабинета); «продвижение», «реклама» → `advertising` + `ozon_promo:` (всегда в `ad_spend`); «Performance», «трафарет», «оплата за клик», «рекламная кампания» → `advertising` + `ozon_perf_dup:` (не в `ad_spend`); вся реклама – вне `payout` (`docs/architecture.md` 2.6). Если начисление CPO приходит на день позже статистики, правило по дню его не поймает – проверить на сверке закрытой недели, цифры – там же.
7. Выкупы Ozon – из положительных строк `sale` начислений с отправлением (`event_at` – начало дня по МСК). Возвраты – из `/v1/returns/list`: фильтр `visual_status_change_moment`, `limit` 500, `last_id` – `id` последнего возврата; тип с `cancel` пропускается; сумма – минус |цена| × количество при любом знаке цены.
8. Отчёты о реализации (`ozon-seller.md` 4.2): `/v1/report/finance/realization/list` с `{from, to}` месяца (формат дат `YYYY-MM-DD` – ASSUMED) → `reports[].number`; для каждого номера `/number/create {number}` → `code`; `/v1/report/info {code}` → `status`, `file`. Файл скачивается без ключей, только `https`, только с хоста из `MPDASH_OZON_REPORT_FILE_HOSTS` (через запятую), не больше 50 МБ; содержимое (base64, sha256, размер, тип) – в `raw` (`ozon-report-file:realization`), ссылка в `raw` – без query. Хост ссылок в документации не назван: взять его из поля `file` ответа `/v1/report/info` на своём ключе; пока он не задан, задача пишет ответ и заканчивается `partial`. Колонки файла и ежемесячная сверка с начислениями – после живого прогона.
9. Товары: `/v3/product/list` (`filter.visibility = ALL`, `last_id`, `limit` 1000; конец – пустая страница или пустой `last_id`); `/v3/product/info/list`. Цены `/v5/product/info/prices`: `cursor`, `limit` 1000; `price.old_price` (если больше 0) → цена до скидки.
10. Отзывы `/v2/review/list` (`/v1` устаревает): тело `limit` 100, `last_id`, `sort_dir = DESC`, `filters {published_from, published_to, status = ALL}`; каждая запись ещё раз проверяется по обеим границам окна МСК. Нужна подписка «Управление отзывами» или Premium Pro; ответ 403 → `skipped` (код ответа без подписки не подтверждён). Текст отзыва – недоверенный: `core.review.text_untrusted = true` и комментарий колонки (миграция 0015).
11. `/v1/roles`: поле `expires_at` (ISO). Время без пояса в ответах Ozon считается московским. `ozon.key_expiry` считает строку только при смене срока.
12. Performance, токен: `POST /api/client/token` с JSON `client_id`, `client_secret`, `grant_type = client_credentials`; без `expires_in` токен живёт 30 минут. После 401 запрос не повторяется, токен сбрасывается до следующего запроса.
13. Performance, кампании: `GET /api/client/campaign?page=&pageSize=100` по всем страницам (максимум `pageSize` не подтверждён). Статусы – по точным значениям `CAMPAIGN_STATE_*`, неизвестный – `other`.
14. Performance, статистика: `POST /api/client/statistics/json` (до 10 кампаний, `dateFrom`, `dateTo`, `groupBy = DATE`) → `UUID` (схема принимает только UUID); опрос `GET /api/client/statistics/{UUID}`; отчёт `GET /api/client/statistics/report?UUID=…` → JSON `{"<id кампании>": {"report": {"rows": [...]}}}` (схема JSON-варианта не описана). В `ops.sync_cursor` (`ozon_perf.ads`) – планы запусков отдельно для бэкфилла и обычных запусков (окна × пачки, номер первой незаписанной), одно общее задание в очереди Ozon (UUID сразу после создания) и расход квоты; следующий запуск сначала дожидается задания, потом продолжает свой план. Создание задания на 5xx не повторяется (повтор мог бы поставить второе задание). Квота: 2000 выгрузок за 24 часа и не больше «активные кампании × 240», каждая кампания запроса – одна выгрузка, запас 20%.
15. Лимиты: Seller – 1 запрос в секунду на метод (`analytics/data` – 1 в минуту), Performance – 1 запрос в секунду; запас 20% – в token bucket. Повторы Ozon – только 429 и 5xx, не больше 3 попыток, ожидание `Retry-After`; сетевая ошибка и 401 не повторяются.
16. Ключи: в `ozon-seller-api.env` – `OZON_CLIENT_ID`, `OZON_API_KEY`; `OZON_CLIENT_ID` – ещё и ключ кабинета Ozon в `core.account.external_id`. Имена переменных в `ozon-performance-api.env` – `OZON_PERF_CLIENT_ID`, `OZON_PERF_CLIENT_SECRET`.
17. Бэкфилл: пересчёт витрин за даты окна ждёт, пока все окна данных за эти даты в `ops.backfill_task` станут `done`.

## Тесты

`npm test` – Vitest; интеграционные тесты поднимают временный кластер Postgres 17 из локальных бинарников (как `deploy/tests/test-db-local.sh`), применяют все миграции и ходят ролью `mpdash_sync` с настоящими правами и RLS. Ответы WB и Ozon – записанные фикстуры `test/fixtures/wb/*.json`, `test/fixtures/ozon/*.json` (синтетические, по полям документации; живых ключей нет). `test/ozon-http.test.ts` – белые списки Seller и Performance (отказ до сети), токен; `test/http-freeze.test.ts` – отправляется ровно проверенный запрос (WB и Ozon), белые списки неизменяемы; `test/ozon-retry.test.ts` – повторы Ozon только 429/5xx; `test/ozon-sync.test.ts` – все задачи Ozon, повтор окна → `rows_upserted = 0`, правило рекламы, `mart.total_day` = WB + Ozon.
