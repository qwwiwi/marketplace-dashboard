# Веб-приложение – `apps/web`

Кабинет `https://mpdash.example.com`: вход, экраны «Сводка», «Товары» (с карточкой товара), «Реклама» (с карточкой кампании), «Остатки», «Настройки», «Состояние», «Ключи API», «Подключения и API», вход устройств `/device` и экран согласия OAuth для MCP `/oauth/consent`. Смыслы экранов – `docs/architecture.md` 4, поток OAuth – 6.4–6.5.

## Устройство

- **Next.js 16** (App Router, `output: 'standalone'`), React 19, без сторонних UI- и чарт-библиотек: графики – SVG на сервере.
- **Данные** – тот же пакет `@mpdash/queries`, что у REST и MCP, на сервере, ролью `mpdash_app` (`apps/web/src/lib/data.ts`). Поэтому цифры сводки совпадают с `GET /api/v1/summary` – это проверяет `test/data.test.ts`. Ввод себестоимости и связок карточек – `packages/queries/src/items.ts` (права `mpdash_app` из миграций 0007 и 0009, новых миграций нет).
- **Вход** – Supabase Auth этого стека, почта и пароль, регистрации нет. Логин – server action (`src/app/login/actions.ts`): браузер к GoTrue не ходит, в браузере нет supabase-js, публичного ключа и `NEXT_PUBLIC_`-переменных. Сессия – cookie `@supabase/ssr` с именем `sb-mpdash-auth-token` (то же имя читает REST для `/api/docs`), флаги `HttpOnly; Secure; SameSite=Lax; Path=/`.
- **Проверка пользователя** (`src/lib/auth.ts`, `src/lib/session.ts`): `auth.getClaims()` проверяет подпись по JWKS GoTrue и срок; затем `iss` = `MPDASH_AUTH_ISSUER`, `aud` содержит `authenticated`, `role = authenticated`, не анонимный, без `client_id` (токен OAuth-клиента MCP не годится как сессия веба); затем почта в `app.allowed_user` (без учёта регистра) и `sub` токена = `auth_user_id` этой строки. У строки без `auth_user_id` (старые установки) сервер спрашивает GoTrue (`GET /user`), что учётная запись с этим `sub` и этой почтой есть сейчас: заново входить не нужно. Поэтому сессия удалённой учётной записи не открывает кабинет новой с той же почтой. Не в списке или не та учётная запись – экран «Нет доступа». Учётную запись создали заново – обновите её номер: `seed-access.sh allowed-user <почта> <роль> <новый UUID>`. Проверка стоит в каждой странице, в каждом загрузчике данных и в каждом server action, не только в layout.
- **`src/proxy.ts`** (бывший middleware): nonce для CSP на каждый запрос, обновление сессии (`getClaims` обновляет истёкший access-токен и пишет новые cookie), редирект на `/login`, если cookie сессии нет совсем.
- **CSP в режиме блокировки**: `default-src 'self'; script-src 'self' 'nonce-…' 'strict-dynamic'; style-src 'self' 'nonce-…'; img-src 'self' data: https://*.wbbasket.ru https://*.ozone.ru; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; …; upgrade-insecure-requests`. Без `unsafe-inline` и `unsafe-eval` (в production). CDN нет; единственный сторонний скрипт – Telegram Mini App, в `script-src` он разрешён точным адресом файла `https://telegram.org/js/telegram-web-app.js` (см. «Мини-приложение Telegram»). Source maps для браузера не собираются.
- **Согласие OAuth** (`src/lib/consent.ts`, `src/app/oauth/consent/`): GoTrue (OAuth 2.1 server) отправляет браузер на `/oauth/consent?authorization_id=…`. Страница читает запрос через consent API GoTrue на сервере (`GET /auth/v1/oauth/authorizations/{id}`), показывает имя клиента, его сайт, адрес возврата, запрошенные права и учётную запись. Если сессии нет – форма входа на той же странице. **Разрешить** может только пользователь из `app.allowed_user`; остальные видят отказ и одну кнопку «Отказать». Правило повторяется в server action: поддельный `approve` не доходит до GoTrue. Ранее данное согласие (GoTrue сразу отдаёт `redirect_url`) выполняется только для разрешённого пользователя. Адрес возврата принимается только `https:` или `http:` на loopback (Claude Code). Переход к клиенту – навигация из скрипта страницы, поэтому `form-action 'self'` не надо расширять доменами клиентов.
- **Ключи API**: создание (имя, срок 1–90 дней), полный ключ показывается один раз в ответе action и нигде не хранится; список с префиксом и последним использованием; отзыв.
- **Вход CLI и агентов по ссылке и коду** (RFC 8628, `docs/api/cli-login.md`): `POST /oauth/device/code`, `/oauth/token`, `/oauth/revoke` – route handlers (`src/lib/device-flow.ts`), без сессии и CORS; `/device` – ввод и подтверждение кода (`src/app/device/`), код проверяется только в server action, решение – с одноразовым nonce этого пользователя; «Подключения и API» (`/connections`, ссылка в «Настройках» и в боковом меню) – поле «Код подключения» (те же шаги и тот же server action, что на `/device`, прямо на экране и в мини-приложении), промпт для своего агента с «Скопировать», подключённые устройства с «Отключить», журнал запросов с фильтром по устройству и страницами. CLI для скачивания – `/cli/mpdash.mjs` (`src/app/cli/mpdash.mjs/route.ts`): исходник из `src/lib/cli-source.ts` (сборка `apps/cli/build.ts`), в который подставлены название из `brand.json` и адреса из env; отдаётся без сессии.
- **Бренд**: `brand.json` в корне репозитория – название, описание, логотип, цвета и тексты бота; проверка – `packages/queries/src/brand.ts` (Zod), подсказки редактора – `brand.schema.json`. Цвета попадают в страницу одним `<style nonce>` (`src/lib/brand.ts`) поверх значений `globals.css` и действуют только в светлой теме: `accent` – кнопки и выбранные фильтры, `background` – фон, `chart1` и `chart2` – ряды графиков без деления на маркетплейсы. Тёмная тема и цвета WB и Ozon заданы в `globals.css`. Иконки `apps/web/public/brand/icon-{16,32,64,112,180,192,512}.png` делает `node scripts/brand.ts icons` из файла `logo`: favicon 16/32, apple-touch-icon 180, manifest 192/512, логотип в шапке (64 для 32 px @2x) и на входе (112 для 56 px @2x). Бренд зашивается в образ при сборке: после правки нужен новый образ.
- **Фото карточек** (`core.product.image_url`, миграция `0023`): страница показывает только https-адрес на хосте внутри CDN маркетплейса (`src/lib/photo-hosts.ts`: поддомены `wbbasket.ru` и `ozone.ru`); `img-src` разрешает только эти поддомены и одинаков на всех страницах. Браузер берёт фото с CDN сам: у контейнера `web` нет выхода в сеть, прокси не делается. Фото другого домена или не загрузившееся – серая заглушка того же размера.
- **Настройки**: пятый пункт нижнего меню – шестерёнка, открывает экран `/settings`. Список группами из того, что уже есть: профиль (почта, роль, привязан ли Telegram – `app.allowed_user`; имени в данных нет), кабинеты WB и Ozon с последней успешной синхронизацией (`core.account`, статус синхронизации; `src/lib/settings.ts`), «Себестоимость» (вход в «Товары», ввод в карточке), «Состояние», «Ключи API», тема (системная – без сохранённого выбора, светлая, тёмная) и отдельно красная «Выйти». «Поддержки» нет: контакта поддержки в приложении нет. BackButton Telegram: «Состояние» и «Ключи API» – в «Настройки», «Настройки» – назад (`upOf` в `src/lib/list-return.ts`).
- **Телефон**: парящее меню с маркером по `data-active` (без inline-стилей), все значки одного цвета и толщины – текущий пункт показывает маркер; списки подгружаются частями (`?show=`, `src/lib/chunks.ts`); возврат из карточки – `src/components/list-return.tsx` (место в списке в `sessionStorage`, BackButton Telegram); рамки и подсветка – только для мыши и клавиатуры (`@media (hover: hover) and (pointer: fine)`); ведение пальцем по графику – `src/lib/scrub.ts`. Таблицы на узком экране и в мини-приложении – карточки (конец `globals.css`: подпись ячейки из `data-label`, класс `head` – заголовок карточки, `rest` – только в таблице; эти цифры есть на экране по нажатию); сортировка товаров – `src/components/sort-select.tsx`. Окошко «?» – `src/components/hint.tsx` и `src/lib/popover.ts`. Проверки в браузере – `e2e/mobile-ui.ts`.

## Переменные окружения (сервер)

| Переменная | По умолчанию | Что |
|---|---|---|
| `MPDASH_SUPABASE_URL` | `http://api-gw:8000` | GoTrue через шлюз внутри сети compose (вход и consent API – только с сервера) |
| `MPDASH_SUPABASE_ANON_KEY` / `MPDASH_SUPABASE_ANON_KEY_FILE` | – (обязательна одна) | публичный ключ стека (`ANON_KEY_ASYMMETRIC` или `ANON_KEY`), в браузер не попадает |
| `MPDASH_AUTH_ISSUER` | – (обязательна) | ожидаемый `iss` токенов (= `API_EXTERNAL_URL`) |
| `MPDASH_PUBLIC_URL` | адрес из `MPDASH_AUTH_ISSUER` | публичный адрес кабинета: ссылка входа устройств, CLI, текст для агента |
| `MPDASH_MCP_PUBLIC_URL` | – (обязательна) | публичный адрес MCP, например `https://mpdash-mcp.example.com/mcp`; его получает CLI |
| `MPDASH_MARKETPLACES` | `wb,ozon` | маркетплейсы установки: `wb,ozon`, `ozon` или `wb`; другое или пустое значение останавливает сервер. Читает один модуль `packages/queries/src/marketplaces.ts`; в браузер значение приходит атрибутом `data-marketplaces` у `<html>` (только при одном маркетплейсе) |
| `MPDASH_SESSION_COOKIE` | `sb-mpdash-auth-token` | имя cookie сессии, совпадает с `apps/api` |
| `MPDASH_DB_HOST`, `MPDASH_DB_PORT`, `MPDASH_DB_NAME`, `MPDASH_DB_USER`, `MPDASH_DB_POOL` | `db`, `5432`, `postgres`, `mpdash_app`, `4` | база; пул кабинета 1–7 соединений, у эндпоинтов входа `/oauth/*` – свой пул из 2 (лимит `mpdash_app` – 10) |
| `MPDASH_DB_PASSWORD_FILE` | `/run/secrets/db-mpdash_app.password` | пароль роли из файла-секрета |
| `MPDASH_WEB_INSECURE_HTTP` | `0` | `1` – только для локального http-теста (cookie без `Secure`, без `upgrade-insecure-requests`) |
| `HOSTNAME`, `PORT` | – | адрес Next.js standalone-сервера (`node apps/web/server.js`) |
| `MPDASH_TELEGRAM_BOT_TOKEN_FILE` | – | токен бота (копия `web-telegram-bot.token`): подпись `initData` и одноразовых ссылок. Без него и без следующего вход через Telegram выключен, остаётся почта |
| `MPDASH_SUPABASE_SERVICE_KEY_FILE` | – | ключ `service_role` (`web-service-role.key`): admin API GoTrue для сессии привязанного пользователя, только на сервере |
| `MPDASH_TG_INITDATA_MAX_AGE_SEC` | `3600` | самый старый `auth_date` в `initData`, секунды (60–86400) |

## Запуск и проверки

```bash
npm ci
npm run build --workspace @mpdash/web          # .next/standalone
npm test --workspace @mpdash/web               # временный Postgres 17, фейковый GoTrue
node apps/web/e2e/run.ts                     # e2e на собранном standalone, скриншоты в apps/web/test-results/e2e
node apps/web/e2e/run.ts --serve --marketplaces ozon  # установка с одним маркетплейсом
node apps/web/e2e/run.ts --serve             # то же окружение без проверок, для просмотра в браузере: печатает адрес прокси с cookie владельца
```

`scripts/check.sh`, шаг «web»: typecheck, тесты, сборка, проверка бандла браузера (нет `MPDASH_`, имён ролей, `service_role`, ключей, клиента GoTrue, имени cookie и source maps), e2e (если установлен Chromium для Playwright).

Тесты (`apps/web/test/`):
- `auth.test.ts` – гейт на настоящей cookie `@supabase/ssr` и фейковом GoTrue (ES256 + JWKS): владелец и продавец (почта в другом регистре) – доступ; вошедший пользователь вне `app.allowed_user` – «нет доступа»; удаление из списка действует сразу; без cookie, чужая подпись, токен MCP (`client_id`, `aud` MCP), чужой `iss` – аноним; флаги cookie; `safeNextPath` против открытого редиректа.
- `consent.test.ts` – разрешённый пользователь видит клиента и разрешает (код и `state` уходят на redirect клиента), может отказать, повторное согласие – сразу назад; пользователь вне списка – без «Разрешить», поддельный approve отклонён и в GoTrue не пришёл, отказ работает, старое согласие для него не выполняется; без сессии – вход; кривые id; опасный `redirect_url`.
- `haptics.test.ts`, `telegram.test.ts`, `csp.test.ts` – таблица вибраций, пауза 80 мс, все случаи «ничего не делать»; запуск мини-приложения только внутри Telegram; в CSP добавлен только файл скрипта.
- `settings.test.ts` – данные «Настроек» под `mpdash_app`, переходы BackButton, выбор темы.
- `data.test.ts` – сводка веба = `GET /api/v1/summary` (6 вариантов периода, ссылки выбора периода дают тот же запрос); доли (процент выкупа) – дробь; правила периода; ввод себестоимости и связок как `mpdash_app`.

`test/fake-gotrue.ts` – заглушка GoTrue только для тестов и e2e: подписывает токены ES256, отдаёт JWKS, пароль и `refresh_token`, `/user`, `/logout`, consent API. В код приложения обходов входа не добавлено.

## Мини-приложение Telegram

Тот же кабинет открывается из Telegram-бота (кнопка меню) и в обычном браузере. Отдельной сборки и отдельного адреса нет.

- **Скрипт** – `https://telegram.org/js/telegram-web-app.js?65` (`src/lib/telegram.ts`; `?65` – версия из сниппета на https://core.telegram.org/bots/webapps на 28.11.2026). Подключён через `next/script` после гидратации (`src/components/mini-app.tsx`), чтобы недоступный `telegram.org` не задерживал кабинет в браузере. Скрипт грузится и в обычном браузере, но там ничего не вызывается (`platform = unknown`).
- **CSP**: к `script-src` добавлен только адрес этого файла; остальные директивы не менялись. Браузеры с поддержкой `'strict-dynamic'` этот элемент игнорируют и доверяют скрипту потому, что его вставляет скрипт приложения с nonce. `connect-src 'self'` не менялся: сетевой запрос скрипт делает только в методе вызова «serverless endpoints» (на свой же адрес `/api/…`), кабинет его не вызывает.
- **Доверие к скрипту**: код `telegram.org` выполняется на всех страницах кабинета, включая форму входа, и имеет доступ к странице. SRI не ставится: Telegram меняет файл по тому же адресу. Это плата за мини-приложение; cookie сессии (`HttpOnly`) скрипту недоступна.
- **Запуск**: внутри Telegram – `ready()` и `expand()`.
- **Тема**: первый раз – тема Telegram (`colorScheme`), в браузере – системная; выбор на переключателе в шапке или в «Настройках» запоминается в этом браузере. Цвета `themeParams` страница не берёт. Наоборот, шапка, фон и нижняя панель Telegram красятся в цвета кабинета в текущей теме – если клиент это поддерживает.
- **Safe area**: `viewport-fit=cover`; в `globals.css` отступы `--safe-*` из `env(safe-area-inset-*)` и переменных Telegram `--tg-safe-area-inset-*`, `--tg-content-safe-area-inset-*`. Без вырезов и панелей все они равны 0.
- **Вход** – по Telegram ID (раздел «Вход через Telegram» ниже); почта и пароль через server action остаются запасным путём.
- **Cookie в WebView**: настройки не менялись – `HttpOnly; Secure; SameSite=Lax; Path=/`. В клиентах Telegram для iOS, Android и в нативных настольных клиентах мини-приложение открывается во встроенном WebView как страница верхнего уровня: cookie первой стороны, `Lax` подходит, `SameSite=None` не нужен. Нужен https (из-за `Secure`). Сколько живёт cookie между запусками, решает WebView клиента: если он её очистил, придётся войти снова. На настоящих устройствах это не проверялось.
- **Telegram Web (web.telegram.org) не поддерживается**: там мини-приложение открывается в iframe, а кабинет запрещает встраивание (`frame-ancestors 'none'`), и `SameSite=Lax` cookie в чужом iframe не отправляется. Ослаблять это ради веб-клиента не стали; в браузере кабинет открывается напрямую.

### Вибрации (`src/lib/haptics.ts`)

Внутри Telegram – `HapticFeedback` (с версии клиента 6.1); в браузерах на Android – `navigator.vibrate` с короткими шаблонами; в iOS Safari и на десктопе – ничего. При `prefers-reduced-motion: reduce` – ничего. Между двумя вибрациями не меньше 80 мс: лишнее нажатие пропускается, а результат действия и предупреждение откладываются до конца паузы. При прокрутке вибраций нет – только по нажатию и результату.

| Вибрация | Когда |
|---|---|
| `selection` | разделы в меню; период, маркетплейс, сравнение, «Показать» у произвольного периода и всё в шторке «Фильтры» «Товаров»; фильтры остатков и статусы рекламы; нажатие на товар или кампанию в списке |
| `light` | «Войти», «Сохранить себестоимость», «Сохранить связку», «Создать и связать», «Создать ключ» |
| `success` | вход выполнен; себестоимость или связка сохранены; ключ создан |
| `error` | неудачный вход; ошибка проверки формы (браузером или сервером); не удалось сохранить или создать ключ |
| `warning` | «Отозвать» у ключа (вместо `light`: две вибрации подряд пауза не пропустит) |

Ведение пальцем по графику: на каждый новый день – `selectionChanged` в Telegram, иначе `navigator.vibrate(5)`, где он есть (в iOS Safari нет); не чаще раза в 30 мс, при `prefers-reduced-motion` – тишина.

В разметке нажатие помечается `data-haptic="selection|light|warning"`; результат форм, которые заканчиваются серверным рендером, – `data-haptic-result` и компонент `ResultHaptic` (`src/components/haptics.tsx`). Перезагрузка и «назад» на странице с сообщением не вибрируют; результат ждётся не дольше 30 секунд. Без вибрации `error` остаются: проверка произвольного периода на сервере (форма «Показать» перезагружает страницу целиком) и запрос, который не дошёл или упал без ответа формы (нет сети, истекла сессия).

### Как подключить к боту (делает владелец)

Сначала кабинет должен быть выложен и открываться по `https://mpdash.example.com` (раздел «Деплой»).

1. Открыть `@BotFather`, команда `/mybots`, выбрать своего бота.
2. `Bot Settings` → `Menu Button` (то же самое – команда `/setmenubutton`).
3. Отправить адрес `https://mpdash.example.com`.
4. Отправить подпись кнопки, например «Кабинет».
5. Закрыть и снова открыть чат с ботом: слева от поля ввода появится кнопка. Нажать, войти почтой и паролем.
6. Проверить на телефоне: кабинет раскрыт на всю высоту, переключение периода и разделов вибрирует, неверный пароль даёт вибрацию ошибки. На iOS и Android системная вибрация должна быть включена.

То же можно сделать методом Bot API `setChatMenuButton` (кнопка `web_app` с этим адресом) – для всех или только для одного чата. Токен бота в репозиторий не попадает.

### Вход через Telegram

Внутри мини-приложения кабинет входит сам, по Telegram ID, без почты и пароля; в обычном браузере – одноразовая ссылка из бота. Почта и пароль остаются запасным путём.

- **Привязка**: `app.allowed_user.telegram_id` (столбец из `0004`) – `seed-access.sh link-telegram <почта или UUID> <Telegram ID>` (`docs/deploy-shared.md`, шаг 8). Сессия – обычная сессия GoTrue этого пользователя кабинета, с его ролью; RLS и проверка `app.allowed_user` по почте не менялись. Нет привязки – «Доступа нет» с подсказкой нажать «Запросить доступ» в боте.
- **Мини-приложение**: страница `/login` берёт `initData` только из `Telegram.WebApp.initData` (сама строку `#tgWebAppData` адреса не читает), показывает «Входим через Telegram…» и шлёт его `POST /login/telegram` (JSON, только тот же `Origin`). Защита от login CSRF (чужой сайт открывает `/login#tgWebAppData=<initData злоумышленника>`): прокси ставит на `GET /login` cookie `mpdash-tgl` (128 бит, `HttpOnly; SameSite=Strict; Path=/login`, 10 минут) только если переход не с другого сайта (`Sec-Fetch-Site` `none` / `same-origin` или заголовка нет), а при `cross-site` / `same-site` её снимает; `POST /login/telegram` без неё – отказ (`src/lib/tg-nonce.ts`). Сервер проверяет подпись ровно по https://core.telegram.org/bots/webapps («Validating data received via the Mini App»): `secret_key = HMAC_SHA256("WebAppData", bot_token)`, сравнение `hash` за постоянное время, повтор поля – отказ, `auth_date` не старше `MPDASH_TG_INITDATA_MAX_AGE_SEC` (1 час). Ошибка – причина и форма почты ниже.
- **Ссылка для браузера**: в боте кнопка «Ссылка для входа в браузере» (и `/link`) – только для ID из `MPDASH_BOT_ALLOWED_TG_IDS`, не больше 3 за 10 минут. Ссылка `https://mpdash.example.com/login/link?t=…` приходит под спойлером, без превью, с запретом пересылки; действует 10 минут. Токен: Telegram ID, срок, 128 бит случайных, HMAC-SHA256 ключом `HMAC_SHA256("mpdash-login-link-v1", bot_token)` (`packages/queries/src/login-link.ts`; ключ отделён от ключа `initData`). Принимается только каноническое base64url (другое написание той же подписи – отказ), отметка об использовании – хэш канонического вида. Страница ссылки – `Referrer-Policy: strict-origin`: в `Referer` уходит только origin, а `Origin` у POST формы настоящий (при `no-referrer` браузер шлёт `Origin: null`, и проверка того же origin отказывала). Открытие ссылки только показывает кнопку «Войти в кабинет»; токен тратит `POST /login/link/confirm`, поэтому превью и сканеры ссылок его не съедают. Использованная или устаревшая ссылка – понятное сообщение и предложение запросить новую.
- **Один раз**: и `initData`, и токен ссылки принимаются однажды – `app.consume_login_nonce()` (`0019`) записывает их SHA-256 в `app.login_nonce` и возвращает `true` только в первый раз. У `mpdash_app` есть только `EXECUTE` на функцию, к таблице доступа нет (прочитать или удалить отметку нельзя). Бот в базу не пишет и доступа к ней не получает: он подписывает токен, веб проверяет.
- **Сессия**: сначала admin API проверяет, что пользователь GoTrue с сохранённым `app.allowed_user.auth_user_id` существует и у него та же почта (`getUserById`); без UUID или без такого пользователя входа нет, пользователи не создаются. Затем веб просит admin API GoTrue (`POST /auth/v1/admin/generate_link`, `type=magiclink`, письмо не отправляется) хэш токена для почты привязанного пользователя и сразу подтверждает его (`verifyOtp`) своим cookie-клиентом – cookie те же, что при входе по паролю (`HttpOnly; Secure; SameSite=Lax`). Для этого у сервиса `web` есть ключ `service_role` (`web-service-role.key`) – только на сервере, в браузер и в логи не попадает.
- **Лимит**: 20 попыток (не только неудачных) за 10 минут с одного адреса, мини-приложение и ссылка вместе (`tgLoginLimiter`, в памяти процесса).
- **Логи**: токен ссылки и `initData` не пишутся ни ботом, ни вебом; Caddy режет query из адреса в логе.

## Деплой

Всё ниже уже сделано в `deploy/shared/` (`docs/deploy-shared.md`); здесь – почему так. На номера пунктов ссылаются комментарии в коде.

1. Сервис `web` – образ из `deploy/shared/Dockerfile`, содержимое standalone-сборки, не root, файловая система только для чтения (все страницы динамические).
2. Порт – только `127.0.0.1:18303`; наружу его отдаёт Caddy.
3. Caddy ставит `X-Forwarded-For` (адрес клиента), `X-Forwarded-Proto https` и `X-Forwarded-Host` (Next.js сверяет `Origin` server actions с хостом), иначе адрес для лимитов входа можно подделать. HSTS – в Caddy, CSP – в приложении.
4. Consent API GoTrue снаружи закрыт: `/auth/v1/oauth/authorizations` и `/auth/v1/oauth/authorizations/*` – `404`. Веб зовёт их изнутри (`MPDASH_SUPABASE_URL`), а снаружи этот путь позволил бы вошедшему пользователю вне `app.allowed_user` подтвердить запрос в обход экрана.
5. Вход по паролю – только изнутри: Caddy закрывает `grant_type=password`, веб входит через `api-gw` внутри сети. Лимит неудачных входов у веба свой – 10 за 10 минут по адресу клиента и по учётной записи (`src/lib/login-limit.ts`, в памяти процесса).
6. Пароль в GoTrue: (а) в `deploy/shared/env.example` – `ENABLE_EMAIL_SIGNUP=true` при `DISABLE_SIGNUP=true`: регистрация закрыта, пароль работает через веб; (б) в rootless-варианте (`deploy/.env.example`) вход по паролю выключен.
7. GoTrue: `GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH=/oauth/consent`, `SITE_URL` – адрес кабинета. Учётные записи создаёт администратор через admin API, почты – в `app.allowed_user`.
8. Смоук после выкладки – `deploy/shared/smoke.sh`.

## Что не готово

- Список зарегистрированных OAuth-клиентов MCP на экране «Состояние»: его отдаёт admin API GoTrue с ключом `service_role`. Ключ у веба теперь есть, но только для входа через Telegram (`generate_link`); расширять его использование не стоит.
- Вход через Telegram проверен на фейковом GoTrue (`test/fake-gotrue.ts`): форма ответа `generate_link` и `verify` взята из `@supabase/auth-js` 2.119.2. На живом GoTrue v2.199.0 и на настоящих клиентах Telegram – проверить после выкладки (`docs/deploy-shared.md`, шаг 8).
- Проверено на фейковом GoTrue, не на живом Supabase OAuth Server (бета): форма ответов consent API взята из типов `@supabase/auth-js` 2.119.2 (`OAuthAuthorizationDetails`, `OAuthRedirect`).

## «Реклама», товары, подписи

- Дашборд «Рекламы» и карточки кампании: числа – `getAdsOverview` / `getCampaign` (те же, что REST и MCP), плитки и серии графиков – чистые функции `apps/web/src/lib/ads-dashboard.ts`, графики – `components/ads-charts.tsx` (ECharts, ведение пальцем с вибрацией, приближение).
- Артикулы и ссылка на товар – `components/product-actions.tsx`, `lib/market-link.ts` (`Telegram.WebApp.openLink`, копирование через Clipboard API или `execCommand`).
- Заказы без цены: порог 2% и текст пометки – `@mpdash/queries/unpriced`, `lib/unpriced-note.ts`.
- Подписей под заголовками и графиками нет; пояснения – в «?». Время обновления – всегда с «МСК» (`mskDateTimeMsk`).
