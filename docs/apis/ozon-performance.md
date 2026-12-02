# Ozon Performance API (реклама) – методы чтения

Справочник для воркера синхронизации (см. `docs/architecture.md`, раздел 3). Хост `https://api-performance.ozon.ru`.

## Статус проверки (28.11.2026)

Сайт docs.ozon.ru закрыт антиботом, ссылки на разделы построены по `operationId` и роботом не открывались. Источники:

- **[спец]** – копия `https://docs.ozon.ru/api/performance/swagger.json` от 18.10.2026: [MissiaL/ozon-api@2f24018](https://github.com/MissiaL/ozon-api/blob/2f240188c7a6fec4d4c185eb2b6bc935c2c7983b/references/ozon-performance-openapi.json) (SHA-256 исходного файла по данным копии – `c0a023d3b3b221eba166aede9837754e573ab788303b6ae38841955db8e3b1c0`); последняя запись в её истории изменений – 05.10.2026. Вторая сторонняя копия (PDF, снимок 13.10) – [teliy/ozon-performance-api@82da7e1](https://github.com/teliy/ozon-performance-api/tree/82da7e17a758345fcd843600cc4bf1dc1a4e6305);
- **[пример]** – примеры отчётов Ozon на `cdn.ozone.ru` (ссылки в описании метода статистики);
- **[не проверено]**, **[вывод]**.

Изменения после 18.10.2026 не отслежены: канала уведомлений у Performance API мы не нашли.

## 0. Важно про права

Режима «только чтение» у ключа нет. **Часть методов, меняющих кампании, вызывается через `GET`**: `/api/client/campaign/all_sku_promo/activate`, `/deactivate`, `/set_bid` [спец]. **[вывод]** Белый список – точные пары «метод + путь» из этого файла; фильтр «разрешить все GET» или по префиксу пути запрещён. Тест – в критериях приёмки M2.

## 1. Токен – `POST /api/client/token` – [док](https://docs.ozon.ru/api/performance/#tag/Token)

- Тело JSON: `client_id`, `client_secret`, `grant_type` = `client_credentials`. Ответ: `access_token`, `expires_in` (в примере 1800 секунд), `token_type` = `Bearer` [спец].
- Заголовок запросов: `Authorization: Bearer <token>` [спец, примеры запросов].
- **[вывод]** Токен в памяти воркера, обновление по `expires_in` минус 60 с и при 401; в базу и логи не пишем.

## 2. Лимиты – [док](https://docs.ozon.ru/api/performance/#tag/Limits)

| Лимит | Значение [спец] |
|---|---|
| Запросов в сутки, всего | 100 000 |
| Дней в одной выгрузке | 62 |
| Кампаний в отчёте | 10 |
| Одновременных выгрузок с аккаунта | 1 |
| Выгрузок за 24 часа с аккаунта | 2000 и не больше «активные кампании × 240» |
| Одновременных выгрузок по организации | 5 |
| Выгрузок за 24 часа по организации | 2000 |

Одна кампания в запросе = одна выгрузка; лимиты относятся к отчётам раздела «Статистика» и проверяются в начале формирования. `statistics/campaign/product` и `statistics/products/sku` лимиты не расходуют [спец]. Расходуют ли `statistics/daily` и `expense` – прямо не сказано **[не проверено]**; считаем, что да.

## 3. Кампании

- **`GET /api/client/campaign`** – [док](https://docs.ozon.ru/api/performance/#operation/ListCampaigns). Параметры: `campaignIds`, `advObjectType` (`SKU` – оплата за клик, `BANNER`, `SEARCH_PROMO` – оплата за заказ, `VIDEO_BANNER`), `state`, `page` (с 1), `pageSize`. Ответ `list[]`: `id`, `title`, `state`, `advObjectType`, `paymentType`, `fromDate`, `toDate`, `budget`, `dailyBudget`, `weeklyBudget` (в миллионных долях рубля), `placement`, `productAutopilotStrategy`, `createdAt`, `updatedAt` и др. [спец]. Максимум `pageSize` – **[не проверено]**.
- **`GET /api/client/campaign/{campaignId}/objects`** – [док](https://docs.ozon.ru/api/performance/#operation/ListCampaignObjects). Для оплаты за клик, баннеров, видеобаннеров. Ответ `list[].id` (для товаров – SKU). Пагинации нет [спец].
- **`GET /api/client/campaign/{campaignId}/v2/products`** – [док](https://docs.ozon.ru/api/performance/#operation/GetProductsV2). Товары кампании «Оплата за клик»: `page`, `pageSize`; `products[]` (`sku`, `title`, `bid`, `targetCir`, `topPosition`) [спец].
- **`POST /api/client/campaign/search_promo/v2/products`** – [док](https://docs.ozon.ru/api/performance/#operation/ExternalCampaign_ListSearchPromoProductsV2). Товары «Оплаты за заказ» (чтение): `page`, `pageSize`; `products[]` (`sku`, `sourceSku`, `title`, `bid`, `bidPrice`, `price`, `searchPromoStatus`…), `total` [спец].
- **[вывод]** Раз в час – список кампаний; товары – ночью.

## 4. Статистика

Даты в отчётах – по московскому времени [спец] ([Статистика](https://docs.ozon.ru/api/performance/#tag/Statistics)). Глубина истории не указана – **[не проверено]**.

### 4.1 Асинхронный отчёт по кампаниям

1. `POST /api/client/statistics` – [док](https://docs.ozon.ru/api/performance/#operation/SubmitRequest); JSON-вариант – тот же путь с `/json`. Тело: `campaigns[]` (обязательно, до 10), `from`/`to` (RFC 3339) или `dateFrom`/`dateTo` (`ГГГГ-ММ-ДД`; если заданы все четыре – действуют `dateFrom`/`dateTo`), `groupBy` (`NO_GROUP_BY`, `DATE`, `START_OF_WEEK`, `START_OF_MONTH`). Период до 62 дней. Ответ: `UUID`, `vendor` [спец].
2. `GET /api/client/statistics/{UUID}` – [док](https://docs.ozon.ru/api/performance/#operation/StatisticsCheck): `state` (`NOT_STARTED`, `IN_PROGRESS`, `ERROR`, `OK`), `link`, `error`, `kind`, `request` [спец].
3. `GET /api/client/statistics/report?UUID=…` – [док](https://docs.ozon.ru/api/performance/#operation/DownloadStatistics): одна кампания – CSV, несколько – ZIP с `<id кампании>.csv` [спец].

Список заданий API – `GET /api/client/statistics/externallist` (`page`, `pageSize`) – [док](https://docs.ozon.ru/api/performance/#operation/ListReportsExternal) [спец]. **[вывод]** Нужен после перезапуска воркера, чтобы не создать второе задание.

Схема ответа `/json`-варианта не описана – **[не проверено]**.

### 4.2 Синхронные методы

| Метод | Параметры | Содержимое | Источник |
|---|---|---|---|
| `GET /api/client/statistics/daily` | `campaignIds`, `dateFrom`, `dateTo`; без дат – 7 дней | по дням и кампаниям: ID, название, дата, показы, клики, расход ₽, заказы шт и ₽ | [док](https://docs.ozon.ru/api/performance/#operation/GetCampaignDailyStats) |
| `GET /api/client/statistics/expense` | те же | ID, дата, название, расход, расход с абонентского счёта, расход бонусов | [док](https://docs.ozon.ru/api/performance/#operation/GetCampaignExpense) |
| `GET /api/client/statistics/campaign/product` | `campaignIds`, `from`/`to` или `dateFrom`/`dateTo` | «Оплата за клик» по кампаниям: бюджет, расход, показы, клики, корзины, CTR, CPC, заказы, ДРР; лимиты не расходует | [док](https://docs.ozon.ru/api/performance/#operation/ProductCampaignList) |
| `POST /api/client/statistics/products/sku` | `campaignIds`, `dateFrom` (**не раньше вчера**), `dateTo` | JSON `rows[]`: `date`, `campaignId`, `sku`, `views`, `clicks`, `toCart`, `expense`, `orders`, `sales`, `modelOrders`, `modelSales`, `drr`; лимиты не расходует | [док](https://docs.ozon.ru/api/performance/#operation/SearchPromoProductsSKUStatistics2) |

Все – [спец]. Формат первых трёх – CSV, JSON-вариант – путь с `/json`. Максимальный период синхронных методов – **[не проверено]**.

### 4.3 «Оплата за заказ» (асинхронные, результат – по шагам 2–3 из 4.1)

| Метод | Параметры | Содержимое | Источник |
|---|---|---|---|
| `POST /api/client/statistic/orders/generate` | тело `from`, `to` | заказы, выбранные товары: дата, заказ, SKU, количество, стоимость, ставка, расход | [док](https://docs.ozon.ru/api/performance/#operation/SearchPromoOrdersReportSubmitRequest) |
| `POST /api/client/statistic/products/generate` | тело `from`, `to` | по товарам: SKU, ставка, заказы, расход, показатели «Оплаты за клик», ДРР | [док](https://docs.ozon.ru/api/performance/#operation/SearchPromoProductsReportSubmitRequest) |
| `GET /api/client/statistics/all_sku_promo/orders/generate` | `timeBounds.from`, `timeBounds.to` | заказы, режим «все товары» | [док](https://docs.ozon.ru/api/performance/#operation/GenerateAllSkuPromoOrdersReport) |
| `GET /api/client/statistics/all_sku_promo/products/generate` | те же | по дням: статус продвижения, расход, продажи и заказы из поиска и рекомендаций (без SKU) | [док](https://docs.ozon.ru/api/performance/#operation/GenerateAllSkuPromoProductsReport) |

Все – [спец]; путь `statistic` в первых двух – без «s». Максимальный период этих отчётов – **[не проверено]**.

## 5. Как тянем [вывод]

- Раз в час: `statistics/daily` за вчера и сегодня → `core.ad_stat_daily` без разбивки по товару; `statistics/products/sku` за вчера и сегодня – разбивка по товарам «Оплаты за клик».
- Ночью: асинхронный отчёт с `groupBy = DATE` за 14 дней, пачками по 10 кампаний, строго одно задание; опрос раз в 10 с, тайм-аут 10 минут. Затем отчёты «Оплаты за заказ» в той же очереди.
- Бэкфилл: окнами по 31 дню (лимит 62) назад, пока отчёты не станут пустыми.
- Ключ upsert: (`campaign_id`, дата, товар).

## 6. Формат CSV и подводные камни

- В примерах Ozon: разделитель `;`, первая строка – заголовок отчёта, названия колонок во второй, итоговая строка «Всего», десятичная запятая, дата `ДД.ММ.ГГГГ` [пример]. Кодировки в двух примерах разные: баннеры – UTF-8 с BOM, «Оплата за клик» – Windows-1251, строки целиком в кавычках (возможно, пересохранён в Excel). **[вывод]** Парсер определяет кодировку, читает по названиям колонок, пропускает заголовок и «Всего».
- Фактическая кодировка и колонки отчётов API – **[не проверено]**, снять на реальном ключе.
- «Оплата за заказ» может отражаться удержанием в финансах Seller API (`/v1/finance/accrual/*`) – правило против двойного счёта в архитектуре, раздел 2.6; сверка за закрытую неделю в M2 **[не проверено]**.
