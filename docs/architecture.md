# Аналитика продаж на маркетплейсах: WB + Ozon – архитектура

Как устроена система и почему так. Установка – `INSTRUCTION.md`, выкладка – `docs/deploy-shared.md`. Ключей и их значений здесь нет. Метки M0–M5 в тексте и комментариях кода – этапы, в которых система строилась: M1 – сервер и база, M2 – сбор данных, M3 – REST API и MCP, M4 – веб, M5 – безопасность.

Домены `mpdash.example.com` и `mpdash-mcp.example.com` – примеры; свои задаются в `stack.env`.

Пометки по тексту: **[проверено]** – прочитано в официальной документации (ссылка рядом или в разделе 11); **[вывод]** – наше решение или вывод; **[не проверено]** – нужно подтвердить до кода.

## 0. Решения в одном месте

| Вопрос | Решение |
|---|---|
| Источники | WB API, Ozon Seller API, Ozon Performance API – только методы чтения, белый список путей в HTTP-клиенте |
| База | Отдельный self-hosted Supabase только для этой системы (официальный `supabase/docker`), урезанный: Postgres, Auth, шлюз API, PostgREST; Studio и meta – по требованию |
| Слои данных | `raw` (ответы API) → `core` (единая модель WB + Ozon) → `mart` (витрины по дню); `ops` – служебное, `app` – ручной ввод и доступы |
| Синхронизация | Один воркер, каждый час + ночная сверка 03:30 МСК, бэкфилл командой, идемпотентные upsert |
| Веб | https://mpdash.example.com – Next.js, вход через Supabase Auth (почта + пароль), экраны: сводка, товары, реклама, остатки, состояние |
| REST API | https://mpdash.example.com/api/v1 – только чтение, ключи доступа, OpenAPI 3.1 |
| MCP | https://mpdash-mcp.example.com/mcp – Streamable HTTP, только чтение, OAuth 2.1 через Supabase Auth OAuth Server (бета) |
| Общий слой | REST, MCP и веб вызывают один пакет запросов `@mpdash/queries` |
| Стек | TypeScript везде: Next.js (веб), Hono (REST + MCP), Node-воркер, Zod на границах, SQL-миграции |
| Хостинг | VPS: один compose-проект `mpdash` на системном Docker (`docs/deploy-shared.md`) или rootless Docker отдельного пользователя (`docs/deploy-rootless.md`); свой vhost Caddy, порты только 127.0.0.1 |

## 1. Источники данных

Подробные справочники методов, параметров, лимитов и подводных камней:

- `docs/apis/wildberries.md` – **проверено** по https://dev.wildberries.ru/openapi/ (27.11.2026);
- `docs/apis/ozon-seller.md` – актуальность методов проверена по официальному каналу уведомлений Ozon Seller API (https://t.me/s/OzonSellerAPI); **параметры и лимиты не проверены**: docs.ozon.ru закрыт антиботом для автоматической загрузки;
- `docs/apis/ozon-performance.md` – **не проверено** (та же причина), сверка в M0.

### 1.1 Что берём (сводка)

| Данные | WB | Ozon |
|---|---|---|
| Заказы | `statistics-api /api/v1/supplier/orders` (90 дней, курсор `lastChangeDate`); лента заказов `/api/analytics/v1/order-feed` (31 день, реальное время) | `/v3/posting/fbo/list`, `/v4/posting/fbs/list` (старые версии отключены 31.08.2026) |
| Продажи (выкупы) и возвраты | `statistics-api /api/v1/supplier/sales` (90 дней); возвраты-перемещения `/api/analytics/v1/item-returns` | начисления `/v1/finance/accrual/by-day`; `/v1/returns/list` |
| Остатки | `/api/analytics/v1/stocks-report/wb-warehouses` (текущие, обновление 30 мин) | `/v1/analytics/stocks` (реальное время с 17.08.2026), свои склады – `/v2/product/info/stocks-by-warehouse/fbs` |
| Финансы | `finance-api /api/finance/v1/sales-reports/detailed` (с 29.01.2024, `rrdId`, до 204) | `/v1/finance/accrual/by-day`, `/postings`, `/types` (`/v3/finance/transaction/list` отключён 08.09.2026); отчёты о реализации – новые методы `/v1/report/finance/realization/*` |
| Реклама | `advert-api`: `/adv/v1/promotion/count`, `/api/advert/v3/adverts`, `/api/advert/v4/fullstats` (31 день), `/adv/v1/upd` | Performance API: кампании `/api/client/campaign`, статистика – асинхронные отчёты `/api/client/statistics` |
| Воронка | `/api/analytics/v3/sales-funnel/products/history` (**только последние 7 дней**) | `/v1/analytics/data` (метрики по `sku` и `day`) |
| Товары | `content-api /content/v2/get/cards/list` (курсор) | `/v3/product/list`, `/v3/product/info/list` |
| Цены | `discounts-prices-api /api/v2/list/goods/filter` | `/v5/product/info/prices` |
| Отзывы | `feedbacks-api /api/v1/feedbacks` | `/v1/review/list` (возможно, нужна подписка) |

### 1.2 Главные подводные камни

1. **WB: заказы и продажи живут 90 дней.** Глубже – только финансовые отчёты (с 29.01.2024). Бэкфилл заказов – 90 дней, выручки – по финансам.
2. **WB: дневная воронка – только за последние 7 дней** (дальше – CSV с подпиской «Джем»). Воркер обязан снимать её каждый день, пропуск больше недели = потеря данных.
3. **WB: в воронке выкупы и возвраты относятся ко дню заказа.** Выкупы по дням в витринах берём из продаж, а не из воронки.
4. **WB: суммы в `supplier/sales` упрощённые и до 24 часов могут быть 0.** Деньги – только из финансовых отчётов; продажи – для оперативных цифр.
5. **WB: в рекламе v4 строки `associated` и `multicard`** – заказы других товаров при нулевом расходе. Для ДРР товара берём только `direct`.
6. **Ozon: ключ Seller API живёт 3 месяца** (правило с 03.09.2026). Нужен регламент перевыпуска.
7. **Ozon: методы часто меняются и отключаются** (финансы, отправления, поля `total`). Ответы валидируем Zod; падение схемы – сигнал, а не тихая порча данных.
8. **Ozon Performance: ключ умеет менять кампании.** Только белый список путей чтения.
9. **Ozon: документация недоступна роботу** – параметры и лимиты подтверждаем в M0 до написания клиента.

## 2. База данных

### 2.1 Принципы

- Одна база Postgres в отдельном Supabase-стеке. Читают веб, REST, MCP (через пакет запросов); пишет только воркер.
- Слои: `raw` (ответы API как есть) → `core` (нормализованная единая модель WB + Ozon) → `mart` (витрины по дням). Плюс `ops` (запуски, курсоры, бэкфилл) и `app` (себестоимость, связки товаров, пользователи, ключи REST).
- Время – `timestamptz`. Границы суток – по Москве: `day = (ts AT TIME ZONE 'Europe/Moscow')::date`. Даты WB приходят в МСК без пояса [проверено, параметры `dateFrom`].
- Деньги – `numeric(14,2)` в рублях; WB отдаёт суммы финансов строками – парсим в `numeric`, не во float.
- Знак в финансовом журнале – с точки зрения продавца: начисление «+», удержание «–».
- Каждая строка `core` ссылается на `raw_id` – аудит и пересборка без повторного запроса к API.
- Миграции – SQL-файлы в репозитории `db/migrations/NNNN_*.sql`, применяет команда `worker migrate` ролью-владельцем. Studio – только просмотр.
- RLS включён на **всех** таблицах: политики только для наших ролей, у `anon` и `authenticated` прав нет.

### 2.2 Роли базы

| Роль | Права | Кто |
|---|---|---|
| `mpdash_owner` | владелец схем, DDL | только миграции |
| `mpdash_sync` | запись в `raw, core, mart, ops`; `DELETE` только в `raw` (чистка) и `mart` (пересчёт диапазона), в `core` и `ops` – только upsert; чтение `app.item*` | воркер |
| `mpdash_app` | чтение `core, mart, ops.sync_status`; запись `app.item, app.item_cost`; `app.api_key` – чтение, выпуск (срок не больше 90 дней – ограничение в БД) и отзыв (только `revoked_at`, необратимо – триггер), без удаления и смены хеша или автора; только колонка `core.product.item_id` (связка товаров на экране «Товары»); `app.allowed_user_by_telegram` (вход через бота); `mart.period_compare` | серверная часть веба |
| `mpdash_read` | только чтение `core, mart, ops.sync_status` (без `raw`, без таблиц `app`), `mart.period_compare`; ключ и пользователя проверяет функциями `app.verify_api_key(sha256)`, `app.allowed_user_by_email`; `default_transaction_read_only = on`, `statement_timeout = 5s` | REST API и MCP |

Стандартные роли Supabase (`anon`, `authenticated`, `service_role`) на схемы mpdash прав не получают, PostgREST эти схемы не публикует (`PGRST_DB_SCHEMAS` – только пустая `public`).

Правила Supabase, которые держит `deploy/scripts/healthcheck.sh` (миграции `db/migrations/0001`–`0010`):

- функции проверки ключа и пользователя – `SECURITY DEFINER` с `search_path = ''`, владелец `mpdash_owner` (без `BYPASSRLS`, без входа), в неопубликованной схеме `app`, `EXECUTE` только у `mpdash_read`; в функцию передаётся `sha256` ключа, сам ключ в SQL не попадает;
- представления – `security_invoker = true` (`ops.sync_status`: читателям выданы только его колонки `ops.sync_run`);
- у каждого внешнего ключа есть индекс; лимит соединений на роль (`mpdash_sync` 5, `mpdash_app` 10, `mpdash_read` 10 при `max_connections = 60`) и `idle_in_transaction_session_timeout`.

### 2.3 Слой `raw`

```sql
create table raw.api_response (
  id            bigserial primary key,
  source        text not null check (source in ('wb','ozon','ozon_perf')),
  account_id    smallint not null,
  endpoint      text not null,          -- e.g. 'statistics-api:/api/v1/supplier/orders'
  request       jsonb not null,         -- query/body, never headers or secrets
  http_status   smallint not null,
  fetched_at    timestamptz not null default now(),
  sync_run_id   bigint,
  payload       jsonb not null,         -- CSV reports stored as {"csv": "..."}
  payload_sha   bytea not null,         -- sha256(payload) for dedupe
  unique (source, account_id, endpoint, payload_sha)   -- 0012: per cabinet
);
```

- Одинаковый повторный ответ не дублируется (`on conflict do nothing`).
- Хранение: 120 дней для часовых снимков (остатки, «сегодня»), финансовые ответы – бессрочно. Чистка – ночной задачей.

### 2.4 Слой `core` – единая модель

```sql
create type core.marketplace as enum ('wb','ozon');

create table core.account (            -- seller cabinet; Ozon Performance belongs to the Ozon account
  id           smallserial primary key,
  marketplace  core.marketplace not null,
  name         text not null,
  external_id  text,                    -- Ozon Client-Id; WB seller id (sid) if needed
  unique (marketplace, external_id)
);

create table core.product (            -- WB nmID / Ozon product_id
  id            bigserial primary key,
  account_id    smallint not null references core.account(id),
  marketplace   core.marketplace not null,
  external_id   text not null,
  offer_id      text,                   -- WB vendorCode / Ozon offer_id (seller article)
  title         text,
  brand         text,
  category      text,
  item_id       bigint,                 -- -> app.item (cross-marketplace grouping)
  is_archived   boolean not null default false,
  listed        boolean not null default true,  -- Ozon: in the last complete product list, 0034
  updated_at    timestamptz not null default now(),
  raw_id        bigint,
  unique (account_id, external_id)
);

create table core.product_ref (        -- any identifier met in other APIs -> product
  account_id  smallint not null,
  ref_type    text not null check (ref_type in
              ('wb_nm','wb_chrt','wb_barcode','ozon_product_id','ozon_sku','ozon_sku_old','ozon_offer_id')),  -- ozon_sku_old: 0034
  ref_value   text not null,
  product_id  bigint not null references core.product(id),
  primary key (account_id, ref_type, ref_value)
);

create table core.order_line (         -- one ordered unit / position
  id              bigserial primary key,
  account_id      smallint not null,
  marketplace     core.marketplace not null,
  order_key       text not null,        -- WB srid / Ozon posting_number||':'||sku
  offer_id        text,                 -- Ozon: the article the posting names, 0034
  product_id      bigint references core.product(id),
  ordered_at      timestamptz not null,
  scheme          text,                 -- FBW/FBS/DBS (WB), FBO/FBS/rFBS (Ozon)
  warehouse       text,
  region          text,
  quantity        integer not null,
  price_full      numeric(14,2),        -- before seller discount (WB totalPrice)
  price_seller    numeric(14,2),        -- seller price, line total (WB sellerPrice of the order feed / Ozon financial_data price × qty), 0022
  price_with_disc numeric(14,2),        -- WB priceWithDisc: seller price when the feed has none, 0022
  price_buyer     numeric(14,2),        -- buyer price, line total (WB finishedPrice / Ozon customer_price × qty)
  status          text not null,        -- ordered|cancelled|delivered|returned
  cancelled_at    timestamptz,
  source_updated  timestamptz,          -- WB lastChangeDate / Ozon status change
  raw_id          bigint,
  unique (account_id, order_key)
);

create table core.sale_event (         -- buyout or return
  id            bigserial primary key,
  account_id    smallint not null,
  marketplace   core.marketplace not null,
  event_key     text not null,          -- WB saleID / Ozon accrual or return id
  event_type    text not null check (event_type in ('sale','return')),
  product_id    bigint references core.product(id),
  order_key     text,
  event_at      timestamptz not null,
  quantity      integer not null,
  amount_buyer  numeric(14,2),          -- signed: return < 0
  amount_payout numeric(14,2),          -- preliminary payout (WB forPay)
  raw_id        bigint,
  unique (account_id, event_key)
);

create table core.stock_snapshot (     -- hourly overwrite, one row per day kept
  account_id         smallint not null,
  product_id         bigint not null references core.product(id),
  warehouse          text not null,
  snapshot_date      date not null,
  snapshot_at        timestamptz not null,
  available          integer not null,
  in_way_to_client   integer,
  in_way_from_client integer,
  reserved           integer,
  raw_id             bigint,
  seller_warehouse   boolean not null default false,  -- 0032: the seller's own warehouse (Ozon FBS)
  primary key (account_id, product_id, warehouse, snapshot_date, seller_warehouse)
);

create table core.finance_line (       -- unified ledger: one line = one money component
  id             bigserial primary key,
  account_id     smallint not null,
  marketplace    core.marketplace not null,
  line_key       text not null,         -- WB rrdId||':'||field / Ozon accrual key||':'||component
  operation_date date not null,
  report_id      text,                  -- WB reportId
  category       text not null check (category in (
                   'sale','return','commission','logistics','reverse_logistics','storage',
                   'acceptance','penalty','acquiring','advertising','compensation','deduction','other')),
  source_type    text not null,         -- original field / accrual type name
  product_id     bigint references core.product(id),
  order_key      text,
  quantity       integer,
  amount         numeric(14,2) not null,
  raw_id         bigint,
  unique (account_id, line_key)
);

create table core.ad_campaign (
  account_id    smallint not null,
  marketplace   core.marketplace not null,
  campaign_id   text not null,
  name          text,
  type          text,
  status        text,                   -- active|paused|finished|other
  payment_model text,                   -- cpm|cpc|cpo|other
  created_at    timestamptz,
  updated_at    timestamptz,
  raw_id        bigint,
  primary key (account_id, campaign_id)
);

create table core.ad_stat_daily (      -- per campaign, day and product ('' = campaign total)
  account_id      smallint not null,
  campaign_id     text not null,
  stat_date       date not null,
  product_key     text not null default '',
  product_id      bigint references core.product(id),
  conversion_type text not null default 'direct',  -- WB v4: direct|associated|multicard
  views           bigint,
  clicks          bigint,
  add_to_cart     bigint,
  orders          integer,
  orders_amount   numeric(14,2),
  spend           numeric(14,2) not null,
  raw_id          bigint,
  primary key (account_id, campaign_id, stat_date, product_key, conversion_type)
);

create table core.funnel_daily (       -- WB sales-funnel history, Ozon analytics/data
  account_id     smallint not null,
  product_id     bigint not null references core.product(id),
  stat_date      date not null,
  views          bigint,                -- WB openCount / Ozon hits_view
  add_to_cart    bigint,
  orders         integer,
  orders_amount  numeric(14,2),
  buyouts        integer,               -- WB: attributed to order date
  buyouts_amount numeric(14,2),
  raw_id         bigint,
  primary key (account_id, product_id, stat_date)
);

create table core.review (
  account_id   smallint not null,
  review_id    text not null,
  product_id   bigint references core.product(id),
  created_at   timestamptz not null,
  rating       smallint,
  text         text,                    -- untrusted third-party text
  is_answered  boolean,
  raw_id       bigint,
  primary key (account_id, review_id)
);

create table core.price_snapshot (     -- optional, nightly
  account_id     smallint not null,
  product_id     bigint not null references core.product(id),
  snapshot_date  date not null,
  price          numeric(14,2),
  price_discount numeric(14,2),
  primary key (account_id, product_id, snapshot_date)
);
```

### 2.5 Слой `app`

```sql
create table app.item (                -- one product of the seller on both marketplaces
  id        bigserial primary key,
  name      text not null,
  sku_code  text unique                 -- the seller's article, default = offer_id
);

create table app.item_cost (           -- cost price history: not available from APIs
  item_id     bigint not null references app.item(id),
  valid_from  date not null,
  unit_cost   numeric(14,2) not null,
  note        text,
  primary key (item_id, valid_from)
);

create table app.allowed_user (        -- who may use web, REST keys and MCP consent
  email   text primary key,
  role    text not null check (role in ('owner','seller')),
  auth_user_id uuid unique,             -- GoTrue user, needed for MCP, Telegram login and device login
  telegram_id  bigint unique            -- login by Telegram
);

create table app.api_key (             -- REST API keys, only hashes stored
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  prefix        text not null,         -- first 8 chars, shown in UI
  key_hash      bytea not null unique, -- sha256 of the full key
  created_by    text not null references app.allowed_user(email),
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,  -- max 90 days
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  kind          text not null,         -- manual: screen «Ключи API» (REST only); device: login by link and code (REST and MCP), 0025
  scope         text not null,         -- 'read'
  owner_user_id uuid                   -- GoTrue user who allowed the device
);
```

- Вход устройств и журнал (`0025`): `app.device_auth`, `app.device_attempt` – заявки и попытки ввода кода, `app.api_event` – запросы к REST и MCP с известным ключом или токеном, хранится 90 дней. Подробно – `docs/api/cli-login.md`.

- `core.product.item_id` по умолчанию ставится по совпадению артикула продавца (`vendorCode` WB = `offer_id` Ozon), правится на экране «Товары».
- Себестоимость API не отдают. Пока её нет – показываем «маржу до себестоимости».

### 2.6 Слой `mart` – витрины по дню

Обычные таблицы. Воркер пересчитывает затронутый диапазон дат в одной транзакции (`delete … where day between …; insert … select …`) – идемпотентно.

`mart.product_day` (ключ `day, account_id, product_id`):

| Поле | Как считается |
|---|---|
| `orders_qty`, `orders_sum`, `cancels_qty` | `core.order_line` по `ordered_at`; `orders_sum` – по предельной цене: `coalesce(price_seller, price_with_disc)` |
| `orders_sum_buyer` | Σ `price_buyer` (`null`, если хотя бы у одной строки нет), колонка `0022`; пишется, но не читается – у заказов одна база (ниже) |
| `orders_unpriced_qty` | Σ `quantity` строк без `price_seller` и `price_with_disc`; больше 0 – `orders_sum` неполная; от 2% штук (`orders_unpriced_share` ≥ 0,02) `drr` = `null` (миграция `0022`) |
| `buyouts_qty`, `buyouts_sum` | `core.sale_event` `sale` по `event_at`; сумма – по цене покупателя: WB `finishedPrice` отчёта о продажах, Ozon `commission.sale_amount` начислений (`customer_price` там нет) |
| `returns_qty`, `returns_sum` | `core.sale_event` `return` |
| `buyouts_unpriced_qty`, `returns_unpriced_qty` | Σ `quantity` продаж и возвратов без цены покупателя: `amount_buyer` = `null`, у WB также 0; больше 0 по продажам – `buyouts_sum` неполная; от 2% штук `drr_buyouts` и `margin_pct` = `null` (миграция `0024`) |
| `views`, `add_to_cart` | `core.funnel_daily` |
| `ad_spend`, `ad_orders`, `ad_orders_sum` | `core.ad_stat_daily`, `conversion_type = 'direct'` |
| `drr` | `ad_spend / nullif(orders_sum, 0)` – ДРР от заказов по предельной цене; `drr_buyouts` – от выкупов; `drr_buyer` (колонка `0022`) не читается |
| `commission, logistics, storage, penalties, acquiring, other_fees` | `core.finance_line` по категориям |
| `payout` | сумма `finance_line` без категории `advertising` – «к перечислению» |
| `cogs` | `(buyouts_qty − returns_qty) × app.item_cost.unit_cost` на дату |
| `margin` | `payout − ad_spend − cogs`; `margin_pct = margin / nullif(buyouts_sum, 0)` |

`mart.account_day` – то же по кабинету плюс расходы без товара (хранение, реклама без разбивки). `mart.total_day` – сумма маркетплейсов. Сравнение с прошлым периодом – функция `mart.period_compare(from, to, marketplace)`, отдельно не храним: две строки `current` и `previous` (прошлый период той же длины, вплотную перед текущим), суммы из `mart.total_day` (`all`) или `mart.account_day` (`wb`, `ozon`), ДРР и маржа в процентах пересчитаны из сумм периода; `cogs` и `margin` – `null`, если хотя бы у одного дня периода или у одного кабинета в этот день нет себестоимости (для `all` – и в `mart.total_day`, и у каждого кабинета в `mart.account_day`) (частичная маржа не выдаётся за маржу периода); период до 366 дней (миграция `0010`).

**Заказы по предельной цене.** Предельная цена – цена, которую ставит продавец: до СПП и скидок маркетплейса, до комиссии. Сумма заказов WB и Ozon считается по ней:
- WB – `sellerPrice` из «Ленты заказов» (`wb.order_feed`, «цена продавца со скидкой продавца, без скидки WB Клуба»), если заказ там есть, иначе `priceWithDisc` из `supplier/orders`. `finishedPrice` и `totalPrice` в эту сумму не идут никогда.
- Ozon – `financial_data.products[].price` («цена товара с учётом акций, кроме акций за счёт Ozon») × `products[].quantity` по всем созданным отправлениям FBO и FBS, отменённые входят, день по Москве. Цена принимается числом, строкой или `{amount, currency}`; не рубли – ошибка ответа. Если у отправления нет строки `financial_data`, берётся `products[].price`.
- **Одна база у заказов.** Второй базы – по цене покупателя – у заказов нет: `orders_sum_buyer` и `drr_buyer` не читаются и не отдаются. Цена покупателя относится только к выкупам: WB – `finishedPrice` из отчёта о продажах (`core.sale_event.amount_buyer`; до обновления воркер писал туда цену продавца `priceWithDisc`, `0030` её убирает – ниже, «Старые выкупы WB»), Ozon – `commission.sale_amount` начислений.
- ДРР = расход на рекламу за день / сумма заказов по предельной цене за тот же день × 100; за неделю, 30 и 90 дней – Σ расхода / Σ заказов. Одинаково для WB и Ozon.
- **Неполная предельная база.** `orders_unpriced_qty` – штук в заказах без какой-либо предельной цены. `orders_sum` – сумма только известных строк, `orders_unpriced_share` – их доля в штуках окна. Пока доля меньше 0,02, `drr`, `avg_check` (по заказам с ценой), доли и изменения считаются и отдаются; от 0,02 – `null` («неполные данные»). Колонка `drr` витрин и `mart.period_compare` по-прежнему `null` при любой такой штуке: слой запросов считает ДРР из сумм по правилу `packages/queries/src/unpriced.ts`.
- **Сумма, у которой нет ни одной цены, – `null`.** Если в окне есть заказы (выкупы, возвраты), но ни у одной штуки нет цены, `orders_sum` (`buyouts_sum`, `returns_sum`) – `null`, а не 0; счётчики штук остаются. Без штук – 0, хотя бы с одной ценой – сумма известной части. Правило одно, `knownAmount` / `knownAmountSql` в `packages/queries/src/unpriced.ts`, и применяется после сложения дней и кабинетов; в витринах у таких строк по-прежнему 0 и счётчик. Экраны показывают прочерк и «неполные данные», график – разрыв линии, тексты MCP – `unknown`.
- **Флаг неполноты везде, где отдаются деньги заказов.** `/summary`, `/products`, `/products/{id}` (`metrics.orders_unpriced_qty`, `orders_unpriced_share`), `/ads/overview`, `/ads/campaigns` (`totals`), `/daily` (`incomplete`, `orders_unpriced_qty`, `orders_unpriced_share` у каждой точки) и те же инструменты MCP. Правило 2% – выше; мартовские строки, не пересчитанные после `0022`, считаются без цены целиком.
- **Временный `finishedPrice` = 0.** WB может на время отдать 0: это неизвестная цена покупателя, а не 0 ₽. Воркер пишет `null` (`core.sale_event.amount_buyer`, `core.order_line.price_buyer`) и не затирает им известную цену. Витрины считают такие штуки в `buyouts_unpriced_qty` / `returns_unpriced_qty` (и ранее записанный 0 тоже). REST и MCP отдают оба счётчика (`/summary`, `/daily`, `/products`; у точки `/daily` – `buyouts_incomplete`, `buyouts_unpriced_qty`, `returns_unpriced_qty`), изменение неполной суммы к прошлому периоду – `null`. `mart.period_compare` не менялась: её `drr_buyouts` и `margin_pct` обнуляет слой запросов (`summary.ts`). `null` в счётчике – строка витрины не пересчитана после `0024` и не отмечена `0030`, читается как 0: база её сумм не менялась (Ozon или день без выкупов).
- **Старые выкупы WB (`0030`).** Старый воркер записывал в `amount_buyer` цену продавца: выкуп, за который покупатель отдал 760 ₽, был в базе как 1000 ₽. Миграция ничего не восстанавливает и не угадывает: у всех выкупов и возвратов WB, записанных до неё, `amount_buyer` = `null` – «без цены» до повторной загрузки `wb.sales`. В строках WB `mart.product_day` и `mart.account_day` суммы – 0, счётчики равны количествам той же строки (даже если витрина отстала от `core`), `drr_buyouts` и `margin_pct` – `null`; `mart.total_day` за эти дни – сумма строк кабинетов. Строки Ozon не меняются. Отдельный файл, а не часть `0024`: `ALTER TABLE` закрывает чтение витрин до конца транзакции.
- **Загруженный финансовый отчёт (`core.finance_day`, `0026`, `0028`).** День считается загруженным, только если новый воркер дочитал обход отчёта до конца. Историю `0028` не засевает: старая версия не записывала, дочитан ли отчёт, а статус `ok` у запуска был и при обрыве обхода. Все дни до обновления неизвестны – удержания, «к перечислению» и маржа в витринах `null` – до повторной загрузки отчётов (`docs/deploy-shared.md`, «После обновления через 0022», шаг 3). `/finance/breakdown` считает по строкам `core.finance_line` и этой проверки не делает: до повторной загрузки там может быть часть отчёта.
- **Выкупы Ozon за дни без начислений неизвестны.** Выкупы Ozon берутся из начислений, поэтому день кабинета Ozon, которого нет в `core.finance_day`, – это неизвестные выкупы, а не 0. Правило применяется при чтении (`packages/queries/src/buyouts.ts`), в витринах у такого дня по-прежнему 0: миграции и пересчёта не нужно, но прямой SQL к `mart` видит 0. Есть в периоде хотя бы один такой день – `buyouts_qty`, `buyouts_sum`, `buyout_rate`, `drr_buyouts`, `cogs`, `margin`, `margin_pct` и их изменения – `null`, `buyouts_incomplete: true`; итог двух кабинетов тоже. Загруженный день без продаж – 0. Текущий день по Москве в `core.finance_day` не попадает: периоды до вчера он не трогает, а период с сегодняшним днём неполный – так же, как «к перечислению». Выкупы WB идут из отчёта о продажах и от `core.finance_day` не зависят. Возвраты Ozon загружаются отдельно (`/v1/returns/list`), это правило к ним не относится.
- **ДРР кампании.** База – заказы по предельной цене. С кампанией заказ связывает только рекламный отчёт (в `core.order_line` кампании нет), а его деньги (`orders_amount`) – в другой цене. Поэтому `orders_sum` кампании = число заказов отчёта × предельная цена одной штуки товара (`mart.product_day`: средняя по заказам этого дня, если в этот день заказов с ценой нет – средняя за период запроса); это оценка. Заказы без товара или без известной цены – `orders_unpriced_qty` > 0: сумма неполная, ДРР `null`. Та же база – у кампаний в карточке товара (`/products/{id}`, `campaigns[].orders_sum`). Общий ДРР рекламы – по всем заказам кабинета из витрин, как в сводке.
- **Повторные ответы.** Известная цена строки заказа не затирается `NULL` из более позднего ответа (`UpsertSpec.keep`: WB `sellerPrice`, `priceWithDisc`, `finishedPrice`, `totalPrice`; Ozon `price_seller`, `price_buyer`). У Ozon – только пока количество то же (`keepWhileSame: quantity`): сумма строки за 2 шт. не остаётся, если теперь 1 шт.; обе цены берутся из нового ответа, `null` тоже. **Известное ограничение:** у строки Ozon, записанной до `0022`, в `price_buyer` лежит цена продавца, и она остаётся там после повторной загрузки, если в ответе нет `customer_price`. REST, MCP и кабинет эту колонку не читают; от неё зависят только `orders_sum_buyer` и `drr_buyer`, которые тоже не отдаются. Замена Ozon `products[].price` (в ответе нет финансовой цены хотя бы у части строки) не затирает известную `price_seller` при том же количестве – только заполняет пустую (`UpsertSpec.keepStored`); финансовая цена из более позднего ответа сохранённую заменяет. Строки `financial_data` Ozon берутся каждая один раз: по позиции, если списки одной длины и ни SKU, ни количество не противоречат, иначе сначала по SKU и количеству, затем по SKU в порядке списка, с расходованием строк (количество есть только у FBS); товар, оставшийся без строки, берёт строку без `product_id` на своей позиции, если списки одной длины.
- **Миграция `0022` – только DDL.** Колонки добавляются nullable без `default` – изменение только каталога, таблицы не переписываются; ни одного `UPDATE` истории, ничего не копируется между колонками. Смысл `NULL` на старых строках:
  - `core.order_line.price_seller`, `price_with_disc` = `null` – строка «без предельной цены» (у WB до `0022` хранился только `finishedPrice` в `price_buyer`, у Ozon – `products[].price` там же). `mart.ts` при пересчёте считает её в `orders_unpriced_qty` по данным строки.
  - `mart.*.orders_unpriced_qty` = `null` – строка витрины не пересчитана после `0022`, её `orders_sum` – старая база (`finishedPrice` WB). Читатели считают такую строку целиком без предельной цены: штук без цены = `orders_qty`, сумма и ДРР `null` (`mart.period_compare`, `martUnpriced` / `martOrdersSum` в `packages/queries/src/metrics.ts`). Пересчёт пишет настоящее значение.
  - Миграция ставит `lock_timeout` 5 с; длинных операторов в ней нет. При чужой долгой транзакции она откатывается целиком (`55P03`), повторный запуск безопасен.

**Повторный бэкфилл после `0022`.** Нужен установке, которая обновилась с версии до `0022`; новой – нет. Запускается сразу после обновления. Команды, порядок, сроки и проверка – `docs/deploy-shared.md`, «После обновления через 0022»; их выполняет на обновлённой базе `apps/worker/test/upgrade-data.test.ts`. Порядок: WB `wb.orders`, `wb.sales` (89 дней), `wb.order_feed` (30 дней); Ozon `ozon.postings_fbo`, `ozon.postings_fbs`; `wb.finance`, `ozon.finance` за всю историю; `mart.recompute` за всю историю. Пересчёт витрин за окна данных ждёт, пока окна выполнятся (`backfill.ts`). Дополнительная проверка после него:
```
select count(*) from mart.total_day where orders_unpriced_qty is null;   -- 0
select count(*) from mart.total_day where buyouts_unpriced_qty is null;  -- 0
select min(day), max(day), sum(orders_unpriced_qty), sum(buyouts_unpriced_qty) from mart.total_day
where orders_unpriced_qty > 0 or buyouts_unpriced_qty > 0;               -- что осталось неполным
```
Строки WB старше ~89 дней API не отдаёт: заказы остаются «без предельной цены», выкупы и возвраты – «без цены покупателя», навсегда. Периоды с ними показываются с «неполные данные»: от 2% таких штук ДРР и маржа в процентах – `null`, суммы – только известные; меньше 2% – считаются по штукам с ценой. То же – с отправлениями Ozon, которых API уже не отдаёт. Цена продавца за цену покупателя не выдаётся.

**Против двойного счёта рекламы.** Реклама может прийти дважды: в статистике кампаний и удержанием в финансах. Источник истины для `ad_spend` – статистика рекламы; удержания категории `advertising` в `payout` не входят. Для Ozon часть продвижения (например, оплата за заказ) может списываться только в начислениях – тогда она идёт в `ad_spend` из финансов. Точное правило для каждого кабинета фиксируем сверкой за закрытую неделю в M2 (критерий приёмки).

Правило в коде (M2-2, `apps/worker/src/jobs/mart.ts`, `src/jobs/ozon.ts`) **[вывод, до сверки]**:

| Кабинет | `ad_spend` | Строки журнала `advertising` |
|---|---|---|
| WB | статистика `fullstats`, только `direct` | `upd` и удержания за продвижение – вне `payout`, в `ad_spend` не добавляются (расход уже в статистике) |
| Ozon | статистика Performance (по товарам, без товара – в `ad_spend_unallocated`) **плюс** начисления `ozon_promo:…` (продвижение) **плюс** `ozon_cpo:…` (оплата за заказ) – последние только в день, когда у кабинета нет статистики CPO Performance с расходом | вся реклама – вне `payout`; `ozon_promo:…` – в `ad_spend`; `ozon_cpo:…` – в `ad_spend` только в день без CPO Performance (иначе те же деньги уже в статистике); `ozon_perf_dup:…` (списание за кампании Performance, если оно видно в начислениях) – **не** в `ad_spend` |

Performance тоже ведёт кампании с оплатой за заказ (`SEARCH_PROMO`, `paymentType = CPO`), поэтому «Оплата за заказ» в начислениях может быть теми же деньгами, что и статистика. Правило в витринах – по кабинету и дню: при статистике CPO с расходом начисления `ozon_cpo:` в `ad_spend` не добавляются, при её отсутствии – добавляются; прочее продвижение (`ozon_promo:`) добавляется всегда. Разметка типов начислений – сначала по подтверждённым `type_id` (`OZON_AD_TYPE_IDS` в `src/jobs/ozon.ts`, до живого прогона пусто), затем по названию (`classifyAccrual`, список выражений) – допущение до живых данных. Нераспределённые заказы, выкупы и рекламные заказы (без товара) входят в `account_day` и `total_day`; себестоимость таких продаж неизвестна (`cogs = null`). Сверку каждая установка делает на своих данных: за закрытую неделю сравнить расход в кабинете Performance, суммы `ozon_promo:` и `ozon_perf_dup:` из начислений и `ad_spend` витрины, а сумму начислений – с кабинетом Ozon (допуск ±1%).

**Финансы и продажи расходятся во времени.** «Выкупы» по дням – оперативные (продажи), «к перечислению» – по финансовым отчётам, которые закрываются позже. На экранах это явно подписано; маржа за последние 7 дней – предварительная.

### 2.7 Слой `ops`

```sql
create table ops.sync_run (
  id            bigserial primary key,
  source        text not null,
  job           text not null,          -- 'wb.orders', 'ozon.finance', ...
  mode          text not null check (mode in ('hourly','nightly','backfill','manual')),
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  status        text not null default 'running'
                check (status in ('running','ok','partial','skipped','error')),
  rows_raw      integer default 0,
  rows_upserted integer default 0,
  window_from   timestamptz,
  window_to     timestamptz,
  error         text                    -- message only, never headers or keys
);

create table ops.sync_cursor (
  source      text not null,
  job         text not null,
  account_id  smallint not null,
  cursor      jsonb not null,           -- {"lastChangeDate": ...} / {"rrdId": ...} / {"updatedAt":..,"nmID":..}
  updated_at  timestamptz not null default now(),
  primary key (source, job, account_id)
);

create table ops.backfill_task (
  id          bigserial primary key,
  source      text not null,
  job         text not null,
  window_from date not null,
  window_to   date not null,
  status      text not null default 'pending',  -- pending|running|done|error
  attempts    smallint not null default 0,
  rev         integer not null default 0,        -- how often the window was asked for again, 0034
  retry_at    timestamptz,                       -- mart.recompute that failed: not before this time, 0034
  unique (source, job, window_from, window_to)
);

create table ops.key_status (          -- expiry of marketplace keys, no values
  source      text primary key,         -- 'wb','ozon','ozon_perf'
  expires_at  timestamptz,
  checked_at  timestamptz not null
);

create view ops.sync_status as
select distinct on (source, job) source, job, status, finished_at, error
from ops.sync_run order by source, job, started_at desc;
```

## 3. Синхронизация

### 3.1 Воркер

- Один долгоживущий процесс `worker` (Node, TypeScript) в своём контейнере; внутри – планировщик по cron-выражениям (время – `Europe/Moscow`).
- Каждая задача (`wb.orders`, `ozon.stocks`, …) берёт `pg_try_advisory_lock(hash(job))` – две копии одной задачи не идут параллельно; не взяла блокировку – пропуск.
- HTTP-клиент на каждый источник: **белый список (метод, хост, путь)** только методов чтения из `docs/apis/*.md`; любой другой путь – исключение до сетевого запроса. Особенно важно для Ozon Performance (ключ умеет менять кампании).
- Ключи читаются из файлов-секретов, смонтированных только в контейнер воркера (раздел 7.5). В `ops.sync_run.error` – только код из закрытого списка (миграция `0011`, ограничение `sync_run_error_code`) и HTTP-статус в `ops.sync_run.http_status`; текст для людей строит `ops.sync_error_message(код, статус)`. Исходное исключение, заголовки и DSN воркер не передаёт ни в SQL, ни в логи; тело ответа – не передаёт в логи, а в SQL – только ответ на ошибку (4xx, 5xx), очищенный от секретов и обрезанный до 1000 символов, в `ops.sync_run.error_detail` (миграция `0016`). Колонка закрыта для `mpdash_app` и `mpdash_read`: это недоверенный текст для администратора.
- Ответы проверяются Zod-схемами (`passthrough` для лишних полей). Не прошла схема – `status = error`, данные не пишутся.
- Команды: `worker run` (планировщик), `worker job <name> [--from --to]` (ручной запуск), `worker backfill <source> <job> --from <date>`, `worker migrate`, `worker check-keys`.

### 3.2 Расписание (по умолчанию)

| Когда | Задачи |
|---|---|
| Каждый час, :05 | WB: заказы, продажи (курсор), лента заказов (сегодня), остатки, кампании и статистика рекламы v4 (сегодня, вчера). Ozon: отправления FBO/FBS (3 дня), остатки на складах Ozon и на своих, статистика рекламы (сегодня, вчера). Пересчёт витрин за 3 дня |
| Каждые 2 часа | WB: воронка по дням (3 дня) |
| Ночью, 03:30 МСК | WB: финансы daily за 14 дней, продажи −2 дня, воронка 7 дней, реклама 14 дней + `upd` 31 день, хранение 8 дней, возвраты, карточки, цены, отзывы. Ozon: отправления 30 дней, `analytics/data` (вчера и 7 дней назад), начисления 14 дней, товары, цены, возвраты, отзывы, отчёт рекламы по товарам 14 дней. Пересчёт витрин за 35 дней. Проверка сроков ключей. Чистка `raw`. Проверки качества (3.5) |
| Понедельник, 05:00 | WB: финансы weekly за 5 недель (сверка) |
| 5-е число месяца | Ozon: отчёт о реализации за прошлый месяц (сверка с начислениями) |

Расписание – конфиг, а не код; лимиты источников (`docs/apis/*.md`, сводные таблицы) выдерживаются с запасом.

### 3.3 Лимиты и ретраи

- Token bucket на (источник, группа методов) по лимитам из документации, с запасом 20%. Лимиты WB – на профиль продавца, общие для всех токенов [проверено].
- WB: читаем `X-Ratelimit-Remaining`; на `429` ждём `X-Ratelimit-Retry` секунд [проверено].
- Ретраи: только `429`, `5xx` и сетевые ошибки – до 5 попыток, экспоненциальная пауза 2–60 с с джиттером. `400/401/403/404` не ретраим: `401/403` – задача `error`, сигнал «проверьте ключ» на экране «Состояние». Ozon (M2-2): только `429` и `5xx`, до 3 попыток, ожидание `Retry-After`; сетевые ошибки и `401` не ретраим.
- Белый список: метод, хост, путь, query и тело запроса читаются один раз до первого `await` и отправляются ровно те, что проверены; записи белого списка заморожены.
- Задача ограничена по времени (по умолчанию 15 минут); не успела – `partial`, курсор сдвигается только по закоммиченному.

### 3.4 Идемпотентность

- Сырые ответы – дедуп по `sha256`.
- `core` – `insert … on conflict (natural key) do update … where (новые значения) is distinct from (старые)` – повтор не порождает изменений.
- Курсор сдвигается в той же транзакции, что и запись данных.
- Витрины пересчитываются целиком за диапазон дат в одной транзакции.
- Проверка: повторный запуск той же задачи с тем же окном даёт `rows_upserted = 0` (критерий приёмки M2).

### 3.5 Бэкфилл и сверка

- `worker backfill` режет период на окна по ограничениям метода (WB финансы – 1 месяц, реклама – 31 день, Ozon – 1 месяц до сверки) и кладёт их в `ops.backfill_task`; выполняется в паузах между часовыми задачами с минимальным приоритетом; переживает перезапуск. Туда же в одной транзакции с привязкой ставятся месяцы, в которых строки Ozon получили или сменили товар (`mart.recompute`): витрины старых дней идут следом без команды.
- Глубина: WB заказы и продажи – 90 дней; WB финансы – с 29.01.2024; WB воронка по дням – 7 дней; Ozon – по результатам сверки M0.
- Ночные проверки качества (результат – в `ops.sync_run` задачи `qa.*`): сумма `forPay` WB за закрытую неделю = `forPaySum` из списка отчётов; в витрине нет дней-дыр за последние 30 закрытых дней (дни раньше первого дня, который покрыл успешный пересчёт витрин, не считаются); остатки обновлены не позже 2 часов назад; ключи действуют больше 14 дней.

## 4. Веб-приложение – https://mpdash.example.com

Только смыслы и данные экранов.

### 4.1 Вход

- Supabase Auth этого же стека, **почта + пароль**. Регистрация закрыта (`GOTRUE_DISABLE_SIGNUP=true`). Учётные записи (продавец и администратор) создаёт администратор через admin API GoTrue при запуске; пароль пользователь задаёт сам по ссылке-приглашению (если подключена почта) или получает разовый пароль от владельца.
- Вход по одноразовой ссылке (magic link) – только с SMTP; у self-hosted GoTrue своей почты нет [вывод]. По умолчанию – пароль.
- Сессия – `@supabase/ssr`, cookie `Secure; HttpOnly; SameSite=Lax`. Сервер проверяет пользователя (`auth.getClaims()` по JWKS), сверяет почту с `app.allowed_user` и `sub` с учётной записью этой почты, затем читает базу ролью `mpdash_app`. Браузер к базе и к PostgREST не ходит; в браузере только публичный ключ.
- Этот же вход – на шаге согласия OAuth для MCP (раздел 6): одна учётная запись на всё.
- Вход через Telegram – мини-приложение и ссылка бота – только для строки `app.allowed_user` с привязанным `telegram_id` (`docs/web/README.md`).
- CLI и ИИ-агенты – по ссылке и 6-значному коду (RFC 8628): `mpdash login` показывает код, пользователь вводит его на `/device` или в «Подключения и API», сверяет и нажимает «Разрешить»; устройство получает ключ `mpd_…` на чтение (`docs/api/cli-login.md`).

### 4.2 Периоды

- На каждом экране три периода: **Неделя** – 7 полных суток, заканчивая вчера; **30 дней** (по умолчанию) – 30 полных суток; **90 дней** – 90 полных суток. На «Товарах», «Рекламе» и в карточках есть ещё произвольный диапазон.
- Старые ссылки `period=day` (вчера), `today` (неполный день, «данные на ЧЧ:ММ»), `month` (= 30 дней) открываются, но в выборе периода их нет. «Сводка» для такой ссылки (и для `custom`) добавляет к периодам четвёртую кнопку – «Вчера», «Сегодня» или даты; ссылка без `period`, но с `marketplace` – неделя, как в первой версии.
- **Сравнение** – с предыдущим периодом той же длины: значение, разница и разница в %. Для неполного дня – с тем же часом вчера (только заказы). Если прошлый период начинается раньше данных, изменения нет, и экран называет дату, с которой есть история.
- Фильтр: все / WB / Ozon. Вверху каждого экрана – время последней успешной синхронизации по источникам; предупреждение, если старше 3 часов.

### 4.3 Экраны

**1. Сводка.** Пять показателей за период: заказы шт, выручка в заказах ₽ (по предельной цене, 2.6), выкупы ₽, реклама ₽, ДРР. Каждый – всего, WB и Ozon, с изменением к прошлому периоду (если он загружен целиком) и пояснением в «?». Графики по дням: выручка в заказах, заказы, расход на рекламу с ДРР; круговая – доля WB и Ozon. В подсказке дня – WB, Ozon, всего и прирост к вчера. Три раскладки: «Плитки», «Сетка», «WB vs Ozon»; график рисует ECharts, день выбирается пальцем. Неполные суммы названы: «неполные данные» и сколько штук без цены. Все числа считают одни и те же функции `apps/web/src/lib/summary-v3.ts` из рядов `getDaily`. Данные: `mart.total_day`, `mart.account_day`.

**2. Товары.** Таблица по единому товару (`app.item`, раскрывается на карточки WB/Ozon): заказы шт/₽, выкупы шт/₽, % выкупа, реклама, ДРР, комиссии и логистика, к перечислению, себестоимость, маржа и маржа %, остаток, дней до нуля; сортировка, поиск по названию и артикулу, фильтры (на телефоне – шторка), сравнение с прошлым периодом; список подгружается частями. Карточка товара: фото с CDN маркетплейса, артикулы с копированием и ссылка на страницу товара, график по дням, воронка (просмотры → корзина → заказ → выкуп), кампании товара, остатки по складам, удержания по категориям, рейтинг и последние отзывы. Финансового отчёта нет за все дни периода или за часть – плитка маржи так и пишет, вместо 0 ₽. Ввод: себестоимость с датой начала действия; связка карточек WB и Ozon.

**3. Реклама.** Дашборд (`getAdsOverview`): расход, ДРР, показы, клики, CTR, CPC, CPM, корзины (только WB), заказы, CR и цены – по WB, Ozon и всего; графики по дням; рейтинги кампаний и товаров с долей расхода. Под ним кампании WB и Ozon: название, тип, статус, те же показатели, заказы и сумма заказов по предельной цене (оценка: заказы отчёта × цена товара, 2.6), ДРР кампании, сравнение. Карточка кампании: те же графики, товары кампании; день без статистики – пропуск, а не 0 ₽. Итог: общий расход, общий ДРР, расход без привязки к товару.

**4. Остатки.** Товар, склад, доступно, в пути к покупателю, в пути от покупателя, средние заказы в день за 14 дней, на сколько дней хватит, отметки «мало» (меньше 14 дней) и «нет в наличии при спросе». Итог по маркетплейсам. Остатки на складах маркетплейса и на своих складах продавца (Ozon FBS) складываются; свой склад в списке помечен «свой склад».

**5. Состояние.** Последние запуски синхронизации, ошибки, прогресс бэкфилла, результаты проверок качества, сроки действия ключей (WB – до 180 дней, Ozon Seller – каждые 3 месяца) с предупреждением за 14 дней, зарегистрированные OAuth-клиенты MCP (раздел 6.5).

**6. Ключи API.** Создать ключ REST (имя, срок до 90 дней) – полное значение показывается один раз; список ключей с префиксом, датой последнего использования; отзыв. Ссылка на документацию REST (`/api/docs`, только после входа).

**7. Подключения и API.** Поле «Код подключения» для входа CLI и агентов, готовый текст для своего агента, подключённые устройства с «Отключить», журнал запросов к REST и MCP с фильтром по устройству.

**8. Настройки.** Профиль и привязка Telegram, кабинеты WB и Ozon с последней синхронизацией, входы в «Себестоимость», «Состояние», «Ключи API», «Подключения и API», тема (системная, светлая, тёмная), «Выйти».

**Оболочка.** На компьютере – боковое меню; на телефоне и в Telegram – парящее нижнее: «Сводка», «Товары», «Реклама», «Остатки», «Настройки». Темы светлая и тёмная; пока экран грузится – заглушки той же формы. Название, логотип и цвета светлой темы – из `brand.json`; тёмная тема и цвета WB и Ozon одинаковы у всех установок.

## 5. REST API – https://mpdash.example.com/api/v1

### 5.1 Принципы

- Только `GET`, только чтение. Тот же пакет запросов `@mpdash/queries`, что у MCP и веба: одна функция – одна бизнес-операция, вход и выход описаны Zod-схемами.
- OpenAPI 3.1 генерируется из этих Zod-схем (`@hono/zod-openapi`) и коммитится в `docs/rest-api/openapi.yaml`; проверка `scripts/check.sh` – сгенерированная спека совпадает с закоммиченной.
- Документация: `docs/rest-api/README.md` (примеры `curl`) и интерактивная страница `/api/docs` – **только после входа** (автодокументация не открыта наружу). Страницу отдаёт сервис `api` (весь `/api/*` проксируется туда), доступ – по cookie сессии веба (тот же домен, проверка по JWKS) или по ключу. `GET /api/v1/openapi.json` – тоже только с ключом или сессией.
- Ошибки – JSON `{ "error": { "code": "...", "message": "..." } }` без трассировок.

### 5.2 Авторизация

- Заголовок `Authorization: Bearer mpd_<32 случайных байта base62>`. В базе – только `sha256` (`app.api_key`), сравнение за постоянное время, `last_used_at` обновляется не чаще раза в минуту.
- Ключ создаёт пользователь из `app.allowed_user` на экране «Ключи API» (`kind = manual`) или получает CLI после входа по коду (`kind = device`); срок – до 90 дней; отзыв – мгновенный. REST принимает оба вида, MCP – только `device`.
- Запрос с известным ключом пишется в журнал `app.api_event`: ключ, шаблон маршрута, статус, задержка, адрес; строки запроса, тела и самого ключа там нет.
- Лимит – 60 запросов в минуту на ключ, 10 неудачных попыток авторизации с IP в минуту → `429`.
- CORS выключен (API для серверов и агентов, не для чужих сайтов; F11).

### 5.3 Общие параметры периода

| Параметр | Значения | По умолчанию |
|---|---|---|
| `period` | `week` (7 дней), `30d` (30 дней), `90d` (90 дней), `custom`; прежние `day` (вчера), `today`, `month` (= `30d`) тоже принимаются | `week` (в кабинете – `30d`) |
| `from`, `to` | `YYYY-MM-DD`, при `period=custom`, максимум 366 дней | – |
| `compare` | `true` / `false` – добавить прошлый период той же длины | `true` |
| `marketplace` | `all`, `wb`, `ozon` | `all` |
| `limit`, `offset` | до 200 | 50, 0 |

### 5.4 Ресурсы

| Эндпоинт | Что отдаёт |
|---|---|
| `GET /api/v1/summary` | итоги периода (заказы, выкупы, возвраты, к перечислению, реклама, ДРР, маржа), разбивка по маркетплейсам, сравнение |
| `GET /api/v1/daily?metrics=orders_sum,buyouts_sum,ad_spend` | ряды по дням для графиков; фильтр `product_id` |
| `GET /api/v1/products` | таблица товаров за период; `q`, `sort`, `order` |
| `GET /api/v1/products/{id}` | карточка товара: показатели, воронка, остатки, кампании |
| `GET /api/v1/products/{id}/daily` | ряды по дням для товара |
| `GET /api/v1/ads/overview` | дашборд рекламы: все метрики по WB, Ozon и всего, по дням, изменение, рейтинги кампаний и товаров; `top` |
| `GET /api/v1/ads/campaigns` | кампании с показателями; `status` |
| `GET /api/v1/ads/campaigns/{marketplace}/{campaign_id}` | кампания по дням и по товарам |
| `GET /api/v1/stocks` | остатки по товарам и складам; `low_only`, `days_threshold` |
| `GET /api/v1/finance/breakdown` | удержания и начисления по категориям |
| `GET /api/v1/reviews` | отзывы; `product_id`, `rating_max` (текст помечен как недоверенный) |
| `GET /api/v1/sync/status` | свежесть данных по источникам, ошибки, сроки ключей |
| `GET /api/v1/metrics` | словарь метрик: название, формула, единица |
| `GET /api/v1/whoami` | чей это ключ: имя, вид, область, владелец, срок |

Ответы – JSON с `period {from, to}`, `compare_period`, `currency: "RUB"`, `data`, `generated_at`, `data_fresh_at`.

## 6. MCP-сервер – https://mpdash-mcp.example.com/mcp

### 6.1 Транспорт и инструменты

- Streamable HTTP, один эндпоинт `/mcp`. Сервер – тот же процесс `api`, что и REST (Hono + `@modelcontextprotocol/sdk`), отдельный vhost.
- Все инструменты – только чтение, аннотация `readOnlyHint: true`, имена snake_case, параметры периода – как в 5.3. Каждый инструмент возвращает `structuredContent` (JSON по Zod-схеме) и короткий текст-резюме. Если часть заказов или выкупов без цены, резюме говорит, скольких штук не хватает в сумме.

| Инструмент | Что делает |
|---|---|
| `get_summary` | итоги периода со сравнением и разбивкой WB/Ozon |
| `get_daily_series` | ряды метрик по дням (всего или по товару) |
| `list_products` | товары за период с сортировкой и поиском |
| `get_product` | карточка товара: показатели, воронка, остатки, кампании |
| `get_ads_overview` | дашборд рекламы: метрики, дни, изменение, рейтинги |
| `list_ad_campaigns` | кампании с расходом, заказами, ДРР |
| `get_ad_campaign` | кампания по дням и товарам |
| `get_stocks` | остатки и «дней хватит», фильтр «мало» |
| `get_finance_breakdown` | удержания и начисления по категориям |
| `list_reviews` | отзывы (текст обёрнут как недоверенные данные) |
| `get_sync_status` | свежесть данных и ошибки синхронизации |
| `get_metric_definitions` | формулы метрик (ДРР, маржа, выкуп) |
| `search`, `fetch` | поиск по товарам и кампаниям и получение записи по ID – формат, который ChatGPT использует для deep research [проверено: OpenAI рекомендует пару `search`/`fetch` для deep research] |

Произвольного SQL нет.

### 6.2 Требования спецификации MCP (ревизия 2026-07-28)

По https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization [проверено]:

- MCP-сервер – ресурс-сервер OAuth 2.1; **обязателен** Protected Resource Metadata (RFC 9728) с полем `authorization_servers`.
- Discovery: в `401` – заголовок `WWW-Authenticate` с `resource_metadata`, и/или документ по well-known: `https://mpdash-mcp.example.com/.well-known/oauth-protected-resource/mcp` или `/.well-known/oauth-protected-resource`. Делаем оба.
- Сервер авторизации публикует RFC 8414 или OIDC Discovery.
- Регистрация клиента: **CIMD (Client ID Metadata Documents) – SHOULD**, DCR (RFC 7591) – MAY и **помечен устаревшим**, оставлен для совместимости; ещё – предрегистрация.
- PKCE обязателен; клиенты передают `resource` (RFC 8707) в запросах авторизации и токена.
- Сервер **обязан** проверять, что токен выпущен для него (audience), неверный или просроченный – `401`; чужие токены не принимать и не пробрасывать дальше.
- `iss` в ответе авторизации (RFC 9207) – SHOULD для сервера авторизации, клиенты проверяют, если сервер объявил `authorization_response_iss_parameter_supported`.

### 6.3 Требования клиентов

- **ChatGPT** [проверено, https://developers.openai.com/apps-sdk/build/auth и https://developers.openai.com/api/docs/mcp]: нужен PRM на MCP-сервере; метаданные сервера авторизации с `code_challenge_methods_supported: ["S256"]`; регистрация – CIMD (приоритет), DCR (`registration_endpoint`) или заранее созданный клиент; `resource` передаётся в авторизации и токене, токен без нужного audience – отклонять. Redirect URI: если сервер авторизации поддерживает RFC 9207 (`iss`) – `https://chatgpt.com/connector_platform_oauth_redirect`, иначе – `https://chatgpt.com/connector/oauth/{callback_id}`. Подключение: ChatGPT → Plugins → «+» → **Add custom MCP server** → URL с `/mcp` → авторизация → «Create as a plugin». Правила аккаунта и рабочего пространства применяются (какой тариф нужен – не проверено).
- **Claude Code** [проверено, https://code.claude.com/docs/en/mcp]: `claude mcp add --transport http mpdash https://mpdash-mcp.example.com/mcp`, вход – `/mcp` или `claude mcp login mpdash`; callback – `http://localhost:<случайный порт>/callback` (фиксируется `--callback-port`); работает с DCR или с `--client-id`; проверяет `iss`; токен-эндпоинт только HTTPS.
- **Claude.ai / Desktop** [по поисковой выдаче support.claude.com и claude.com/docs/connectors, страницы не открыты]: фиксированный callback `https://claude.ai/api/mcp/auth_callback`; по умолчанию DCR («Register automatically») или свой OAuth-клиент.

### 6.4 Сервер авторизации: Supabase Auth OAuth 2.1 Server

**Может ли MCP опираться на Supabase Auth – да, с оговорками.** Что проверено:

- Supabase Auth умеет быть сервером OAuth 2.1 и OIDC: authorization code + **PKCE**, refresh-токены, **DCR**, OIDC discovery, JWKS; Supabase прямо описывает этот сценарий для MCP [проверено, https://supabase.com/docs/guides/auth/oauth-server, …/mcp-authentication].
- **Статус – бета** [проверено, https://supabase.com/docs/guides/auth/oauth-server/getting-started].
- Self-hosted: в официальном `docker/docker-compose.yml` есть (закомментированные) переменные `GOTRUE_OAUTH_SERVER_ENABLED`, `GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH`, `GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION` [проверено, compose в `supabase/supabase` master]; в коде GoTrue – `OAuthServerConfiguration {Enabled, AllowDynamicRegistration, AuthorizationPath, AuthorizationTTL=10m, DefaultScope=email}` и лимит `RATE_LIMIT_OAUTH_DYNAMIC_CLIENT_REGISTER` (10 по умолчанию) [проверено, `internal/conf/configuration.go`].
- Экран согласия делаем сами: Supabase перенаправляет на «ваш authorization UI» (`authorization_path`) [проверено]. У нас – `https://mpdash.example.com/oauth/consent` в веб-приложении.
- Токены – обычные JWT Supabase с `user_id`, `role`, `client_id`; `aud` по умолчанию `authenticated`; `aud` меняется Custom Access Token Hook [проверено, https://supabase.com/docs/guides/auth/oauth-server/token-security].
- Для OAuth рекомендованы асимметричные ключи (RS256/ES256), для ID-токенов OIDC – обязательны [проверено]; в compose `GOTRUE_JWT_KEYS` закомментирован – включаем.
- Discovery у облака: `https://<ref>.supabase.co/.well-known/oauth-authorization-server/auth/v1` [проверено]. У нас ожидается `https://mpdash.example.com/.well-known/oauth-authorization-server/auth/v1` [вывод – проверить в M3].

Чего в документации Supabase **нет** (по прочитанным страницам): поддержки CIMD, параметра `resource` (RFC 8707), параметра `iss` (RFC 9207). Следствия [вывод]:

- регистрация клиентов – через **DCR** (ChatGPT, Claude.ai и Claude Code его поддерживают);
- ChatGPT будет использовать redirect с `callback_id` – это нормально;
- audience выставляем хуком: если в токене есть `client_id` (выдан OAuth-клиенту) – `aud = "https://mpdash-mcp.example.com/mcp"` (равен `resource` из PRM, M3-2: функция `app.mcp_access_token_hook`, миграция `0017`); обычная сессия веба остаётся `authenticated`, и MCP её не примет.

### 6.5 Поток и проверки

1. Клиент без токена → `401` с `WWW-Authenticate: Bearer resource_metadata="https://mpdash-mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="openid email"`.
2. PRM: `{"resource": "https://mpdash-mcp.example.com/mcp", "authorization_servers": ["https://mpdash.example.com/auth/v1"], "scopes_supported": ["openid","email"], "resource_documentation": "https://mpdash.example.com/api/docs"}`.
3. Клиент читает метаданные GoTrue, регистрируется по DCR, открывает браузер с PKCE.
4. GoTrue → `/oauth/consent`: пользователь входит (тот же логин, что в веб) и подтверждает. **Если почты нет в `app.allowed_user` – только «Отказать».** Экран показывает имя клиента, его redirect URI и запрашиваемые права.
5. Токен → MCP. MCP проверяет: подпись по JWKS, `iss = https://mpdash.example.com/auth/v1`, `aud = https://mpdash-mcp.example.com/mcp`, `exp`, наличие `client_id`, затем пользователя: `sub` или почта в `MPDASH_MCP_ALLOWED_USERS` и почта в `app.allowed_user`. Неверный токен – `401`, верный токен чужого пользователя – `403` (M3-2, `docs/mcp/README.md`).
6. Второй способ входа – ключ устройства `mpd_…` (`mpdash login`, затем `mpdash mcp`): только `kind = device`, владелец ключа – в `app.allowed_user` и в `MPDASH_MCP_ALLOWED_USERS`, проверка в базе на каждый запрос.
7. В базу MCP ходит своей ролью `mpdash_mcp`; токен пользователя никуда дальше не передаётся (требование спецификации).

Риски DCR и меры: зарегистрироваться может кто угодно, но получить токен – только пользователи из `app.allowed_user` через экран согласия; лимит регистраций GoTrue; список клиентов на экране «Состояние» и ночной отчёт о новых клиентах; доступ отзывается удалением клиента. Опционально (M5) – фильтр перед `/auth/v1/oauth/clients/register`, пропускающий только redirect URI доменов `chatgpt.com`, `claude.ai` и `localhost`.

**План Б**, если бета Supabase не заработает с ChatGPT или Claude в M3: свой сервер авторизации внутри процесса `api` (проверенная библиотека OAuth 2.1 с PKCE, DCR и CIMD), а вход пользователя – через ту же сессию Supabase Auth. Решение – по итогам M3, с ревью.

## 7. Стек и хостинг

### 7.1 Стек – TypeScript

| Часть | Выбор |
|---|---|
| Монорепо | pnpm workspaces: `apps/web`, `apps/api` (REST + MCP), `apps/worker`, `packages/queries`, `packages/db`, `packages/sources` (клиенты WB/Ozon) |
| Веб | Next.js (App Router, standalone), `@supabase/ssr` |
| REST + MCP | Hono + `@hono/zod-openapi`, `@modelcontextprotocol/sdk` |
| Воркер | Node, `undici` (HTTP), планировщик cron |
| База | `postgres` (postgres.js) + SQL-миграции; типы – сгенерированные из схемы |
| Валидация | Zod на всех границах (ответы API, параметры REST/MCP, формы) |
| Тесты | Vitest; интеграционные тесты против Postgres в Docker и записанных ответов API (без живых ключей) |

**Почему TypeScript, а не Python FastAPI** [вывод]: один язык на веб, REST, MCP и воркер – общий пакет запросов и общие Zod-схемы без дублирования моделей; эталонный MCP SDK и примеры авторизации MCP – на TypeScript; `@supabase/ssr` и готовые блоки Supabase для экрана согласия – под Next.js. FastAPI дал бы pydantic и удобный pandas, но потребовал бы второй язык для веба.

Новые зависимости – с обоснованием в одну строку в каждом PR.

### 7.2 Сервер

Нужен VPS с Ubuntu 24.04: от 4 ядер, от 6 ГБ свободной памяти, от 30 ГБ свободного диска. На нём могут работать и другие сервисы, поэтому система от них изолирована.

**Основной вариант – `deploy/shared/`** (`docs/deploy-shared.md`): один compose-проект `mpdash` на системном Docker, данные в `/srv/mpdash`, лимиты памяти и CPU на каждый сервис, порты только `127.0.0.1`, отдельные сети и правила файрвола `mpdash-fw`, чтобы контейнеры не видели другие сервисы хоста.

**Дополнительный вариант – rootless Docker** (`docs/deploy-rootless.md`), если на сервере нельзя пользоваться системным Docker:

- Всё – под системным пользователем `mpdash` (uid 1002, `/home/mpdash`).
- Пользователь не входит в группу `docker` (она равна root на всём сервере); демон Docker – свой, пользовательский. Требования по документации Docker: cgroup v2 и systemd (иначе `--memory`, `--cpus` игнорируются), `loginctl enable-linger`, для `cpu` и `io` нужна делегация `Delegate=cpu cpuset io memory pids` [проверено, https://docs.docker.com/engine/security/rootless/tips/#limiting-resources]. Делегация ставится drop-in **только для этого пользователя** – `/etc/systemd/system/user@1002.service.d/delegate.conf`.
- **Общий потолок** на весь стек – свойства slice пользователя: `systemctl set-property user-1002.slice MemoryMax=4G MemoryHigh=3584M CPUQuota=300% TasksMax=2048`. Плюс `mem_limit`/`cpus` на каждый сервис в compose.
- Порты контейнеров – **только `127.0.0.1`**; наружу – только Caddy (80/443).

### 7.3 Состав Supabase и память

Официальный compose (ветка master на 27.11.2026) [проверено]: `studio`, `api-gw` (**Envoy**, Kong – опционально), `auth` (GoTrue v2.199.0), `rest` (PostgREST v14), `realtime`, `storage`, `imgproxy`, `meta`, `functions` (edge-runtime), `db` (Postgres 17), `supavisor`. Logflare и Vector в базовую конфигурацию больше не входят. Минимум для всех компонентов – 4 ГБ RAM и 2 ядра; ненужные `realtime`, `storage`, `imgproxy`, `functions` можно удалить вместе с зависимостями [проверено, https://supabase.com/docs/guides/self-hosting/docker].

| Сервис | Нужен | Лимит памяти [вывод – оценка, проверить `docker stats` в M1] | Порт |
|---|---|---|---|
| `db` | да | 1536M (`shared_buffers=384MB`) | без порта на хосте |
| `auth` | да (вход в веб + OAuth MCP) | 256M | внутри сети |
| `api-gw` (Envoy) | да – маршрут `/auth/v1` | 256M | `127.0.0.1:18000` |
| `rest` (PostgREST) | оставляем: шлюз ждёт его маршруты; наружу закрыт | 128M | внутри сети |
| `meta` + `studio` | по требованию (`profiles: [admin]`), только через SSH-туннель к `127.0.0.1:18000` и маршрут `/` шлюза с basic auth | 256M + 768M | **без порта на хосте**: loopback общий для всех пользователей сервера, а своего входа у Studio нет |
| `realtime`, `storage`, `imgproxy`, `functions` | **удаляем** | – | – |
| `supavisor` | **удаляем** (наши сервисы ходят в `db` напрямую по сети compose; он же публиковал 5432 и 6543 на хост) | – | – |
| `web` (Next.js) | да | 512M | `127.0.0.1:18100` |
| `api` (REST + MCP) | да | 384M | `127.0.0.1:18200` |
| `worker` | да | 512M | без порта |

Итого без Studio – около 3,6 ГБ потолка, обычная работа – заметно меньше; со Studio – около 4,6 ГБ, поэтому Studio запускаем только на время работы и в пределах общего `MemoryMax`.

Обязательно в `.env` стека: свои `POSTGRES_PASSWORD` и отдельные пароли `AUTH_ADMIN_DB_PASSWORD` (`auth`), `AUTHENTICATOR_DB_PASSWORD` (`rest`) – суперпользователь по сети compose не входит (`pg_hba.conf`), `JWT_SECRET`/`JWT_KEYS` (асимметричные), ключи шлюза, `API_EXTERNAL_URL=https://mpdash.example.com/auth/v1` (с `/auth/v1`, как в upstream: это же `iss` токенов, см. 6.5), `SITE_URL=https://mpdash.example.com`, порт шлюза `127.0.0.1:18000` (в upstream порт слушает все интерфейсы – в `deploy/compose.yml` привязан к `127.0.0.1`), `GOTRUE_DISABLE_SIGNUP=true`, вход по паролю выключен (`GOTRUE_EXTERNAL_EMAIL_ENABLED=false`), `GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH=/oauth/consent`; `GOTRUE_OAUTH_SERVER_ENABLED` и `GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION` – `false` до M3 (экрана согласия и MCP ещё нет), в M3 – `true`.

### 7.4 Caddy и домены

- DNS: два поддомена (кабинет и MCP) – A-записи на сервер, без проксирования (DNS-only): сертификаты выпускает Caddy.
- Отдельный файл `/etc/caddy/sites/mpdash.caddy` (в git репозитория: `deploy/caddy/mpdash.caddy`, S11). Чужие vhost не трогаем; если в главном Caddyfile нет импорта `sites/`, это одна строка с конкретным файлом `import sites/mpdash.caddy` (не маска) – только с OK владельца, затем `caddy validate` и `systemctl reload caddy` (reload, не restart). root ставит файл из своей копии, сверенной по sha256 с проверенным коммитом, а не из рабочего дерева `mpdash` (`docs/deploy-rootless.md`).

Источник истины – `deploy/caddy/mpdash.caddy` (его проверяют `caddy adapt`, `caddy fmt` и `deploy/tests/test-caddy-routes.sh` в `scripts/check.sh`). Что в нём после M1:

- внутренности Supabase (`/rest/v1`, `/pg/*`, `/storage/*`, `/realtime/*`, `/functions/*`, `/graphql/*`) – 404 на **обоих** хостах;
- `/auth/v1/*` на основном домене уходит в шлюз `127.0.0.1:18000`, кроме закрытых (404): `signup`, `otp`, `magiclink`, `recover`, `invite`, `resend`, `admin/*`, OAuth (`/auth/v1/oauth/*` и метаданные – до M3), `token?grant_type=password`, тело формы или multipart у `/auth/v1/token` (GoTrue читает `grant_type` через `FormValue`, тело формы перекрывает query), любой `grant_type` кроме `refresh_token` и `pkce`, любой метод `/auth/v1/user` кроме чтения;
- всё остальное на обоих хостах – `503`: `web` (M4) и `api` (M3) ещё не запущены, а свободные порты `18100`/`18200` мог бы занять любой локальный пользователь. В M3/M4 `reverse_proxy` на них возвращается вместе с проверкой, что порт слушает наш контейнер.

Почему не прежний вариант с `handle` + `respond @blocked 404`: он не парсился (`Unexpected next token after '{'`), а с исправленным синтаксисом `respond` стоит в порядке директив Caddy после `handle`, поэтому `/rest/v1/` уходил в веб с ответом 200. Внутри `route` правила срабатывают строго сверху вниз.

**`/.well-known` – что сделать в M3.** До M3 метаданные OAuth закрыты (404), наружу из `/.well-known` идёт только `/auth/v1/.well-known/jwks.json`. В M3 вместе с `OAUTH_SERVER_ENABLED=true` открыть: `/auth/v1/.well-known/oauth-authorization-server`, `/auth/v1/.well-known/openid-configuration` и `/.well-known/oauth-authorization-server/auth/v1` (RFC 8414, точный путь; шлюз Envoy upstream маршрутизирует их в GoTrue). Любой другой `/.well-known/*` на основном домене в шлюз не идёт: маршрут `/` шлюза – это Studio, его наружу не пускаем. `/.well-known/openid-configuration/auth/v1` у Envoy маршрута не имеет; если клиенту MCP он понадобится – `rewrite` на `/auth/v1/.well-known/openid-configuration` и тест маршрута. PRM (`/.well-known/oauth-protected-resource` и `…/mcp`) отдаёт сервис `api` на `mpdash-mcp.example.com`. В M3 проверить на живом стеке ответы этих путей, что `issuer` равен `https://mpdash.example.com/auth/v1`, и дополнить `deploy/tests/test-caddy-routes.sh`.

CSP задаёт само Next.js-приложение.

### 7.5 Секреты

- Ключи маркетплейсов лежат на сервере файлами (папка 700, файлы 600, S8): `wildberries-api.key`, `ozon-seller-api.env`, `ozon-performance-api.env`. В контейнер воркера – монтирование только для чтения; веб, `api` и Supabase их не видят.
- Секреты стека Supabase (`.env`, пароли ролей) генерируются на сервере, не покидают его, в git не попадают.

### 7.6 Деплой

- Образ приложения собирается не на боевом сервере (`deploy/shared/build-images.sh`) и переносится архивом с sha256; выкладка – `deploy/shared/up.sh`: проверки, дамп базы, миграции, запуск, смоук. Откат – `deploy/shared/rollback.sh`.
- Бэкапы (S9, S10): `pg_dump` перед каждой миграцией с проверкой восстановления; в rootless-варианте – ещё и ночной таймер с 7 копиями. Без публичного ключа `age` дампы не шифруются – для копий вне сервера шифрование обязательно. Раз в месяц – учебное восстановление.
- Другие сервисы хоста не трогаем: никаких изменений в чужих юнитах и чужих Caddy-файлах.

## 8. Безопасность – чек-лист

Номера пунктов (S – сервер, A – приложение, K – ключи, F – фронтенд, G – ИИ-агенты) встречаются и в комментариях кода. «Где» – раздел этого документа или этап.

| Пункт | Как закрываем | Где |
|---|---|---|
| S1, S2, S3, S5, S6, S14 | Общие настройки сервера (ssh по ключу, файрвол 22/80/443, автообновления, fail2ban) – делает владелец сервера | M5 (аудит) |
| S4 | Все контейнеры – `127.0.0.1`, у `db` нет порта на хосте, supavisor удалён | 7.2, 7.3, M1 |
| S7 | Всё под `mpdash`, rootless Docker | 7.2, M1 |
| S8 | Секреты 700/600 | 7.5, M1 |
| S9, S10 | Шифрованный бэкап вне сервера, учебное восстановление | 7.6, M1, M5 |
| S11 | Caddy-файл в git, reload с `validate` | 7.4 |
| S12 | Оповещения: падение сервиса, ошибки синхронизации, кончается диск – экран «Состояние» + сообщение администратору | 3.5, 4.3, M5 |
| S13 | Логи контейнеров 30 дней (`json-file` с ротацией) | M5 |
| A1 | Данные одного продавца, но каждый запрос проверяет пользователя/ключ; объекты отдаются только из схем mpdash | 5.2, 6.5 |
| A2 | Лимиты на вход, REST-ключи, регистрацию OAuth-клиентов | 5.2, 6.5 |
| A3 | `/api/docs` и `openapi.json` – только после входа или с ключом | 5.1 |
| A4 | RLS на всех таблицах, у `anon`/`authenticated` прав нет | 2.1, 2.2 |
| A5 | SSL до базы не нужен (база не выходит из сети compose); 2FA – у владельцев аккаунтов GitHub/хостинга | M5 |
| A6, A7, A8, F6, F13 | Неприменимо: нет платежей и вебхуков | – |
| A9 | Ошибки без трассировок | 5.1 |
| A10 | Неприменимо (Python не используем); аналог – F8, F9 | – |
| K1 | Реестр ключей – у администратора | 7.5 |
| K2, K3, K4 | `.gitignore` (`*.key`, `.env`, `secrets/`), gitleaks в `scripts/check.sh`, secret scanning в GitHub | M1, M5 |
| K5, K6 | Ключи маркетплейсов только чтение (WB бит 30, Ozon «Admin read only»); Performance без read-only – белый список путей | 1.2, 3.1 |
| K7 | Неприменимо: платных ИИ-ключей у системы нет | – |
| K8 | Ozon – каждые 3 месяца (требование Ozon), WB – до 180 дней, REST-ключи до 90 дней; напоминания на экране «Состояние» | 4.3, 7.5 |
| K10, K11 | Ключи только в контейнере воркера, не в логах и не в `ops` | 3.1, 7.5 |
| K12, K13 | Что делать, если ключ утёк, – `INSTRUCTION.md`, разделы 15 и 16 | M5 |
| F1, F2 | CSP в Next.js, HSTS и прочие заголовки – в Caddy | 7.4, M4 |
| F3, F4, F5 | В браузере только публичный ключ Supabase, без `NEXT_PUBLIC_` секретов | 4.1, M4 |
| F7, F8, F9 | Минимум сторонних скриптов, lock-файл, `pnpm install --frozen-lockfile`, `pnpm audit` в `check.sh` | M4, M5 |
| F10, F14 | Сессия – httpOnly cookie, ничего чувствительного в `localStorage` | 4.1 |
| F11 | CORS выключен | 5.2 |
| F12 | Наружу не отдаются `.env`, `.git`, source maps | 7.4, M4 |
| G1 | Ни у одного компонента нет «трёх ног»: воркер видит ключи и чужой текст (отзывы), но не LLM и наружу ничего не отправляет, кроме чтения API; MCP отдаёт данные LLM, но не видит ключей и не умеет писать | 3.1, 6 |
| G2, G9 | MCP и REST – роль `mpdash_read`, только чтение, без `raw` | 2.2 |
| G3 | Записи и денег в системе нет | – |
| G4 | Тексты отзывов в MCP/REST помечены как недоверенные данные | 5.4, 6.1 |
| G5, G6 | Папку секретов на сервере читает только root; у системы свой пользователь | 7.5 |
| G8 | MCP-сервер свой, код в этом репозитории | 6 |
| G10 | Журнал вызовов MCP и REST (инструмент, параметры, пользователь, время) – 30 дней | M3 |

## 9. Наблюдаемость

- Структурные логи JSON из `web`, `api`, `worker` (без ключей и токенов), ротация `json-file` 30 дней.
- `GET /api/v1/sync/status` и `get_sync_status` – машиночитаемое состояние (принцип Agent Native: агент видит систему программно).
- Ночная сводка в `ops`: неудачные задачи, дыры в данных, сроки ключей, новые OAuth-клиенты.

## 10. Риски

- Ozon: часть параметров и лимитов не сверена на живом ключе (`docs/apis/ozon-seller.md`, «Статус проверки»).
- Supabase OAuth Server – бета; нет CIMD, `resource`, `iss` – работаем через список клиентов и хук `aud`; есть план Б.
- Глубина истории: WB – 90 дней заказов, 7 дней воронки; Ozon `analytics/data` без Premium, возможно, 3 месяца и мало запросов в сутки.
- Если сервер общий с другими сервисами, изменения системного уровня (Caddy import, файрвол) делать с планом отката.

## 11. Источники (открыты 27.11.2026)

- WB: https://dev.wildberries.ru/openapi/api-information, …/reports, …/documents-and-accounting, …/promotion, …/analytics, …/item-management, …/customer-communication
- Ozon (официальный канал уведомлений Seller API): https://t.me/s/OzonSellerAPI, сообщения 474–738
- MCP: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization, …/authorization/client-registration, …/authorization/authorization-server-discovery; https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization (PKCE)
- OpenAI: https://developers.openai.com/apps-sdk/build/auth, https://developers.openai.com/api/docs/mcp, https://developers.openai.com/plugins/deploy/connect-chatgpt
- Claude Code: https://code.claude.com/docs/en/mcp
- Supabase: https://supabase.com/docs/guides/auth/oauth-server, …/oauth-server/getting-started, …/oauth-server/mcp-authentication, …/oauth-server/token-security, https://supabase.com/docs/guides/self-hosting/docker, https://raw.githubusercontent.com/supabase/supabase/master/docker/docker-compose.yml, https://raw.githubusercontent.com/supabase/auth/master/internal/conf/configuration.go
- Docker rootless: https://docs.docker.com/engine/security/rootless/tips/, https://docs.docker.com/engine/security/rootless/troubleshoot/
- Не открыты (антибот или блок): https://docs.ozon.ru/api/seller/, https://docs.ozon.ru/api/performance/, https://dev.ozon.ru/; страницы Claude.ai о коннекторах – только поисковая выдача.
