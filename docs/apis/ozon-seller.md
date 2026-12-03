# Ozon Seller API – методы чтения для полной выгрузки

Справочник для воркера синхронизации (см. `docs/architecture.md`, раздел 3). Только методы чтения. Хост `https://api-seller.ozon.ru`, все методы – `POST`, заголовки `Client-Id` и `Api-Key` (ключ – роль «Admin read only»).

## Статус проверки (28.11.2026)

Сайт docs.ozon.ru закрыт антиботом, ссылки на разделы ниже построены по `operationId` и роботом не открывались. Факты сверены по копиям официальной спецификации:

- **[спец]** – копия `https://docs.ozon.ru/api/seller/swagger.json` от 18.10.2026: [MissiaL/ozon-api@2f24018](https://github.com/MissiaL/ozon-api/blob/2f240188c7a6fec4d4c185eb2b6bc935c2c7983b/references/ozon-seller-openapi.json) (SHA-256 исходного файла по данным копии – `ef61016684019c711e701955c34b2640695f2fdfd0adcf6eb079a6897edf7ab1`);
- **[спец 26.11]** – типы, сгенерированные из снимка от 26.11.2026: [artefactby/ozon-seller-api@dd694db](https://github.com/artefactby/ozon-seller-api/blob/dd694db48b77ca799d559a6361f1c6d1d8b1284a/src/generated/types.ts). По методам этого файла схемы между 16.10 и 26.11 менялись только там, где это указано. Числовые ограничения массивов и `limit` (`maximum`, `maxItems`) в типах не сохраняются – они по [спец] от 18.10;
- **[канал N]** – `https://t.me/OzonSellerAPI/N`;
- **[не проверено]** – в спецификации этого нет; **[вывод]** – наше решение.

Обе копии – сторонние. Перед релизом по возможности сверить с docs.ozon.ru в браузере.

## 0. Общее

- **Лимиты:** не больше 50 запросов в секунду с одного Client ID на все методы; свой лимит метода указан в его описании. Заголовки ответа: `Ratelimit-Remaining`, `Retry-After` (при `429`). За массу одинаковых или ошибочных запросов доступ могут ограничить без предупреждения [спец] ([Лимиты](https://docs.ozon.ru/api/seller/#tag/Limits), [Порядок работы](https://docs.ozon.ru/api/seller/#tag/Process); [канал 702]). **[вывод]** Держим не больше 1 запроса в секунду на метод, при `429` ждём `Retry-After`.
- **Роль ключа.** Спецификация не перечисляет, какие методы доступны какой роли. Список методов своего ключа отдаёт [`/v1/roles`](https://docs.ozon.ru/api/seller/#operation/AccessAPI_RolesByToken) (`roles[].methods`); без роли – ошибка `Api-Key is missing a required role for a method` [спец]. Доступность каждого метода ниже для «Admin read only» – **[не проверено]** до вызова `/v1/roles` ключом продавца.
- **Подписки.** Ограничения по подписке указаны у `/v1/analytics/data`, методов отзывов и `/v1/finance/realization/by-day`. У остальных методов этого файла упоминания подписки нет [спец] (вывод по отсутствию).
- **Срок жизни ключей.** 3 месяца; дата – в `expires_at` метода `/v1/roles` [спец] ([Авторизация](https://docs.ozon.ru/api/seller/#tag/Auth); [канал 728]). **[вывод]** Воркер раз в сутки читает `/v1/roles`, предупреждение за 14 дней.
- **TLS.** Ozon переводит сертификаты API на Harica [канал 662]. **[вывод]** Актуальный `ca-certificates` в образе.
- **Изменения API** выходят почти еженедельно. **[вывод]** Zod с допуском лишних полей; падение схемы – ошибка задачи.

## 1. Отправления (заказы)

### `POST /v3/posting/fbo/list` – [док](https://docs.ozon.ru/api/seller/#operation/PostingFboList)

- Запрос: `filter` (`since`, `to` – date-time; `statuses[]`; `posting_numbers[]`, `order_numbers[]` до 1000), `limit` 1–100, `cursor`, `sort_dir` (`ASC`/`DESC`), `translit`, `with` (`analytics_data`, `financial_data`, `legal_info`) [спец].
- Ответ: `postings[]`, `cursor`, `has_next`. В отправлении: `posting_number`, `order_id`, `order_number`, `status`, `substatus`, `created_at`, `in_process_at`, `cancellation`, `cancel_reason_id`, `products[]` (`sku`, `offer_id`, `name`, `quantity`, `price.amount` – строка, `price.currency`, `is_marketplace_buyout`), `analytics_data` (`warehouse_id`, `warehouse_name`, `city`, …), `financial_data` (`cluster_from`, `cluster_to`, `products[]`: `product_id` – это SKU, `price`, `old_price`, `payout`, `commission.amount/percent/currency`, `actions`, `total_discount_value/percent`) [спец]. С 23.11 – `is_extra_packed`, `is_sealed` [спец 26.11; канал 737].
- Максимальный период – 1 год, иначе `PERIOD_IS_TOO_LONG` [спец]. Пагинация – курсор. Даты получения («доставлен») среди полей ответа нет [спец].
- По какой дате работают `since`/`to` и глубина истории – **[не проверено]** (в спецификации не сказано).

### `POST /v2/posting/fbo/get` – [док](https://docs.ozon.ru/api/seller/#operation/PostingAPI_GetFboPosting)

- Запрос: `posting_number` (обязателен), `with`. Ответ `result`: те же сущности, но другие имена комиссии (`financial_data.products[].commission_amount`, `commission_percent`, `customer_price`), `products[].price` – строка, есть `fact_delivery_date` (дата передачи в доставку) [спец].

### `POST /v4/posting/fbs/list` – [док](https://docs.ozon.ru/api/seller/#operation/PostingFbsList)

- Запрос: `filter` (обязателен; `since`, `to` обязательны; `statuses[]`, `warehouse_ids[]`, `delivery_method_ids[]`, `provider_ids[]`, `order_id`, `last_changed_status_date.from/to`, `integration_type_flow[]`), `limit` 1–100 (обязателен), `cursor`, `sort_dir`, `with` (`analytics_data`, `barcodes`, `financial_data`, `legal_info`) [спец].
- Ответ: `postings[]`, `cursor`, `has_next`. Поля: `posting_number`, `status`, `substatus`, `in_process_at`, `shipment_date`, `delivering_date`, `products[]` (`sku`, `offer_id`, `quantity`, `price.amount/currency`), `financial_data.products[]` (как в FBO плюс `quantity`, `customer_price`), `delivery_method`, `cancellation` [спец]. С 17.11 – `products[].sealing_allowed` [спец 26.11].
- Период – не больше года [спец]. Глубина истории – **[не проверено]**.
- В ответе есть персональные данные покупателя (`customer`: имя, телефон, адрес; `addressee`). **[вывод]** Вырезаем их до записи в `raw`.

`/v2/posting/fbo/list`, `/v3/posting/fbs/list` отключены 31.08.2026 [канал 666].

**[вывод] Как тянем:** раз в час – окно «3 дня»; ночью – «30 дней». Для FBS ночью дополнительно фильтр `last_changed_status_date`. Upsert по `posting_number` + `sku`. Бэкфилл – окнами по 1 месяцу.

## 2. Аналитика – `POST /v1/analytics/data` – [док](https://docs.ozon.ru/api/seller/#operation/AnalyticsAPI_AnalyticsGetData)

- Запрос (обязательны): `date_from`, `date_to`, `dimension[]`, `metrics[]` (до 14), `limit` 1–1000. Необязательны: `offset`, `filters[]` (`key`, `op`, `value`), `sort[]` [спец].
- Ответ: `result.data[]` (`dimensions[]`: `id`, `name`; `metrics[]` – числа в порядке запроса), `result.totals[]`, `timestamp` [спец].
- **Без Premium Plus:** метрики только `revenue`, `ordered_units`; группировки `unknownDimension`, `sku`, `spu`, `day`, `week`, `month`; данные за последние 3 месяца; 50 запросов в сутки (добавлено 16.09.2026) [спец; канал 697].
- Только с Premium Plus: `hits_view*`, `hits_tocart*`, `session_view*`, `conv_tocart*`, `returns`, `cancellations`, `delivered_units`, `position_category`; группировки `year`, `category1`, `category2`, `brand`, `modelID`, `descriptionType` [спец].
- Лимит: 1 раз в минуту [спец]. Отключён ли он для Premium Plus / Pro – формулировка неоднозначна, считаем, что действует всегда **[вывод]**.
- Без ограничений по данным – с Premium Plus или Premium Pro [спец]; какие метрики даёт именно Pro, отдельно не расписано.
- **[вывод] Как тянем:** раз в сутки вчера и 7 дней назад, `dimension = [sku, day]`, `metrics = [revenue, ordered_units]`; пауза между страницами 61 с. Воронки (показы, корзина) из этого метода без подписки нет.

## 3. Остатки

### `POST /v1/analytics/stocks` – [док](https://docs.ozon.ru/api/seller/#operation/AnalyticsAPI_AnalyticsStocks)

- Запрос: `skus[]` (обязателен, до 100); фильтры `cluster_ids` **или** `macrolocal_cluster_ids`, `warehouse_ids`, `item_tags`, `turnover_grades`, `placement_zone`, `unmarked_stocks_only` [спец]. Пагинации нет.
- Ответ `items[]`: `sku`, `offer_id`, `name`, `warehouse_id`, `warehouse_name`, `cluster_id`, `cluster_name`, `available_stock_count`, `valid_stock_count`, `requested_stock_count`, `transit_stock_count`, `return_from_customer_stock_count`, `stock_defect_stock_count`, `other_stock_count`, `excess_stock_count`, `expiring_stock_count`, `inbound_replenishment`, `outbound_pending_delivery`, `ads`, `idc`, `days_without_sales`, `turnover_grade` и др. [спец]. Полей `present`/`reserved` нет.
- Остатки FBO в реальном времени с 17.08.2026 [спец; канал 668]. Истории нет – только текущее состояние (вывод: в запросе нет дат).
- **[вывод]** Основной метод FBO, раз в час, пачками по 100 SKU из списка товаров.

### `POST /v4/product/info/stocks` – [док](https://docs.ozon.ru/api/seller/#operation/ProductAPI_GetProductInfoStocks)

- Запрос: `filter` (обязателен; `offer_id[]`, `product_id[]`, `visibility`, `with_quant`), `limit` 1–1000 (обязателен), `cursor` [спец].
- Ответ: `items[]` (`product_id`, `offer_id`, `stocks[]`: `type` – `fbo`/`fbs`/`rfbs`/`fbp`, `sku`, `present`, `reserved`, `shipment_type`, `warehouse_ids`), `cursor`, `total`, `total_items`. `total` отключат 07.12.2026 [спец 26.11; канал 736, 737].

### `POST /v2/product/info/stocks-by-warehouse/fbs` – [док](https://docs.ozon.ru/api/seller/#operation/ProductAPI_GetProductInfoStocksByWarehouseFbsV2)

- Запрос: `limit` (обязателен, до 1000), `cursor`, один из `sku[]` / `offer_id[]` (до 1000) [спец].
- Ответ: `products[]` (`sku`, `offer_id`, `product_id`, `warehouse_id`, `warehouse_name`, `present`, `reserved`, `free_stock`), `cursor`, `has_next` [спец]. `/v1/...` отключён 07.04.2026 [канал 634].

## 4. Финансы

### 4.1 Начисления (бета-методы)

`/v3/finance/transaction/list` и `/totals` отключены 08.09.2026 [канал 667, 684].

- **`POST /v1/finance/accrual/by-day`** – [док](https://docs.ozon.ru/api/seller/#operation/GetFinanceAccrualByDay). Запрос: `date` (самая ранняя – 01.01.2022), `last_id` (оба обязательны; в первом запросе `last_id` пустой; вместе с `last_id` передаётся та же `date`, иначе `400`; `last_id` живёт 15 минут). Параметра `limit` нет. Ответ: `last_id` (пустой – данных больше нет), `accruals[]`: `accrual_id`, `date`, `unit_number` (номер отправления, рекламного договора и т. п.), `accrued_category` (`POSTING`, `ITEM`, `NON_ITEM`, `CONTAINER_FEES`), `total_amount` (`amount` – строка, `currency`), и блок по категории: `posting` (`delivery_schema`, `products[]`: `sku`, `quantity`, `commission.*` – `sale_amount`, `sale_commission`, `commission`, `bonus`, `coinvestment`, `sale_price`, `seller_price` (в настоящих ответах `commission` – всё, что Ozon удержал, со знаком, а `sale_commission` бывает `null` или только частью; разбор – `apps/worker/README.md`); `delivery.services[]`: `type_id`, `accrued`; в настоящих ответах блок `delivery` – `total_accrued`, `services[]` – стоит у каждого товара, в `posting.products[]`), `item_fees.fees[]` (`sku`, `quantity`, `fees[]`: `type_id`, `accrued`), `non_item_fee` (`type_id`, `accrued`), `container_fees.fees[]` [спец; `quantity` – спец 26.11]. Состав за недавнюю дату может меняться [спец 26.11].
- **`POST /v1/finance/accrual/postings`** – [док](https://docs.ozon.ru/api/seller/#operation/GetFinanceAccrualPostings). Запрос: `posting_numbers[]` 1–200. Ответ: `posting_accruals[]` (`posting_number`, `accruals[]`: `accrual_date`, `type_id`, `sku`, `quantity`, `seller_price`, `accrued`) [спец].
- **Полный список начислений получается только двумя методами вместе** (`by-day` + `postings`) [спец 26.11; канал 738].
- **`POST /v1/finance/accrual/types`** – [док](https://docs.ozon.ru/api/seller/#operation/GetFinanceAccrualTypes). Без параметров. Ответ: `accrual_types[]` (`id`, `name`, `description`) [спец].
- Свои лимиты не указаны (общий – 50 запросов в секунду). Как именно делятся строки между `by-day` и `postings` (есть ли пересечение) и уникальность `accrual_id` – **[не проверено]**.
- **[вывод] Как тянем:** ночью `by-day` за каждый из последних 14 дней до пустого `last_id`; затем `postings` пачками по 200 для отправлений за это окно; `types` раз в неделю. До записи в `core.finance_line` – сверка на реальной неделе, чтобы не задвоить суммы; ключ строки выбираем после неё. Бэкфилл по дням, не раньше 01.01.2022.

### 4.2 Отчёты о реализации

Новый порядок (бета, с 17.11.2026) [спец 26.11; канал 731, 732]:

1. `POST /v1/report/finance/realization/list` – [док](https://docs.ozon.ru/api/seller/#operation/ReportFinanceRealizationList). Запрос: `from`, `to` (обязательны, период до 31 дня). Ответ: `reports[]` (`number`, `from`, `to`). Отчёты доступны с настоящего времени по сентябрь 2023 года включительно.
2. `POST /v1/report/finance/realization/number/create` – [док](https://docs.ozon.ru/api/seller/#operation/CreateFinanceRealizationNumberReport) – или `.../number/posting/create` (позаказный) – [док](https://docs.ozon.ru/api/seller/#operation/CreateFinanceRealizationNumberPostingReport). Запрос: `number`. Ответ: `code`.
3. `POST /v1/report/info` с `code` → `status`, ссылка `file`; типы отчёта – `FINANCE_REALIZATION_NUMBER`, `FINANCE_REALIZATION_NUMBER_POSTING`.

- **Отключат 17.01.2027:** `/v2/finance/realization`, `/v1/finance/realization/posting`, `/v1/report/realization/posting/create` [спец 26.11].
- `/v1/finance/realization/by-day` – только Premium Plus / Premium Pro, не глубже 32 дней [спец]. Не используем.
- Колонки файла нового отчёта – **[не проверено]**.
- **[вывод]** Раз в месяц после закрытия периода, сверка с начислениями. Сразу делаем по новому порядку.

### 4.3 Прочие финансовые методы

`/v1/finance/products/buyout`, `/v1/finance/document-b2b-sales` (+ `/json`) существуют [спец] – в v1 не используем [вывод].

## 5. Товары и цены

- **`POST /v3/product/list`** – [док](https://docs.ozon.ru/api/seller/#operation/ProductAPI_GetProductList). Запрос: `filter` (`offer_id`, `product_id`, `skus` – одна группа, до 1000; `visibility`), `limit` 1–1000, `last_id`. Ответ: `result.items[]` (`product_id`, `offer_id`, `sku`, `archived`, `has_fbo_stocks`, `has_fbs_stocks`, `is_discounted`, `quants`), `result.last_id`, `result.total`, `result.total_items`; `total` отключат 07.12.2026 [спец; спец 26.11; канал 737].
- **`POST /v3/product/info/list`** – [док](https://docs.ozon.ru/api/seller/#operation/ProductAPI_GetProductInfoList). Запрос: `offer_id[]`, `product_id[]`, `sku[]` – суммарно до 1000. Ответ `items[]`: `id` (= `product_id`), `sku`, `offer_id`, `name`, `barcodes`, `price`, `old_price`, `min_price`, `declared_price`, `currency_code`, `commissions`, `statuses`, `stocks`, `images`, `primary_image`, `is_archived`, `created_at`, `updated_at` и др. [спец]. Пагинации нет.
- **`POST /v5/product/info/prices`** – [док](https://docs.ozon.ru/api/seller/#operation/ProductAPI_GetProductInfoPrices). Запрос: `filter` (обязателен; `offer_id`, `product_id` до 1000, `visibility`; с 17.11 – `price_index_country`: `RU`/`KZ`, в ответе – `price_indexes.competitor_index_data`), `limit` 1–1000 (обязателен), `cursor`. Ответ: `items[]` (`product_id`, `offer_id`, `price` – `price`, `old_price`, `marketing_seller_price`, `min_price`, `net_price`, `vat`, `currency_code`…; `commissions`, `marketing_actions`, `price_indexes`, `acquiring`, `volume_weight`), `cursor`, `total`, `total_items`. Поля `sku` в ответе нет. Истории цен в API нет (только в кабинете) [спец; спец 26.11].
- **[вывод]** Ночной снимок; связь `sku` ↔ `product_id` ↔ `offer_id` → `core.product_ref`; `offer_id` сопоставляем с `vendorCode` WB.

## 6. Возвраты – `POST /v1/returns/list` – [док](https://docs.ozon.ru/api/seller/#operation/returnsList)

- Запрос: `limit` (обязателен, до 500), `last_id` (ID последнего загруженного возврата), `filter`: только **один** из периодов `logistic_return_date`, `storage_tariffication_start_date`, `visual_status_change_moment` (`time_from`, `time_to`); также `posting_numbers[]` (до 50), `return_schema` (`FBS`/`FBO`), `order_id`, `offer_id`, `visual_status_name`, `warehouse_id` и др. [спец].
- Ответ: `has_next`, `returns[]`: `id`, `type`, `schema`, `order_id`, `order_number`, `posting_number`, `return_reason_name`, `product` (`sku`, `offer_id`, `quantity`, `price`, `commission`…), `logistic`, `storage`, `visual` (`status`, `change_moment`), `compensation_status`, `courier_delivery` [спец; канал 710].
- Максимальный период и глубина – **[не проверено]** (не указаны).
- `/v2/returns/rfbs/*` – управление возвратами, **не вызываем**.
- **[вывод]** Ночью: `visual_status_change_moment` за 14 дней; upsert по `id`.

## 7. Отзывы – `POST /v2/review/list` – [док](https://docs.ozon.ru/api/seller/#operation/ReviewListV2)

- `/v1/review/list` устаревает, замена – `/v2/review/list`; дата отключения не названа [спец].
- **Только с подпиской «Управление отзывами» или Premium Pro**; без неё – `not available with existing subscription` [спец].
- Запрос: `limit` 20–100 (обязателен), `last_id`, `sort_dir`, `filters` (`published_from`, `published_to`, `skus` до 1000, `status` – `ALL`/`NEW`/`VIEWED`/`PROCESSED`, `order_status`) [спец].
- Ответ: `reviews[]` (`id`, `sku`, `rating`, `text`, `published_at`, `status`, `order_status`, `comments_amount`, `photos_amount`, `videos_amount`, `is_rating_participant`), `has_next`, `last_id` [спец].
- Создание и удаление комментариев, смена статуса – запись, **не вызываем**.
- **[вывод]** Ночью; нет подписки – задача `skipped`, не `error`.

## 8. Служебное

- **`POST /v1/roles`** – [док](https://docs.ozon.ru/api/seller/#operation/AccessAPI_RolesByToken). Без параметров. Ответ: `expires_at`, `roles[]` (`name`, `methods[]`) [спец].
- Отчёты (только разовая сверка бэкфилла [вывод]):
  - [`/v1/report/postings/create`](https://docs.ozon.ru/api/seller/#operation/ReportAPI_CreateCompanyPostingsReport): `filter.processed_at_from`, `processed_at_to`, `delivery_schema` (`fbo` или `fbs`) обязательны; ответ `result.code`, получить отчёт можно 3 дня [спец];
  - [`/v1/report/products/create`](https://docs.ozon.ru/api/seller/#operation/ReportAPI_CreateCompanyProductsReport): фильтры `offer_id`, `sku`, `search`, `visibility`; ответ `result.code` [спец];
  - [`/v1/report/info`](https://docs.ozon.ru/api/seller/#operation/ReportAPI_ReportInfo): `code` → `status` (`waiting`, `processing`, `success`, `failed`), `file`, `expires_at` [спец]. В описании `file` – XLSX, в примерах – `.csv`: формат проверять по ответу;
  - [`/v1/report/list`](https://docs.ozon.ru/api/seller/#operation/ReportAPI_ReportList): `page`, `page_size` (до 1000) обязательны [спец].
  - Максимальный период отчёта об отправлениях – **[не проверено]**.

## 9. Сводка для расписания [вывод]

| Задача | Метод | Частота | Лимит метода / период / пагинация | Подписка |
|---|---|---|---|---|
| ozon.postings_fbo | /v3/posting/fbo/list | каждый час (3 дня), ночью 30 дней | общий; ≤ 1 года; cursor, limit ≤ 100 | не указана |
| ozon.postings_fbs | /v4/posting/fbs/list | каждый час (3 дня), ночью 30 дней | общий; ≤ 1 года; cursor, limit ≤ 100 | не указана |
| ozon.stocks | /v1/analytics/stocks | каждый час | общий; текущие; до 100 SKU на запрос | не указана |
| ozon.stocks_fbs | /v2/product/info/stocks-by-warehouse/fbs | каждый час | общий; текущие; cursor, до 1000 SKU и строк на запрос | не указана |
| ozon.analytics | /v1/analytics/data | ночью (вчера, 7 дней назад) | 1/мин, без Premium Plus 50/сутки и 3 месяца; offset, limit ≤ 1000 | частично Premium Plus |
| ozon.finance | /v1/finance/accrual/by-day + postings (+ types) | ночью, 14 дней | общий; с 01.01.2022; last_id; postings ≤ 200 | не указана |
| ozon.realization | /v1/report/finance/realization/* + /v1/report/info | раз в месяц | общий; период списка ≤ 31 дня | не указана |
| ozon.products | /v3/product/list, /v3/product/info/list, /v5/product/info/prices | ночью | общий; last_id / – / cursor; ≤ 1000 | не указана |
| ozon.returns | /v1/returns/list | ночью | общий; last_id, limit ≤ 500 | не указана |
| ozon.reviews | /v2/review/list | ночью | общий; last_id, limit 20–100 | «Управление отзывами» или Premium Pro |
| ozon.key_expiry | /v1/roles | раз в сутки | общий | не указана |

«Общий» – 50 запросов в секунду на Client ID. Доступность всех методов для «Admin read only» – проверить по `/v1/roles`.

## 10. Остаток сверки

1. `/v1/roles` ключом продавца: все пути из раздела 9 есть в `roles[].methods`.
2. Подписки продавца: Premium Plus / Pro, «Управление отзывами».
3. Одна закрытая неделя: пересечение `accrual/by-day` и `accrual/postings`, уникальность `accrual_id`.
4. Фактическая глубина отправлений и возвратов, смысл `since`/`to` в FBO.
5. Формат и колонки файла нового отчёта о реализации.
