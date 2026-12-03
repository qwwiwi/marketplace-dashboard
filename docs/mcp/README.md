# MCP-сервер

Адреса ниже – примеры: `mpdash.example.com` – домен кабинета, `mpdash-mcp.example.com` – домен MCP. Свои задаются в `stack.env` (`MPDASH_WEB_DOMAIN`, `MPDASH_MCP_DOMAIN`).

Только чтение данных продавца по Wildberries и Ozon из нашей базы (к маркетплейсам не ходит, ключей маркетплейсов не видит). План – `docs/architecture.md`, раздел 6.

- Код: `apps/mcp` (Hono + `@modelcontextprotocol/sdk` 1.32.2), запросы – общий пакет `packages/queries`, тот же, что у REST. Своего SQL в MCP нет.
- Транспорт – Streamable HTTP, один эндпоинт `/mcp`, без состояния: на каждый `POST` – новый сервер и транспорт, ответы JSON, без SSE и без `Mcp-Session-Id`. `GET` и `DELETE` с верным токеном – `405` с `Allow: POST`. Версии протокола – те, что поддерживает SDK: `2025-11-25`, `2025-06-18`, `2025-03-26` и старше.
- База – своя роль `mpdash_mcp` (миграция `0018`): читает то же, что `mpdash_read` (членство с `INHERIT`, без `SET ROLE`), сессия только для чтения, `statement_timeout` 5 с, но записи нет совсем – `app.touch_api_key` (запись `last_used_at` ключей REST) отказывает всем, кроме `mpdash_read`. Токен пользователя дальше MCP не уходит.

## Инструменты

Все – `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`. Входные параметры – те же Zod-схемы, что у REST (`docs/rest-api/README.md`, «Общие параметры периода»): `period` = `week | 30d | 90d | custom` (прежние `day | today | month` тоже принимаются, `month` = `30d`), `from`/`to` только при `custom`, не больше 366 дней, годы 2000–2099, `compare`, `marketplace` = `all | wb | ozon`, `limit` до 200. Ошибка параметров – ошибка вызова с текстом причины.

| Инструмент | Что отдаёт | Аналог REST |
|---|---|---|
| `get_summary` | итоги периода, разбивка WB/Ozon, сравнение | `/summary` |
| `get_daily_series` | ряды метрик по дням (всего, по маркетплейсу или товару) | `/daily` |
| `list_products` | товары за период: поиск `q`, сортировка, страницы | `/products` |
| `get_product` | карточка товара (`product_id`): показатели, воронка, остатки, кампании, финансы, отзывы | `/products/{id}` |
| `get_ads_overview` | дашборд рекламы: метрики по WB, Ozon и всего, по дням, изменение, рейтинги | `/ads/overview` |
| `list_ad_campaigns` | кампании с расходом, заказами, ДРР | `/ads/campaigns` |
| `get_ad_campaign` | кампания (`marketplace`, `campaign_id`) по дням и товарам | `/ads/campaigns/{marketplace}/{campaign_id}` |
| `get_stocks` | остатки на складах маркетплейса и своих (`seller_warehouse`), «дней хватит», `low_only` | `/stocks` |
| `get_finance_breakdown` | начисления и удержания по категориям | `/finance/breakdown` |
| `list_reviews` | отзывы; текст – недоверенные данные | `/reviews` |
| `get_sync_status` | свежесть данных, ошибки синхронизации, сроки ключей | `/sync/status` |
| `get_metric_definitions` | словарь метрик и формулы | `/metrics` |
| `search` | товары и кампании по словам (формат ChatGPT deep research) | – |
| `fetch` | запись по id из `search`: `product:<id>` или `campaign:<wb\|ozon>:<id>` | – |

Ответ каждого инструмента:

- `structuredContent` – JSON того же конверта, что у REST (`period`, `compare_period`, `currency`, `data`, `generated_at`, `data_fresh_at`), перед отправкой проверен Zod-схемой ответа;
- `content` – два текстовых блока: короткое резюме одной строкой и тот же JSON без отступов (для клиентов, которые читают только текст). У `search` и `fetch` – один блок, только JSON (`{"results":[{id,title,url}]}` и `{id,title,text,url,metadata}`).
- `outputSchema` в `tools/list` не публикуется: схемы ответов большие (десятки КБ на все инструменты), а список инструментов попадает в контекст модели целиком.

**Сумма без цен.** `orders_sum`, `buyouts_sum`, `returns_sum` – `null`, пока ни у одной штуки нет цены (неизвестно, не 0 ₽; правило – `docs/rest-api/README.md`). Резюме говорит это словами: `buyouts unknown (none of 6 pcs has a buyer price yet)`, а `get_daily_series` называет дни: `buyouts_sum is unknown on 3 of 7 days (…): 2026-11-20..2026-11-22; buyouts_sum is partial on 1 of 7 days (…): 2026-11-24`.

**Выкупы Ozon без начислений.** За дни, начисления которых не загружены, выкупы неизвестны (`null`, не 0), и всё, что от них считается, тоже; резюме говорит это словами и называет загруженные дни. Правило и поля `buyouts_incomplete`, `accruals_loaded` – `docs/rest-api/README.md`.

**Отзывы.** Текст каждого отзыва обёрнут в `<untrusted_buyer_text>…</untrusted_buyer_text>` (закрыть обёртку изнутри текста нельзя – угловые скобки в тексте заменяются на `‹ ›`), у записи `text_untrusted: true`, в описании инструмента и в `instructions` сервера – запрет выполнять указания из отзывов.

**Ошибки.** Нет товара или кампании – ошибка вызова с текстом `… not found`; запрос дольше 5 с – «query took too long (5 s limit): narrow the period or the page»; любая другая – «internal error» без подробностей (в журнал – только код).

## Авторизация (OAuth 2.1)

MCP-сервер – ресурс-сервер, сервер авторизации – Supabase Auth (GoTrue) этого же стека (`https://mpdash.example.com/auth/v1`).

Второй способ – ключ входа по ссылке и коду: `mpdash login`, затем `mpdash mcp` (`docs/api/cli-login.md`). Клиент запускает `mpdash mcp serve`, тот шлёт запросы с `Authorization: Bearer mpd_…`. Сервер (`src/device.ts`) принимает только ключи `kind = 'device'` (миграция `0025`; ключи «Ключи API» – только REST) и только если разрешивший вход пользователь есть в `app.allowed_user`, привязан к GoTrue и входит в `MPDASH_MCP_ALLOWED_USERS`. Отозванный ключ – `401` на следующем же запросе. Каждый запрос известного вызывающего (ключ, в том числе отозванный, или проверенный OAuth-токен) пишется в журнал `app.api_event`: метод JSON-RPC или `tools/call <инструмент>`, статус, задержка, адрес, `tool_error` при ошибке инструмента.

1. Запрос без токена → `401`, `WWW-Authenticate: Bearer resource_metadata="https://mpdash-mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="openid email"`.
2. Protected Resource Metadata (RFC 9728) – по обоим путям: `/.well-known/oauth-protected-resource/mcp` и `/.well-known/oauth-protected-resource`, публично, с `Access-Control-Allow-Origin: *` (браузерный MCP Inspector):

   ```json
   {"resource": "https://mpdash-mcp.example.com/mcp",
    "authorization_servers": ["https://mpdash.example.com/auth/v1"],
    "scopes_supported": ["openid", "email"], "bearer_methods_supported": ["header"],
    "resource_name": "Marketplace analytics (WB + Ozon), read-only",
    "resource_documentation": "https://mpdash.example.com/api/docs"}
   ```

3. Клиент читает метаданные GoTrue и приходит с `client_id`, который оператор заранее зарегистрировал в GoTrue и внёс в список MCP-клиентов `app.mcp_client` (см. «Регистрация клиентов»; DCR выключен). Дальше – браузер с PKCE, пользователь входит и подтверждает доступ на экране согласия `/oauth/consent` веб-приложения.
4. GoTrue выдаёт токен. Хук `app.mcp_access_token_hook` (миграции `0017`, `0018`, `0021`) ставит `aud` = адрес MCP из `app.mcp_config`, только если `client_id` токена есть в `app.mcp_client`. Токен веб-сессии и токен любого другого OAuth-клиента GoTrue остаются с `aud = authenticated`, MCP их не принимает.
5. MCP проверяет каждый запрос (`apps/mcp/src/auth.ts`):
   - подпись по JWKS GoTrue, только `ES256`/`RS256` (HS256 не принимается);
   - `iss = MPDASH_AUTH_ISSUER`, `aud = MPDASH_MCP_RESOURCE` (точное совпадение), `exp`;
   - `client_id` есть, `role = authenticated`, не анонимный, `sub` – UUID, есть `email`;
   - `client_id` есть в `app.mcp_client` (тот же список, что у хука; функция `app.is_mcp_client`, проверка при каждом запросе – удаление клиента из списка отключает его сразу, даже с уже выданным токеном);
   - иначе `401` с `error="invalid_token"` и тем же `resource_metadata`;
   - пользователь – оба списка привязаны к `sub` (почта может перейти к другой учётной записи, `sub` – нет): `sub` в `MPDASH_MCP_ALLOWED_USERS` (только UUID) **и** строка `app.allowed_user` с этой почтой и `auth_user_id = sub` (функция `app.mcp_allowed_user`, миграция `0018`; проверка при каждом запросе – удаление из таблицы действует сразу). Строка без `auth_user_id` доступа к MCP не даёт. Иначе `403` (токен верный, доступа нет; повторная авторизация не поможет, поэтому без `WWW-Authenticate`).

Токены не логируются, `Authorization` и тела ответов – тоже.

## Лимиты

Порядок проверок (`apps/mcp/src/limits.ts`): сначала дешёвые счётчики в памяти, и только после них – подпись JWT, JWKS и запрос к базе. Отказы в счётчики не добавляются: окно открывается через минуту после первых событий, сколько бы отказов ни пришло.

- 600 запросов в минуту на `/mcp` со всех адресов вместе и 120 – с одного адреса (считаются все пропущенные запросы, в том числе без токена); сверх – `429` с `Retry-After`, без проверки токена. Запрос, отклонённый лимитом своего адреса, в общий лимит не идёт: один адрес не может исчерпать общий лимит для всех.
- 10 неверных токенов с одного адреса в минуту – дальше адрес до конца окна получает `429` **до** проверки токена. Правило блокировки: блок не касается токена, который уже прошёл проверку на этом сервере (в памяти процесса хранится SHA-256 токена, час или до первой неудачной проверки этого токена, не больше 256 записей). Такой токен всё равно проверяется полностью на каждом запросе – подпись, срок, клиент, оба списка доступа; «известность» меняет только блок и очередь, не решение. Поэтому на общем адресе (ChatGPT, Claude) чужие неудачи не отрезают клиента, чей токен уже работал; новый, ещё не проверенный токен (первый запрос после входа или обновления токена) в заблокированном окне по-прежнему получает `429` до минуты. Запрос без токена (шаг discovery) неудачей не считается. Неудача засчитывается после проверки, поэтому в одном параллельном всплеске с адреса может пройти проверку до 18 неверных токенов (очередь проверки: 2 + 16), а не 10; сверху это ограничено адресным лимитом. Тот же всплеск возможен с токеном, который был известен и перестал проходить проверку (отозван, истёк): параллельные запросы с ним видят его известным до первой неудачи – до 20 (авторизованная очередь 4 + 16); для этого нужен токен, когда-то прошедший проверку. Окна считаются по полному адресу: смена IPv6-адресов внутри одной /64 даёт новые окна, от этого защищает только общий лимит.
- Две очереди, сверх каждой – сразу `503` с `Retry-After: 1`:
  - проверка токенов, ещё не проходивших проверку (её может слать кто угодно), – не больше 2 одновременно и 16 в очереди (`verifyConcurrency`, `verifyQueue`);
  - авторизованная очередь: работа инструментов и проверка уже известных токенов – не больше `MPDASH_DB_POOL` (4) одновременно и 16 в очереди. Всплеск непроверенных запросов занимает только первую очередь и не отнимает места у авторизованных вызовов. Это защита от запросов без действующего токена: держатель действующего (в том числе утёкшего) токена может занять и авторизованную очередь – до лимитов окна и лимита на пользователя, как и раньше. Проверка нового токена с верной подписью тоже делает запрос к базе, поэтому две очереди вместе могут ждать соединение пула (до 2 + 4 при пуле 4): postgres.js ставит лишние в свою очередь, отказа нет.
  - Общий и адресный лимиты окна (600 и 120 в минуту) по-прежнему считают все запросы, в том числе с известным токеном: на общем адресе чужой поток в 120 запросов в минуту отрезает и владельца до конца окна.
- 60 запросов в минуту на пользователя (`sub`), 61-й – `429` с `Retry-After`.
- JWKS GoTrue недоступен, отвечает HTTP-ошибкой (5xx), не-JSON или пустым набором ключей – `503` с `Retry-After: 5`, без `invalid_token` (клиент не выбрасывает токен) и без счёта в лимит.
- Один JSON-RPC-запрос на `POST`: пакет (массив, убран из протокола 2025-06-18) – `400`, иначе он обходил бы лимит на пользователя. Тело читается потоком с жёстким пределом 64 КиБ (также без `Content-Length`, chunked): на превышении чтение обрывается – `413` (остаток в память не попадает; его дочитывает или закрывает HTTP-слой); тело, не полученное за 10 с, – `408`; оборванная клиентом загрузка – `400`.
- `Origin` (защита от DNS rebinding из спецификации транспорта): запрос с заголовком `Origin`, которого нет в `MPDASH_MCP_ALLOWED_ORIGINS`, – `403`, в том числе при пустом списке (по умолчанию). Запросы без `Origin` (серверные клиенты: Claude Code, бэкенды Claude.ai и ChatGPT) проходят. Браузерный клиент (MCP Inspector, например `http://localhost:6274`) нужно внести в список.
- Адрес клиента – последний элемент `X-Forwarded-For` (его ставит Caddy), только на unix-сокете или при `MPDASH_MCP_TRUST_PROXY=1`.

## Журнал вызовов

Каждый вызов инструмента – строка JSON в stdout сервиса:

```json
{"ts":"2026-11-27T09:00:00.000Z","event":"mcp.call","tool":"get_summary","user_ref":"<16 hex>",
 "client_id":"<id OAuth-клиента>","params":{"period":"day","marketplace":"wb","compare":true},"ms":12,"outcome":"ok"}
```

- Почты и самого `sub` в журнале нет. `user_ref` – псевдоним: первые 16 hex-символов `HMAC-SHA256(ключ, sub)`, ключ – из файла `MPDASH_MCP_LOG_KEY_FILE`. Владелец сопоставляет псевдоним с пользователем, вычислив HMAC от известного `sub`: `printf %s "<sub>" | openssl dgst -sha256 -hmac "$(cat <файл ключа>)" | cut -c1-16` (вывод `openssl` – последнее поле строки).
- `params` – только поля из белого списка (`apps/mcp/src/log.ts`, `SAFE_PARAMS`) после проверки Zod, со значениями по умолчанию: период, даты, маркетплейс, числа, флаги, id. Свободный текст – `q` у `list_products`, `query` у `search`, любое новое поле – не пишется. Строковые id в том виде, как их прислал клиент, – `id` у `fetch` и `campaign_id`, – пишутся только как ключевой хеш, в том числе при неудачном поиске: первые 16 hex-символов `HMAC-SHA256(тот же ключ, "param:" + значение)`. Сопоставить с известным id: `printf %s "param:<id>" | openssl dgst -sha256 -hmac "$(cat <файл ключа>)" | cut -c1-16`. Числовой `product_id` пишется как есть.
- При ошибке – `"outcome":"error","code":"not_found|invalid_params|timeout|internal:<SQLSTATE>"`. Вызов, который SDK отклонил до запуска инструмента (неизвестное имя – `unknown_tool`, неверные аргументы – `invalid_params`), тоже попадает в журнал, без `params`. Имя пишется, только если это имя нашего инструмента, иначе – `"tool":"unknown"`.
- Плюс строки `http` (метод, маршрут, статус, время; путь не из наших маршрутов – `"route":"other"`, а не сам путь) и `mcp.auth` (`none | invalid | forbidden | limited`, без токена). Хранение 30 дней – настройкой логов контейнера при деплое (см. ниже).

## Переменные окружения

| Переменная | По умолчанию | Что это |
|---|---|---|
| `MPDASH_AUTH_JWKS_URL` | – (обязательна) | JWKS GoTrue внутри сети compose, например `http://auth:9999/.well-known/jwks.json` |
| `MPDASH_MCP_ALLOWED_USERS` | – (обязательна, 1–20 записей) | через запятую UUID пользователей Supabase (`sub`); почты не принимаются; без неё сервис не стартует |
| `MPDASH_AUTH_ISSUER` | – (обязательна) | `iss` токенов и сервер авторизации в PRM (`API_EXTERNAL_URL` GoTrue) |
| `MPDASH_MCP_RESOURCE` | – (обязательна) | канонический URI сервера, `https://<домен MCP>/mcp` = `resource` в PRM = требуемый `aud`; путь задаёт эндпоинт. Должен совпадать со строкой `app.mcp_config` (миграция `0021`, пишет `up.sh` из `MPDASH_MCP_DOMAIN`); при расхождении сервис пишет в лог `mcp.config` с кодом `resource_differs_from_hook_audience` |
| `MPDASH_MCP_ALLOWED_ORIGINS` | пусто | через запятую `https://host[:port]`, которым можно присылать `Origin`; пусто – любой запрос с `Origin` получает `403` |
| `MPDASH_MCP_DOCS_URL` | – (обязательна) | `resource_documentation`; его origin – база `url` в `search`/`fetch` |
| `MPDASH_MCP_LOG_KEY_FILE` | `/run/secrets/mcp-log.key` | ключ псевдонимов журнала (не короче 32 символов, случайный); без файла сервис не стартует. Смена ключа меняет все псевдонимы |
| `MPDASH_MCP_SOCKET` | – | путь unix-сокета (деплой); без него – TCP `MPDASH_MCP_HOST:MPDASH_MCP_PORT` |
| `MPDASH_MCP_HOST`, `MPDASH_MCP_PORT` | `127.0.0.1`, `18201` | для локального запуска |
| `MPDASH_MCP_TRUST_PROXY` | `1` на сокете, иначе `0` | доверять `X-Forwarded-For` |
| `MPDASH_DB_HOST`, `MPDASH_DB_PORT`, `MPDASH_DB_NAME` | `db`, `5432`, `postgres` | база |
| `MPDASH_DB_USER` | `mpdash_mcp` | роль базы |
| `MPDASH_DB_PASSWORD_FILE` | `/run/secrets/db-<роль>.password` | пароль роли – только из файла |
| `MPDASH_DB_POOL` | `4` | соединений в пуле, 1–4 (у `mpdash_mcp` лимит 5 на роль: пул и ещё 1 соединение журнала `app.api_event`, отдельно от `mpdash_read` REST); столько же запросов проверяется и выполняется одновременно |

Запуск: `npm run mcp --workspace @mpdash/mcp` (Node 22.18+, TypeScript без сборки).

## Подключение клиентов

Предусловие – стек выложен с шагами из «Деплой» и экран согласия готов. Пользователь входит той же учётной записью, что в веб.

- **Claude Code:** `claude mcp add --transport http mpdash https://mpdash-mcp.example.com/mcp`, затем `/mcp` в сессии (или `claude mcp login mpdash`) – откроется браузер. Callback – `http://localhost:<порт>/callback`, порт фиксируется `--callback-port`. Клиент – заранее зарегистрированный (`--client-id`, см. «Регистрация клиентов»).
- **Claude.ai / Claude Desktop:** Settings → Connectors → добавить свой коннектор (custom connector) с URL `https://mpdash-mcp.example.com/mcp` и OAuth Client ID заранее зарегистрированного клиента (DCR выключен). Callback – `https://claude.ai/api/mcp/auth_callback`.
- **ChatGPT:** Plugins → «+» → **Add custom MCP server** → URL с `/mcp` → авторизация → «Create as a plugin». Без RFC 9207 у Supabase ChatGPT использует redirect `https://chatgpt.com/connector/oauth/{callback_id}`. Для deep research есть пара `search`/`fetch`.
- **MCP Inspector:** `npx @modelcontextprotocol/inspector`, транспорт Streamable HTTP, URL `https://mpdash-mcp.example.com/mcp`, пройти OAuth-поток в настройках авторизации.

Названия пунктов меню Claude.ai и ChatGPT – по `docs/architecture.md` 6.3; на живых клиентах ещё не проверены.

### Регистрация клиентов

MCP принимает токены только клиентов из `app.mcp_client`: согласие пользователя на доступ какого-то другого OAuth-клиента GoTrue не открывает ему MCP.

**DCR выключен** (`OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION=false` в `deploy/.env`, это значение по умолчанию в `deploy/.env.example`; в GoTrue – `GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION`) и остаётся выключенным на проде, пока экран согласия (M4) не показывает имя клиента и его redirect URI: иначе фишинговый клиент, зарегистрированный по DCR, выглядит на экране так же, как настоящий. Даже при включённом DCR новый клиент не попадёт в `app.mcp_client` сам – его вносит только оператор.

Порядок для каждого клиента (Claude Code, Claude.ai, ChatGPT, Inspector):

1. Оператор создаёт OAuth-клиента в GoTrue через admin API (маршруты GoTrue v2.199.0, `internal/api/api.go`): `POST /auth/v1/admin/oauth/clients` с ключом `service_role`, redirect URI клиента из списка выше; ответ `201` – `client_id` (и `client_secret` для конфиденциального клиента). Тело запроса (`OAuthServerClientRegisterParams`, `internal/api/oauthserver/service.go`): `redirect_uris` (обязательно), `client_name`, `client_type` (`public` или `confidential`) или `token_endpoint_auth_method` (`none`, `client_secret_basic`, `client_secret_post`), необязательные `grant_types`, `client_uri`, `logo_uri`. Пример для Claude Code: `{"client_name": "Claude Code", "redirect_uris": ["http://localhost:<порт>/callback"], "token_endpoint_auth_method": "none"}`.
2. Оператор вносит клиента в список – только суперпользователем базы (у `mpdash_app` прав на таблицу нет):

   ```sql
   insert into app.mcp_client (client_id, name) values ('<client_id из ответа GoTrue>', 'Claude Code');
   ```

3. `client_id` вводится в клиенте: Claude Code – `--client-id`, Claude.ai и ChatGPT – в расширенных настройках коннектора (OAuth Client ID).

Отключить клиента: `delete from app.mcp_client where client_id = '…'` – действует со следующего запроса.

**Привязка пользователя к `sub`.** Для каждого, кому нужен MCP, оператор один раз записывает id его учётной записи GoTrue (тот же UUID, что в `MPDASH_MCP_ALLOWED_USERS`):

```sql
update app.allowed_user set auth_user_id = '<UUID из auth.users.id>' where email = '<почта>';
```

## Деплой (в `deploy/shared/` уже сделано; ниже – требования и проверки)

1. Миграции `0017`, `0018` и `0021` – обычным `worker migrate`. Роль `supabase_auth_admin` получает `USAGE` на схему `app` и `EXECUTE` только на хук и `app.is_mcp_client` (без прав на таблицы). Если роли на момент миграции нет, `grant` молча пропускается – тогда включённый хук ломает выдачу **всех** токенов GoTrue, включая вход в веб. Если `supabase_auth_admin` создан после миграции (новый кластер, восстановление из дампа), выдать права повторным применением – `worker migrate --reapply` – и до включения хука проверить **оба** `EXECUTE`, на хук и на `app.is_mcp_client` (смоук ниже): один `grant` без другого тоже ломает выдачу токенов.
2. **Смоук до включения хука ** – суперпользователем базы:

   ```sql
   select has_function_privilege('supabase_auth_admin', 'app.mcp_access_token_hook(jsonb)', 'execute') as hook,
          has_function_privilege('supabase_auth_admin', 'app.is_mcp_client(text)', 'execute') as lookup,
          has_table_privilege('supabase_auth_admin', 'app.mcp_client', 'select') as table_read;
   -- ожидается: hook = t, lookup = t, table_read = f
   begin;
   set local role supabase_auth_admin;
   select app.mcp_access_token_hook('{"claims": {"aud": "authenticated", "sub": "x"}}'::jsonb);
   select app.mcp_access_token_hook('{"claims": {"aud": "authenticated", "sub": "x", "client_id": "smoke"}}'::jsonb);
   -- ожидается: оба раза тот же JSON без изменений, без ошибки (второй вызов проходит через app.is_mcp_client)
   rollback;
   ```

   Любое другое значение – хук не включать: создать недостающее (после появления роли – `worker migrate --reapply`: повторно применяет все миграции по порядку) и повторить проверку. Миграции `0017`, `0018` и `0021` повторно применять только вместе и по порядку: раньше остальных последняя не подействует – хук вернётся к адресу из примера, и MCP откажет всем токенам. Только потом включить хук в GoTrue: `GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED=true`, `GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI=pg-functions://postgres/app/mcp_access_token_hook` [не проверено – сверить имена переменных с `internal/conf/configuration.go` GoTrue]. Проверку стоит повторять в `healthcheck.sh`.
3. GoTrue: `OAUTH_SERVER_ENABLED=true`; `OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION` остаётся `false` («Регистрация клиентов»); `JWT_KEYS` – асимметричный ключ (ES256) уже генерируется `gen-secrets.sh`. Клиентов зарегистрировать и внести в `app.mcp_client` по разделу «Регистрация клиентов».
4. Сервис `mcp` в `deploy/compose.yml`: `node apps/mcp/src/main.ts`, `MPDASH_MCP_SOCKET` в каталоге, который видит Caddy, секрет `db-mpdash_mcp.password` (пароль роли `mpdash_mcp` – добавить её в `gen-secrets.sh` и `set-role-passwords.sh`, сейчас там три роли), секрет `mcp-log.key` (ключ псевдонимов журнала, 32+ случайных символа, `MPDASH_MCP_LOG_KEY_FILE`), `MPDASH_AUTH_JWKS_URL=http://auth:9999/.well-known/jwks.json`, `MPDASH_MCP_ALLOWED_USERS=<UUID разрешённых пользователей>`, лимиты `mem_limit`/`cpus`/`pids_limit`, `no-new-privileges`, логи `json-file` с ротацией (`max-size`, `max-file`) на 30 дней журнала. Архитектура (6.1, 7.3) предполагает MCP в одном процессе с REST (`api`, 384M); `createMcpApp` можно смонтировать в `apps/api/src/main.ts` по `Host`, если отдельный процесс (~60–80 МБ) не помещается в бюджет памяти.
5. Caddy, `mpdash-mcp.example.com`: вместо `respond 503` – `reverse_proxy` на сокет `mcp` для `/mcp`, `/.well-known/oauth-protected-resource` и `/.well-known/oauth-protected-resource/mcp`, всё остальное – `404`.
6. Caddy, основной домен (архитектура 7.4) – открыть только точные маршруты, не `/auth/v1/oauth/*` (маршруты GoTrue v2.199.0 – `internal/api/api.go`, та же версия, что в `deploy/compose.yml`):
   - метаданные: `GET /.well-known/oauth-authorization-server/auth/v1` (RFC 8414, вставка пути), `GET /auth/v1/.well-known/oauth-authorization-server`, `GET /auth/v1/.well-known/openid-configuration`;
   - `GET /auth/v1/oauth/authorize` – начало потока;
   - `POST /auth/v1/oauth/token` – обмен кода на токен у OAuth-сервера (это не `/auth/v1/token`, фильтр которого не трогать);
   - `GET /auth/v1/oauth/authorizations/{authorization_id}` и `POST /auth/v1/oauth/authorizations/{authorization_id}/consent` – экран согласия; их вызывает бэкенд веба (M4) после серверной проверки, что пользователь есть в `app.allowed_user`, а не браузер напрямую;
   - закрыты: `POST /auth/v1/oauth/clients/register` (DCR, N6), `/auth/v1/admin/oauth/clients*` (только из сети compose), `GET /auth/v1/oauth/userinfo` и `/auth/v1/user/oauth/grants` (MCP-клиентам не нужны).

   Дополнить `deploy/tests/test-caddy-routes.sh` по этому списку.
7. Смоук после выкладки: `curl -si https://mpdash-mcp.example.com/mcp -X POST` → `401` с `resource_metadata`; PRM-документ; `issuer` метаданных GoTrue = `https://mpdash.example.com/auth/v1`; MCP Inspector проходит авторизацию.

## Оценка

`apps/mcp/eval/questions.xml` – 10 вопросов с ответами на тестовой фикстуре (`apps/api/test/helpers.ts`, часы 2026-11-27 12:00 МСК). `apps/mcp/test/eval.test.ts` решает каждый вопрос цепочкой вызовов инструментов и сверяет ответ с файлом – ответы проверены и не разойдутся с данными. Прогон модели по этим вопросам – на сервере с той же фикстурой.

## Тесты

`npm test --workspace @mpdash/mcp` (входит в `scripts/check.sh`): временный Postgres 17 с миграциями и реальными правами ролей, как у REST; MCP читает своей ролью `mpdash_mcp`, в кластере есть роль GoTrue `supabase_auth_admin` (`test/global-setup.ts`).

- `test/auth.test.ts` – PRM, `401` с `resource_metadata`, токен веб-сессии, чужой `aud`/`iss`, просроченный, без `client_id`, чужой ключ, HS256 → `401`; пользователь вне списка → `403`; лимиты; журнал; хук `0017`/`0018` (только клиенты из `app.mcp_client`) и права GoTrue на него; роль `mpdash_mcp`; лимиты до проверки токена, очередь, тело потоком, `Origin`, JWKS с HTTP 500, журнал без почты и свободного текста.
- `test/listen.test.ts` – unix-сокет создаётся сразу с правами `0660`.
- `test/tools.test.ts` – список инструментов и аннотации, результат каждого инструмента = ответ `@mpdash/queries` при тех же параметрах, правила периода, обёртка отзывов, ошибки без подробностей, `search`/`fetch`.
- `test/client.test.ts` – эталонный клиент SDK: discovery из `401`, проверка PRM схемой SDK, сессия initialize → tools/list → tools/call.
- `test/eval.test.ts` – ответы оценки.

## Что не готово

- Проверка на живых клиентах (Inspector, Claude Code, Claude.ai, ChatGPT) и решение по плану Б (архитектура 6.5) – после деплоя.
