# Wildberries API – методы чтения для полной выгрузки

Справочник для воркера синхронизации (см. `docs/architecture.md`, раздел 3). Только методы чтения. Все факты – по официальной документации https://dev.wildberries.ru/openapi/ , открытой 27.11.2026 (страницы скачаны через markdown.new, сам сайт отдаёт антибот-заглушку на прямой curl). У каждого блока – ссылка на раздел.

Пометки: **[проверено]** – прочитано на странице документации; **[вывод]** – наше решение или вывод, в документации прямо не написано.

## 0. Общее

### Токен и категории

- Заголовок: `Authorization: <токен>`. Токен – JWT [проверено, https://dev.wildberries.ru/openapi/api-information#tag/authorization/Kak-ustroen-token].
- Тип токена определяется полями payload: `acc=3`, `for=self` – **персональный** токен. Для этой системы нужен именно он (`for: self`).
- Персональный токен предназначен для собственных систем «на своей или арендованной инфраструктуре», его нельзя передавать третьим лицам и использовать в облачных сервисах [проверено, тот же раздел]. Сервер, которым управляет сам продавец, условию соответствует [вывод].
- Категории – биты поля `s`: 1 Контент, 2 Аналитика, 3 Цены и скидки, 4 Маркетплейс, 5 Статистика, 6 Продвижение, 7 Вопросы и отзывы, 11 Возвраты, 12 Документы, 13 Финансы, 16 Пользователи; бит 30 – только чтение [проверено для 1–16].
- Для полной выгрузки нужны категории: **Статистика (5), Аналитика (2), Финансы (13), Продвижение (6), Контент (1), Цены и скидки (3), Вопросы и отзывы (7)**; опционально Маркетплейс (4) для остатков на своих складах FBS. Какие биты стоят в токене, видно в payload (декодировать локально, значения не печатать).

### Лимиты

- Алгоритм token bucket, лимиты – **на один профиль продавца** и зависят от типа токена [проверено, https://dev.wildberries.ru/openapi/api-information#tag/introduction/Limity-zaprosov].
- Ответ содержит `X-Ratelimit-Remaining` (сколько запросов можно сделать без паузы). При `429`: `X-Ratelimit-Retry` (через сколько секунд повторить), `X-Ratelimit-Limit` (размер всплеска), `X-Ratelimit-Reset` (через сколько секунд всплеск восстановится) [проверено].
- Для категории Маркетплейс запрос с ответом `4xx` считается как 10 запросов [проверено]. **[вывод]** Ошибки 4xx не ретраим, на 400/403 останавливаем задачу.
- Коды: 401 – не авторизован, 402 – требуется платёж, 403 – доступ запрещён (категория токена не совпадает, метод недоступен для типа токена, токен удалённого пользователя, подписка «Джем»), 413 – слишком большой запрос, 429 – слишком много запросов. В `details` ошибок 404 и 429 – подсказки [проверено, https://dev.wildberries.ru/openapi/api-information#tag/introduction].

### Время

- Даты в statistics-api и finance-api передаются в часовом поясе Москва (UTC+3), формат RFC3339 [проверено, параметры `dateFrom`].
- **[вывод]** В базе храним `timestamptz`; строки без пояса из WB трактуем как `Europe/Moscow`.

## 1. Заказы – `GET https://statistics-api.wildberries.ru/api/v1/supplier/orders`

Источник: https://dev.wildberries.ru/openapi/reports#tag/mainReports/operation/getV1SupplierOrders [проверено]

- Категория: Статистика. Данные обновляются раз в 30 минут. 1 строка = 1 заказ = 1 сборочное задание = 1 единица товара. Идентификатор заказа – `srid`.
- **Глубина:** информация о заказе хранится 90 дней с момента оформления.
- Параметры: `dateFrom` (обязательный, дата/время последнего изменения по заказу, МСК), `flag` (0 – строки с `lastChangeDate` позже `dateFrom`, лимит условно 80 000 строк; 1 – все заказы за дату `dateFrom`, время не важно).
- **Пагинация / инкремент:** при `flag=0` следующий запрос – с `dateFrom` = полное значение `lastChangeDate` из последней строки предыдущего ответа; пустой массив `[]` – всё выгружено.
- Лимит (персональный): 1 запрос в минуту, всплеск 10.
- Поля ответа: `date`, `lastChangeDate`, `warehouseName`, `warehouseType`, `countryName`, `oblastOkrugName`, `regionName`, `supplierArticle`, `nmId`, `barcode`, `category`, `subject`, `brand`, `techSize`, `incomeID`, `isSupply`, `isRealization`, `totalPrice`, `discountPercent`, `spp`, `finishedPrice`, `priceWithDisc`, `isCancel`, `cancelDate`, `sticker`, `gNumber`, `srid`.
- Подводные камни:
  - заказы с неподтверждённой оплатой (отложенный платёж, рассрочка) в ответе могут отсутствовать; все оформленные заказы – в «Ленте заказов» (п. 3);
  - данные предварительные, для оперативного мониторинга; деньги – только из финансовых отчётов (п. 5).
- **[вывод] Как тянем:** курсор `ops.sync_cursor = {"lastChangeDate": ...}`, раз в час; upsert по `srid`. Бэкфилл – с `dateFrom` = сегодня − 89 дней, дальше истории нет.

## 2. Продажи и возвраты – `GET https://statistics-api.wildberries.ru/api/v1/supplier/sales`

Источник: https://dev.wildberries.ru/openapi/reports#tag/mainReports/operation/getV1SupplierSales [проверено]

- Категория: Статистика. Обновление раз в 30 минут. Глубина – 90 дней. Параметры и пагинация – как у заказов (`dateFrom`, `flag`, курсор `lastChangeDate`, лимит 80 000 строк).
- Лимит (персональный): 1 запрос в минуту, всплеск 1.
- Поля: как у заказов плюс `paymentSaleAmount`, `forPay`, `saleID`. По примеру ответа `saleID` начинается с `S` – продажа; возвраты – отдельные строки того же метода («информация о продажах и возвратах») [проверено: описание и пример `S9993700024`; префикс возврата в примере не показан].
- Подводные камни:
  - `priceWithDisc` и `forPay` считаются упрощённо и могут отличаться от `retail_price_withdisc_rub` и `ppvz_for_pay` в детализации отчёта реализации;
  - `finishedPrice`, `priceWithDisc`, `forPay` могут временно быть `0` – заполняются асинхронно в течение 24 часов;
  - для заказов в другой валюте возможны округления.
- **[вывод] Как тянем:** раз в час по курсору; upsert по `saleID`; тип события – по префиксу `saleID` (S – продажа, иначе – возврат; правило подтвердить на реальных данных в M2). Ночью – повторная выгрузка за последние 2 суток, чтобы подхватить заполнившиеся суммы.

## 3. Лента заказов – `POST https://seller-analytics-api.wildberries.ru/api/analytics/v1/order-feed`

Источник: https://dev.wildberries.ru/openapi/analytics#tag/orderFeed/operation/postV1OrderFeed [проверено]

- Категория: Аналитика. Данные в реальном времени. Глубина – последние 31 день. Заказы отдаются по времени текущего статуса, от новых к старым.
- Тело: `selectedPeriod {start, end}` (по дате текущего статуса), фильтры `nmIds` (до 1000), `subjectIds`, `brandNames`, `tagIds`, `pagination {snapshotTime, offset, limit}`.
- `selectedPeriod.start` (обязательный) и `end` – **дата и время** (`format: date-time`, пример `2026-07-23T00:00:00.00000+03:00`), не дата. `start` – не ранее 31 суток от текущей даты и не позднее `end`. `limit` – по умолчанию 50, максимум 10000. `snapshotTime` в первом запросе (`offset=0`) не передаётся; при смене периода выборку начинают заново [проверено 28.11.2026, https://dev.wildberries.ru/api/swagger/yaml/ru/11-analytics.yaml].
- Статусы заказа: `created`, `buyout`, `cancel`, `return`, `returnDefective` [проверено там же].
- Ответ: `data.snapshotTime`, `currency`, `orders[]` с `nmId`, `chrtId`, `srid`, `createdAt`, `updatedAt`, `status` (например `cancel`), `cancelType`, `warehouseName`, `warehouseRegion`, `isMp`, `destinationCity`, `destinationDistrict`, …
- Лимит (персональный): 1 запрос в минуту.
- **[вывод]** Используем для экрана «сегодня» и для заказов с отложенной оплатой, которых нет в п. 1. Ключ сопоставления – `srid`. Пагинация – с тем же `snapshotTime` из первого ответа.

## 4. Остатки

### 4.1 Текущие остатки на складах WB – `POST https://seller-analytics-api.wildberries.ru/api/analytics/v1/stocks-report/wb-warehouses`

Источник: https://dev.wildberries.ru/openapi/analytics#tag/stocksReport/operation/postV1StocksReportWbWarehouses [проверено]

- Доступен по персональному, сервисному и базовому с секретом токену. Обновление раз в 30 минут. 1 строка = 1 размер товара на 1 складе WB.
- Тело: `nmIds` (0–1000), `chrtIds`, `limit` (до 250 000), `offset`.
- Ответ: `data.items[]` – `nmId`, `chrtId`, `warehouseId`, `warehouseName`, `regionName`, `quantity`, `inWayToClient`, `inWayFromClient`.
- Лимит: 3 запроса в минуту, всплеск 1.
- Остатки – на текущий день; история остатков по дням (до 3 месяцев) – только CSV-отчётом `STOCK_HISTORY_DAILY_CSV` (раздел «Аналитика продавца CSV») [проверено, https://dev.wildberries.ru/openapi/analytics#tag/stocksReport].
- **[вывод]** Основной метод для остатков FBW: раз в час снимок, храним по дню (`core.stock_snapshot`). Историю до начала работы системы не восстанавливаем (кроме разового CSV, если понадобится).

### 4.2 Отчёт об остатках (асинхронный) – `GET https://seller-analytics-api.wildberries.ru/api/v1/warehouse_remains`

Источник: https://dev.wildberries.ru/openapi/reports#tag/warehousesInventoryReport [проверено]

- Три шага: создать задание (`/api/v1/warehouse_remains`, лимит 1/мин, всплеск 5) → статус (`/tasks/{task_id}/status`) → скачать (`/tasks/{task_id}/download`, 1/мин). Готовый отчёт хранится 2 часа.
- Параметры группировки: `groupByBrand`, `groupBySubject`, `groupBySa`, `groupByNm` (добавляет `volume`), `groupByBarcode`, `groupBySize`, фильтры `filterPics`, `filterVolume`.
- Ответ: `brand`, `subjectName`, `vendorCode`, `nmId`, `barcode`, `techSize`, `volume`, `warehouses[] {warehouseName, quantity}` – в том числе служебные строки «В пути до получателей», «В пути возвраты на склад WB», «Всего находится на складах».
- **[вывод]** Запасной метод и ночная сверка к 4.1.

### 4.3 Старый метод `statistics-api /api/v1/supplier/stocks`

В текущей документации (разделы reports, analytics, item-management и др.) метод не найден [проверено поиском по скачанным страницам]. Не используем.

### 4.4 Остатки на своих складах (FBS) – `POST /api/v3/stocks/{warehouseId}` (marketplace-api)

Есть в разделе «Остатки на складах продавца» (https://dev.wildberries.ru/openapi/item-management#tag/sellerWarehousesInventory) [проверено наличие]. Параметры не разбирали: нужен, только если продавец торгует со своего склада.

## 5. Финансы – отчёты реализации (finance-api)

Источник: https://dev.wildberries.ru/openapi/documents-and-accounting#tag/financialReports [проверено]. Категория токена – **Финансы**.

Старый метод `statistics-api /api/v5/supplier/reportDetailByPeriod` в текущей документации не найден; детализация теперь в `finance-api.wildberries.ru` [проверено поиском по странице].

### 5.1 Список отчётов – `POST https://finance-api.wildberries.ru/api/finance/v1/sales-reports/list`

- Доступен по **персональному** и сервисному токену. Данные – с 29 января 2024 года.
- Тело: `dateFrom`, `dateTo` (МСК), `limit` (до 1000), `offset`, `period` (`weekly` по умолчанию или `daily`).
- Ответ: `reportId`, `dateFrom`, `dateTo`, `createDate`, `currency`, `reportType`, суммы `retailAmountSum`, `forPaySum`, `deliveryServiceSum`, `paidStorageSum`, `paidAcceptanceSum`, `deductionSum`, `penaltySum`, `additionalPaymentSum`, `cashback*`, `bankPaymentSum`. Суммы – строки.
- Лимит: 1 запрос в минуту.

### 5.2 Детализация за период – `POST https://finance-api.wildberries.ru/api/finance/v1/sales-reports/detailed`

- Данные с 29 января 2024 года. Тело: `dateFrom`, `dateTo`, `limit` (до 100 000), `rrdId` (начать с 0, дальше – `rrdId` последней строки), `period` (`weekly`/`daily`), `fields` (список полей; без него – все).
- **Пагинация:** повторять запрос, пока не придёт ответ **204**.
- Лимит (персональный): 1 запрос в минуту.
- Ключевые поля строки: `reportId`, `rrdId` (ID строки), `nmId`, `vendorCode`, `sku`, `docTypeName` («Продажа» и др.), `sellerOperName`, `quantity`, `retailPrice`, `retailAmount`, `retailPriceWithDisc`, `commissionPercent`, `ppvzSalesCommission`, `forPay` (к перечислению), `acquiringFee`, `deliveryService`, `deliveryAmount`, `returnAmount`, `penalty`, `additionalPayment`, `rebillLogisticCost`, `paidStorage`, `deduction`, `paidAcceptance`, `bonusTypeName`, `orderDt`, `saleDt`, `rrDate`, `srid`, `orderId`, `deliveryMethod` (например «FBS, (МГТ)»), `cashback*`, `sellerPromo*`, `loyalty*`. Суммы приходят строками.
- Есть также детализация по ID отчёта – `POST https://finance-api.wildberries.ru/api/finance/v1/sales-reports/detailed/{reportId}` (только персональный и сервисный токен) [проверено]. **[вывод]** Удобна для пересборки одного недельного отчёта при сверке.
- **[вывод] Как тянем:** ночью `period=daily` за последние 14 дней (ежедневные отчёты закрываются и могут дополняться), раз в неделю `weekly` за 5 недель для сверки; upsert по `rrdId`; каждая денежная колонка строки → отдельная строка `core.finance_line` с категорией. Бэкфилл – с 29.01.2024 (или с даты начала торговли), окнами по 1 месяцу, 1 запрос в минуту.
- Подводный камень: суммы – строки (`"376.99"`), парсить в `numeric`, не во float.

### 5.3 Издержки на приём платежей

`/api/finance/v1/acquiring/list` и детализации – только для продавцов из России [проверено]. Эквайринг уже есть в 5.2 (`acquiringFee`); отдельный отчёт – не нужен в v1 [вывод].

### 5.4 Баланс – `GET /api/v1/account/balance`

Раздел «Баланс» (https://dev.wildberries.ru/openapi/documents-and-accounting#tag/balance) [проверено наличие]. Для витрин не нужен; можно показывать на экране «Состояние».

## 6. Удержания и хранение (seller-analytics-api, категория Аналитика)

Источник: https://dev.wildberries.ru/openapi/reports [проверено]

- **Платное хранение** – `GET /api/v1/paid_storage` (создать, `dateFrom`, `dateTo`, максимум 8 дней, лимит 1/мин, всплеск 5) → `/tasks/{task_id}/status` → `/tasks/{task_id}/download`. Отчёт хранится 2 часа. Поля: `date`, `warehouse`, `warehouseCoef`, `chrtId`, `barcode`, `vendorCode`, `nmId`, `volume`, `calcType`, `warehousePrice`, `barcodesCount`, `loyaltyDiscount`, … **[вывод]** Хранение по товару и дню; ночью за вчера и неделю назад (пересчёт).
- **Возвраты и перемещения** – `GET /api/analytics/v1/item-returns`: `dateFrom`, `dateTo`, `status` (`active`/`archive`), `limit` до 1000, `offset`. Лимит 1/мин, всплеск 10. Поля: `nmId`, `srid`, `orderId`, `orderDt`, `returnType`, `returnStatus`, `completedDt`, `readyToReturnDt`, `expiredDt`, `dstOfficeAddress`, `shkId`, `techSize`.
- Также есть: операции при приёмке (`/api/v1/acceptance_report`, асинхронный), удержания за габариты (`/api/analytics/v1/measurement-penalties`), подмены (`/api/analytics/v1/deductions`), самовыкупы (`/api/v1/analytics/antifraud-details`), маркировка. **[вывод]** В v1 не грузим отдельно: суммы этих удержаний есть в детализации реализации (5.2: `penalty`, `deduction`, `paidAcceptance`).

## 7. Воронка продаж (seller-analytics-api, категория Аналитика)

Источник: https://dev.wildberries.ru/openapi/analytics#tag/salesFunnel [проверено]

### 7.1 По дням – `POST /api/analytics/v3/sales-funnel/products/history`

- **Глубина: максимум последняя неделя.** Обновление раз в 2 часа; большая часть данных о заказах, переходах и корзинах – в течение часа, малая часть – до нескольких дней.
- Тело: `selectedPeriod {start, end}`, `nmIds` (1–20, обязательный), `skipDeletedNm`, `aggregationLevel` (`day`/`week`).
- Ответ: `product {nmId, title, vendorCode, brandName, subjectId, subjectName}`, `history[] {date, openCount, cartCount, orderCount, orderSum, buyoutCount, buyoutSum, buyoutPercent, addToCartConversion, cartToOrderConversion, addToWishlistCount}`, `currency`.
- Лимит: 3 запроса в минуту, всплеск 3.
- История до года по дням – только CSV-отчётом `DETAIL_HISTORY_REPORT` и только с подпиской «Джем».

### 7.2 За период – `POST /api/analytics/v3/sales-funnel/products`

- Сравнение текущего периода с прошлым; максимум последние 365 дней; `nmIds` 0–1000 (пусто – все карточки), фильтры, `limit` до 1000, `offset`. Лимит 3/мин.

Подводные камни:
- **выкупы, отмены и возвраты в воронке относятся к дню заказа**, а не к дню выкупа. В витринах «выкупы по дню» берём из продаж (п. 2), а воронку используем только для просмотров, корзин и конверсий [вывод];
- окно 7 дней: если воркер не работал больше недели, дневная воронка за пропущенные дни теряется (без «Джема») – отслеживаем на экране «Состояние» [вывод].
- **[вывод] Как тянем:** раз в 2 часа – последние 3 дня по всем nmId пачками по 20; ночью – последние 7 дней. Upsert по (`nmId`, `date`).

## 8. Реклама (advert-api, категория Продвижение)

Источник: https://dev.wildberries.ru/openapi/promotion [проверено]

- **Списки кампаний** – `GET https://advert-api.wildberries.ru/adv/v1/promotion/count`: все кампании с ID, сгруппированы по типу и статусу, с `changeTime`. Лимит 5 запросов в секунду.
- **Информация о кампаниях** – `GET https://advert-api.wildberries.ru/api/advert/v3/adverts`: `advertIds` (не вместе с другими параметрами), `statuses` (4 – готова к запуску, 7 – завершена, 9 – идут показы, 11 – пауза), `paymentType` (`cpm`/`cpc`), `limit` 1–50, `next` (пагинация до пустого `next`). Ответ: `advertId`, `status`, `settings {name, paymentType, placements}`, `nms[] {nmId, subject, bids}`, `timestamps {created, updated, started, ended}`, `currency`. Лимит 5/с. Версия `/api/advert/v2/adverts` помечена Deprecated.
- **Плоская статистика** – `GET https://advert-api.wildberries.ru/api/advert/v4/fullstats`: `advertIds` (1–50), `beginDate`, `endDate`; **максимальный период – 31 день**; для кампаний в статусах 7, 9, 11. Ответ `rows[]`: `advertId`, `nmId`, `date`, `placement` (например `search`), `conversionType` (`direct`, `associated`, `multicard`), `currency`, `views`, `clicks`, `ctr`, `cpc`, `sum` (расход), `atbs` (корзины), `orders`, `cr`, `shks`, `sumPrice` (сумма заказов), `canceled`, `avgPos`. Лимит 3 запроса в минуту, всплеск 1.
- Вложенная статистика `/adv/v3/fullstats` (дни → площадки → товары) – тот же лимит и период; используем v4 как более простую [вывод].
- **История затрат** – `GET https://advert-api.wildberries.ru/adv/v1/upd`: `from`, `to` (интервал 1–31 день). Ответ: `updNum`, `updTime`, `updSum`, `advertId`, `campName`, `advertType`, `paymentType` («Баланс», «Счет»…), `advertStatus`. Лимит 1/с, всплеск 5. Это фактические списания [проверено: «список фактических затрат»].
- Также: баланс `/adv/v1/balance`, бюджеты `/api/advert/v2/budget`, пополнения `/adv/v1/payments`, статистика поисковых кластеров `/adv/v0/normquery/stats`, медиакампании `/adv/v1/stats`.
- Все методы управления (`/adv/v0/start`, `/pause`, `/stop`, `/delete`, `/rename`, ставки, бюджет) – **не вызываем**; в HTTP-клиенте – белый список путей [вывод].

Подводные камни:
- строки v4 с `conversionType = associated` и `multicard` содержат заказы других товаров (ассоциированные конверсии) при нулевом расходе. Для `ad_orders` товара считаем только `direct`, остальные храним отдельно [вывод];
- глубина истории статистики в документации не указана – проверить бэкфиллом в M2 [не проверено];
- расход: `sum` в статистике и `updSum` в истории затрат могут не совпадать по дням; источник истины для ДРР – статистика (по дням и товарам), для денег – `upd` [вывод].
- **[вывод] Как тянем:** раз в час – список кампаний (`count`), детали изменённых (`changeTime` > курсора), статистика v4 за сегодня и вчера пачками по 50 кампаний; ночью – статистика за 14 дней и `upd` за 31 день.

## 9. Товары и цены

### 9.1 Карточки – `POST https://content-api.wildberries.ru/content/v2/get/cards/list`

Источник: https://dev.wildberries.ru/openapi/item-management#tag/listings/operation/postV2GetCardsList [проверено]

- Категория: Контент. Карточки из корзины не возвращаются (отдельный метод).
- Пагинация курсором: `settings.cursor {limit (до 100), updatedAt, nmID}`, сортировка `sort.ascending=true`; копировать `updatedAt` и `nmID` из `cursor` ответа в запрос, пока `total` в ответе не станет меньше `limit`.
- **Инкремент:** сохранить курсор последней выгрузки и начинать с него при `ascending=true` – придут только новые и изменённые карточки.
- Ответ: `cards[] {nmID, imtID, nmUUID, subjectID, subjectName, vendorCode, brand, title, description, sizes[] (chrtID, techSize, skus), photos, dimensions, characteristics, createdAt, updatedAt}`.
- Лимит: 80 запросов в минуту, всплеск 5.
- Подводный камень: проверки документов меняют `updatedAt` карточки (до 3 дней асинхронно) – инкремент будет приносить карточки без изменений полей товара; upsert с проверкой изменений [проверено про `updatedAt`, вывод – про обработку].

### 9.2 Цены – `GET https://discounts-prices-api.wildberries.ru/api/v2/list/goods/filter`

Источник: https://dev.wildberries.ru/openapi/item-management#tag/pricesAndDiscounts/operation/getV2ListGoodsFilter [проверено]

- Категория: Цены и скидки. Все товары: `limit=1000`, `offset` += `limit`, пока не придёт пустой массив. `filterNmID` – один артикул.
- Ответ: `data.listGoods[] {nmID, vendorCode, sizes[] {sizeID, price, discountedPrice, clubDiscountedPrice, techSizeName}, currencyIsoCode4217, discount, clubDiscount, editableSizePrice, wholesaleDiscountThreshold}`.
- Лимит: 10 запросов за 6 секунд, всплеск 5 (на все методы категории).
- **[вывод]** Ночной снимок цен (`core.price_snapshot`, опционально) – для объяснения изменений выручки.

## 10. Отзывы – `GET https://feedbacks-api.wildberries.ru/api/v1/feedbacks`

Источник: https://dev.wildberries.ru/openapi/customer-communication#tag/feedbacks/operation/getV1Feedbacks [проверено]

- Категория: Вопросы и отзывы. Параметры: `isAnswered` (обязательный), `nmId`, `take` (до 5000, обязательный), `skip` (до 199 990, обязательный), `order` (`dateAsc`/`dateDesc`), `dateFrom`, `dateTo` (Unix timestamp).
- Ответ: `data.countUnanswered`, `countArchive`, `feedbacks[] {id, text, pros, cons, productValuation, createdDate, answer {text, state, editable}, state, productDetails {imtId, nmId, productName, supplierArticle, brandName, size}, video, wasViewed, photoLinks, …}`.
- Лимит: 3 запроса в секунду, всплеск 6 (на все методы категории).
- Архив – `/api/v1/feedbacks/archive`; количество – `/api/v1/feedbacks/count`.
- Методы ответа и редактирования (`/api/v1/feedbacks/answer`, `/order/return`) – не вызываем.
- **[вывод] Как тянем:** ночью два прохода (`isAnswered=false` и `true`) с `dateFrom` = вчера − 1 день; бэкфилл – по месяцам. Текст отзывов – недоверенные данные (см. архитектуру, раздел 8 «Безопасность», G4).

## 11. Сводка для расписания

| Задача | Метод | Лимит | Частота у нас [вывод] |
|---|---|---|---|
| wb.orders | supplier/orders | 1/мин | каждый час, курсор `lastChangeDate` |
| wb.sales | supplier/sales | 1/мин | каждый час, курсор; ночью −2 дня |
| wb.order_feed | order-feed | 1/мин | каждый час, сегодня |
| wb.stocks | stocks-report/wb-warehouses | 3/мин | каждый час |
| wb.funnel | sales-funnel/products/history | 3/мин | раз в 2 часа (3 дня), ночью 7 дней |
| wb.ads | promotion/count, v3/adverts, v4/fullstats | 5/с; 3/мин | каждый час (сегодня, вчера), ночью 14 дней |
| wb.ad_costs | adv/v1/upd | 1/с | ночью, 31 день |
| wb.finance | sales-reports/list, detailed | 1/мин | ночью, 14 дней daily; по понедельникам weekly |
| wb.storage | paid_storage (async) | 1/мин | ночью, 8 дней |
| wb.returns | item-returns | 1/мин | ночью |
| wb.cards | content/v2/get/cards/list | 80/мин | ночью, курсор |
| wb.prices | list/goods/filter | 10/6с | ночью |
| wb.feedbacks | feedbacks | 3/с | ночью |

Глубина бэкфилла: заказы и продажи – 90 дней; финансы – с 29.01.2024; воронка по дням – 7 дней; статистика рекламы – окнами по 31 дню, глубина не документирована.
