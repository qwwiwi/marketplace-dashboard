# Выкладка mpdash на общий хост – `deploy/shared/`

Пошаговый порядок для того, кто выкладывает систему. Хост – Ubuntu 24.04 (на нём могут работать и другие сервисы). Весь стек mpdash – один compose-проект `mpdash` на штатном Docker хоста. Второй, более сложный вариант – rootless Docker (`deploy/compose.yml`, `deploy/root/`, `docs/deploy-rootless.md`): ему нужны apt, AppArmor и nftables.

## Что этот вариант НЕ делает на хосте

- Нет apt, dpkg, AppArmor, sysctl, nftables-правил, правок `/etc/docker`, перезапуска docker/containerd/caddy. Единственные правки сети и systemd – изоляция `mpdash-fw` (раздел ниже): цепочка `MPDASH-FW` в iptables / ip6tables, юнит `/etc/systemd/system/mpdash-fw.service` и drop-in `/etc/systemd/system/docker.service.d/mpdash-fw.conf` (`Requires=` / `After=mpdash-fw.service`); все записываются в `/srv/mpdash/state` и убираются `rollback.sh`.
- Caddy: один файл `mpdash.caddy` (или одна строка `import`, если в Caddyfile нет подходящего импорта), `caddy validate` до `systemctl reload caddy` (только reload), автоматический откат при изменении кода ответа любого существующего сайта.
- Единственный файл вне `/srv/mpdash` и `/etc/caddy` – плагин `docker compose` в `/root/.docker/cli-plugins` (только если `docker compose` на хосте нет; копия файла с проверкой sha256).
- Docker сам создаёт три сети проекта (`mpdash_internal`, `mpdash_edge`, `mpdash_egress`; мосты с постоянными именами `br-mpd-int`, `br-mpd-edge`, `br-mpd-egress`) и свои правила iptables для них – как у любого `docker network create`; чужие контейнеры и сети не трогаются.

## Изоляция от служб хоста (`mpdash-fw`)

Зачем: контейнер на мосту Docker может открыть соединение на любой адрес хоста. Другие службы хоста часто слушают адрес VPN, например Tailscale (`192.0.2.10:9101`, `[fd00:db8::10]:9101`) – `worker` ходит в интернет, MCP обслуживает внешних клиентов, им туда нельзя.

Что ставит `up.sh` (шаг 6 этого порядка, внутри `up.sh` – этап 3b, до запуска первого контейнера; `deploy/shared/mpdash-fw.sh install`), для iptables и ip6tables (ip6tables – если в ядре есть IPv6), своя цепочка `MPDASH-FW` в таблицах `filter` и `mangle`:

```
-A MPDASH-FW -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
-A MPDASH-FW -j DROP
filter: -I INPUT 1 -i br-mpd+ -j MPDASH-FW
mangle: -I PREROUTING 1 -i br-mpd+ -m addrtype --dst-type LOCAL -j MPDASH-FW
mangle: -I FORWARD 1 -i br-mpd+ -o tailscale0 -j MPDASH-FW
```

- `filter INPUT` – любое новое соединение с моста `br-mpd*` к самому хосту (публичный адрес, Tailscale, адрес моста, 22 / 80 / 443 тоже) отбрасывается;
- `mangle PREROUTING` – то же до DNAT Docker: порт, который чужой контейнер публикует на адресе хоста, из контейнеров mpdash тоже недоступен;
- `mangle FORWARD -o tailscale0` – новые соединения из контейнеров в tailnet (маскарад `worker` показал бы узлам tailnet адрес этого хоста) отбрасываются; другие частные сети за хостом (RFC1918) этим не закрыты;
- ответы на соединения, открытые хостом (Caddy → `127.0.0.1:1830x`), трафик между контейнерами mpdash и `worker` → интернет не задеты; `RETURN`, а не `ACCEPT`: эти цепочки только отбрасывают, остальные правила хоста работают как раньше;
- запись: `/srv/mpdash/state/fw-installed` (ровно эти строки), до применения правил;
- юнит `/etc/systemd/system/mpdash-fw.service` (`Before=docker.service`, `After=netfilter-persistent.service ufw.service`, `TimeoutStartSec=30`, `ExecStart=… mpdash-fw.sh apply`, `WantedBy=multi-user.target`), `systemctl daemon-reload` и `systemctl enable` – после перезагрузки правила на месте раньше, чем Docker поднимет контейнеры; sha256 юнита – в `/srv/mpdash/state/fw-unit-installed`;
- drop-in `/etc/systemd/system/docker.service.d/mpdash-fw.conf` (`Requires=mpdash-fw.service`, `After=mpdash-fw.service`; sha256 – в `/srv/mpdash/state/fw-dropin-installed`): вариант рассчитан на хост, где Docker обслуживает только эту систему, поэтому без успешного `mpdash-fw.service` `docker.service` не стартует вовсе – `bot` и `worker` с `restart: unless-stopped` не поднимутся без изоляции. Отказ Docker стартовать – задуманный безопасный сбой: кабинет не работает, остальные сервисы не задеты; разобраться с `mpdash-fw` (`systemctl status mpdash-fw`, `$S/mpdash-fw.sh status`), затем `systemctl start docker`. Следствие `Requires=`: `systemctl stop` / `restart mpdash-fw` останавливает / перезапускает и Docker. Проверка – `$S/mpdash-fw.sh boot` (`required docker.service requires mpdash-fw.service …`; её же печатают `preflight.sh` и `smoke.sh`). `up.sh` после `daemon-reload` проверяет `systemctl show -p Requires docker.service` и один раз запускает `systemctl start mpdash-fw.service` (не `restart`) – юнит, который не может отработать под systemd, виден сразу, а не при следующей загрузке; иначе СТОП до первого контейнера. Чужой (не записанный нами) `mpdash-fw.conf` – СТОП, как чужой юнит; изменённый руками – для `status` чужой, сторож останавливает контейнеры;
- сторож (`/etc/cron.d/mpdash-watchdog`, каждые 5 минут): если `mpdash-fw` записан, но не `active` (юнит не отработал, правила сброшены `iptables-restore` / `ufw reload`), останавливает все записанные контейнеры mpdash и пишет стоп-флаг `/srv/mpdash/state/watchdog.stopped` (`mpdash-fw is not active …`); после проверки – `up.sh` (ставит правила заново), удалив флаг;
- проверка: `$S/mpdash-fw.sh status` – `active 6 jump rules to MPDASH-FW …`; `iptables -S INPUT | grep MPDASH-FW`, `iptables -t mangle -S PREROUTING | grep MPDASH-FW`, то же `ip6tables`.

**СТОП** (`up.sh` ничего не меняет), если `MPDASH-FW` или `mpdash-fw.service` уже есть и не записаны нами, если iptables не отвечает или нет совпадений `conntrack` / `addrtype`, если существующая сеть проекта `mpdash` не на мосту `br-mpd*` (создана до этой версии: `rollback.sh`, затем `up.sh`).

Откат (`rollback.sh`, шаг 12): после удаления контейнеров – переходы и цепочки `MPDASH-FW` (оба семейства, обе таблицы), только если они ровно как в `fw-installed`; drop-in `docker.service.d/mpdash-fw.conf`, затем юнит – только при совпадении sha256 (`systemctl disable`, удаление файлов, `daemon-reload`); drop-in изменён руками – `mpdash-fw` не трогает ничего (drop-in, юнит, правила; drop-in может требовать юнит), код выхода 1. Применены частично (сбой посреди `apply`) – `status` = `partial`, `up.sh` доставит, `rollback.sh` снимет. Изменены руками – `mpdash-fw: the MPDASH-FW rules differ …`, всё остаётся, код выхода 1. Вручную: `iptables -D INPUT -i br-mpd+ -j MPDASH-FW; iptables -F MPDASH-FW; iptables -X MPDASH-FW` и `iptables -t mangle -D PREROUTING -i br-mpd+ -m addrtype --dst-type LOCAL -j MPDASH-FW; iptables -t mangle -D FORWARD -i br-mpd+ -o tailscale0 -j MPDASH-FW; iptables -t mangle -F MPDASH-FW; iptables -t mangle -X MPDASH-FW`, то же `ip6tables`.

## Что получится

| Сервис | Что | Порт на хосте | Сети | CPU / память |
|---|---|---|---|---|
| `db` | Supabase Postgres 17 | – | internal | 1.0 / 1536M |
| `auth` | GoTrue v2.199.0 | – | internal | 0.25 / 192M |
| `rest` | PostgREST (наружу закрыт) | – | internal | 0.1 / 96M |
| `api-gw` | Envoy → GoTrue | 127.0.0.1:18300 | internal, edge | 0.25 / 192M |
| `worker` | синхронизация WB / Ozon по расписанию | – | internal, egress | 0.35 / 512M |
| `api` | REST API `/api/*` | 127.0.0.1:18301 | internal, edge | 0.25 / 384M |
| `mcp` | MCP (после шага 9) | 127.0.0.1:18302 | internal, edge | 0.25 / 256M |
| `web` | кабинет Next.js | 127.0.0.1:18303 | internal, edge | 0.4 / 512M |
| `bot` | Telegram-бот (раздел «Бот») | – | egress | 0.05 / 128M |
| `migrate` | разовый `worker migrate` | – | сеть `db` | 0.1 / 256M |

Итого 3.0 CPU и 4064 MiB (без `migrate` – 2.9 и 3808). Данные и секреты – `/srv/mpdash` (root 0700). Логи – `json-file`, 10 МБ × 5 на контейнер. Хосты – `mpdash.example.com` (кабинет, `/api/*`, `/auth/v1/*`) и `mpdash-mcp.example.com` (`/mcp`).

Обозначения: **СТОП** – дальше не идти; что делать – в строке. Все команды на хосте – от root в login-shell (`sudo -i`), чтобы `HOME=/root`.

---

## Бот

`@your_dashboard_bot` – сервис `bot` (`apps/bot`): long polling, без портов и webhook, только сеть `egress` (api.telegram.org), свой uid 10005. «Старт» и `/start` – приветствие, клавиатура «Старт» / «Мой доступ» и статус: открыт – кнопка «Открыть кабинет» (мини-приложение), нет – «Запросить доступ» (администраторы получают имя, @username и Telegram ID; доступ бот сам не выдаёт). Кнопка меню «Кабинет» видна всем. Вход в кабинет из мини-приложения – по Telegram ID, без почты и пароля; для обычного браузера бот по кнопке «Ссылка для входа в браузере» (или `/link`) присылает одноразовую ссылку на 10 минут под спойлером (`docs/web/README.md`, «Вход через Telegram»). Бот даёт ссылку только ID из `MPDASH_BOT_ALLOWED_TG_IDS`, а веб пускает только Telegram ID, привязанный к учётной записи кабинета (`seed-access.sh link-telegram`, шаг 8) – нужно и то и другое. Почта и пароль (шаги 7–8) остаются запасным путём. При запуске бот снимает webhook, если он был установлен.

**Токен** – до шага 4: без файла preflight и `up.sh` останавливаются. С рабочего компьютера, после `install -d` из шага 3 (токен идёт через stdin – не в аргументах и не на экране):

```bash
(
  set -a; . ~/mpdash-secrets/telegram-bot.env; set +a
  : "${MPDASH_BOT_TOKEN:?в telegram-bot.env нет MPDASH_BOT_TOKEN}" &&
    printf '%s' "$MPDASH_BOT_TOKEN" | ssh root@<SERVER_IP> 'umask 077; cat >/srv/mpdash/secrets/telegram-bot.token && chown 10005:10005 /srv/mpdash/secrets/telegram-bot.token && chmod 600 /srv/mpdash/secrets/telegram-bot.token'
)
```

**Переменные** в `/srv/mpdash/secrets/stack.env`:

| Переменная | Значение | Смысл |
|---|---|---|
| `MPDASH_BOT_ALLOWED_TG_IDS` | пусто; пример `100000001` | Telegram ID с открытым доступом, через запятую |
| `MPDASH_BOT_ADMIN_TG_IDS` | пусто; пример `100000001,100000002` | кому приходят заявки, через запятую |

Следующих людей добавляйте после их заявки через «Запросить доступ». Новый `stack.env` получает эти строки из `env.example`; если он создан раньше бота – дописать редактором (`up.sh` их не добавляет; с пустыми списками бот всем отвечает «Доступа пока нет», а заявки не отправляются). Администратор должен один раз нажать «Старт»: первым бот написать не может.

**Запуск**: `up.sh` поднимает бота последним, после остального стека и сторожа диска, и ждёт `healthy` не дольше 3 минут. Если бот не поднялся, остальное уже работает, а `smoke` показывает `FAIL  bot` – разобраться по логам (ниже) и запустить `bot-up.sh`; откат всего стека из-за этого не нужен.

**Добавить ID**: взять Telegram ID из заявки, дописать через запятую в `MPDASH_BOT_ALLOWED_TG_IDS` (при необходимости и в `MPDASH_BOT_ADMIN_TG_IDS`), файл не печатать, затем `/srv/mpdash/src/deploy/shared/bot-up.sh` – пересоздаётся только `bot`, остальные сервисы не останавливаются. Не поднимать бота вручную через `docker compose up`: следующий `up.sh` откажется от незаписанного контейнера.

**Замена токена**: переписать файл той же командой, затем `up.sh` (не только `bot-up.sh`): веб проверяет вход через Telegram своей копией токена `web-telegram-bot.token` (uid 10004), её обновляет `up.sh`. `bot-up.sh` при разных файлах предупреждает `WARNING: the bot token changed`.

**Проверка**: `docker compose -p mpdash -f /srv/mpdash/src/deploy/shared/compose.yml --env-file /srv/mpdash/secrets/stack.env logs --tail 30 bot` – есть `bot.polling`, контейнер `healthy`; затем «Старт» в Telegram. `bot.fatal` со `status` 401 – неверный токен; `bot.poll_failed` со `status` 409 – тот же токен опрашивает другой процесс (остановить его).

## Шаг 1. Сборка образа – на рабочем компьютере, не на хосте

Нужен Docker с buildx. Сборка на хосте нагрузила бы CPU и диск рядом с работающими сервисами.

```bash
cd marketplace-dashboard
git checkout <проверенный коммит>
deploy/shared/build-images.sh
git archive --format=tar.gz -o dist/mpdash-src-$(git rev-parse --short=12 HEAD).tar.gz HEAD
```

Ожидается: `wrote …/dist/mpdash-app-<tag>.tar and …/dist/mpdash-app-<tag>.tar.sha256`. `<tag>` – 12 символов коммита.
**СТОП**, если `working tree not clean` или ошибка сборки.

Сейчас на хост идёт только код; архив образа – в шаге 4, после проверки места:

```bash
scp dist/mpdash-src-<tag>.tar.gz root@<SERVER_IP>:/root/
wc -c <dist/mpdash-app-<tag>.tar   # размер архива в байтах – для preflight --archive-size в шаге 4
```

## Шаг 2. Снимок хоста до выкладки

```bash
ssh root@<SERVER_IP>
sudo -i
systemctl list-units --type=service --state=running --no-legend | awk '{print $1}' | sort >/root/mpdash-before-units.txt
docker ps --format '{{.Names}} {{.Image}} {{.Status}}' | sort >/root/mpdash-before-containers.txt
ss -Htln | awk '{print $4}' | sort >/root/mpdash-before-ports.txt
```

## Шаг 3. Код и ключи

```bash
install -d -m 700 -o root -g root /srv/mpdash /srv/mpdash/src /srv/mpdash/secrets /srv/mpdash/images
tar -xzf /root/mpdash-src-<tag>.tar.gz -C /srv/mpdash/src
```

Ключи маркетплейсов (ключи копировать только по ssh, не через мессенджеры). Файлы кладутся с владельцем uid 10001 (пользователь `worker` в контейнере) и правами 0600 (четвёртый обязательный файл, токен бота, – раздел «Бот»):

```bash
install -m 600 -o 10001 -g 10001 <файл ключа WB>            /srv/mpdash/secrets/wildberries-api.key
install -m 600 -o 10001 -g 10001 <ozon-seller-api.env>      /srv/mpdash/secrets/ozon-seller-api.env
install -m 600 -o 10001 -g 10001 <ozon-performance-api.env> /srv/mpdash/secrets/ozon-performance-api.env
```

Формат: `wildberries-api.key` – одна строка ключа; `ozon-seller-api.env` – `OZON_CLIENT_ID=…`, `OZON_API_KEY=…`; `ozon-performance-api.env` – `OZON_PERF_CLIENT_ID=…`, `OZON_PERF_CLIENT_SECRET=…` (имена по умолчанию в `apps/worker/src/config.ts:28-29`, переменные `MPDASH_OZON_PERF_CLIENT_ID_VAR` / `MPDASH_OZON_PERF_CLIENT_SECRET_VAR`).

## Шаг 4. Проверка хоста (только чтение), затем архив образа

Сначала – preflight без архива: его размер (байты из шага 1) вычитается из свободного места на разделах `/srv/mpdash` и корня docker. Ничего не копируется и не меняется:

```bash
/srv/mpdash/src/deploy/shared/preflight.sh --archive-size <байты из шага 1>
```

Ожидается последняя строка `preflight: PASS`, строки `OK` по docker, containerd, caddy, CPU, памяти, диску (`free on … after the archive`), портам 18300–18303, `/srv/mpdash`, ключам, Caddy (конфиг валиден, работающий конфиг равен файлу, admin API отвечает, список существующих сайтов). Слушатели хоста не на loopback (`127.0.0.53%lo:53` systemd-resolved – loopback) – `OK    non-loopback listeners isolated from mpdash containers by mpdash-fw: …`. Строки `PLAN` – что будет сделано дальше, среди них `mpdash-fw: no MPDASH-FW rules in place – up.sh puts MPDASH-FW …` и `copy the archive (… MiB) to /srv/mpdash/images, then rerun preflight with --images`.

**СТОП** при `preflight: FAIL`. Ничего не изменено, архив **не копировать**. Частые причины:
- `docker is 'inactive'` / `containerd` – не запускать отсюда, сначала разобраться с самим сервером;
- `port 1830x is in use` – порт занят чужим процессом, выбрать другой нельзя без правки `compose.yml` и `mpdash.caddy`;
- `MemAvailable … < 6144 MiB`, `free on … after the archive < 30 GiB` – места мало, не выкладывать;
- `missing tools: …` – на сервере с другими сервисами сначала спросить его владельца;
- `mpdash-fw cannot be installed: …` – изоляцию поставить нельзя (iptables не отвечает, нет `conntrack` / `addrtype`, чужая цепочка `MPDASH-FW` или чужой `mpdash-fw.service`): без неё контейнеры достанут другие службы хоста – не выкладывать.

Только после этой проверки – архив и его sha256 в `/srv/mpdash/images` (с рабочего компьютера) и повторный preflight уже с архивом:

```bash
scp dist/mpdash-app-<tag>.tar dist/mpdash-app-<tag>.tar.sha256 root@<SERVER_IP>:/srv/mpdash/images/
```

```bash
/srv/mpdash/src/deploy/shared/preflight.sh --images /srv/mpdash/images/mpdash-app-<tag>.tar
```

Ожидается `preflight: PASS` и `PLAN  load /srv/mpdash/images/mpdash-app-<tag>.tar after its sha256 check`.

## Шаг 5. `docker compose` (только если в шаге 4 была строка PLAN про compose)

```bash
/srv/mpdash/src/deploy/shared/compose-plugin.sh
```

Ожидается `docker compose v2.40.3 installed to /root/.docker/cli-plugins (sha256 ok)` или `already present – reused`. Без доступа к GitHub с хоста: скачать `docker-compose-linux-x86_64` v2.40.3 на рабочем компьютере, `scp`, затем `compose-plugin.sh --file /root/docker-compose-linux-x86_64`.
**СТОП** при `sha256 mismatch` или `HOME is …` (зайти через `sudo -i`).

## Шаг 6. Запуск стека

```bash
/srv/mpdash/src/deploy/shared/up.sh --images /srv/mpdash/images/mpdash-app-<tag>.tar \
  --web-domain cabinet.ваш-домен.ru --mcp-domain mcp.ваш-домен.ru
```

Домены нужны один раз: `up.sh` записывает их в `stack.env` (`MPDASH_WEB_DOMAIN`, `MPDASH_MCP_DOMAIN`), и дальше все адреса – в compose, Caddy, GoTrue, MCP и боте – берутся оттуда. Сменить домен: `up.sh` с новыми доменами, затем `caddy-add.sh`. Ниже `mpdash.example.com` и `mpdash-mcp.example.com` – примеры этих двух доменов.

Что делает и что видно в выводе:
1. проверки до любых изменений (lock, чужие ресурсы `mpdash`, стоп-флаг сторожа диска, `cron` активен – иначе `STOP: cron is '…'`), снова preflight (`preflight: PASS`);
2. каталоги `/srv/mpdash/{data/db,data/db-config,secrets,state,images,backups}` (root 0700); изоляция до первого контейнера: `mpdash-fw: active 6 jump rules to MPDASH-FW (INPUT, PREROUTING, FORWARD -o tailscale0; iptables ip6tables)`, `mpdash-fw: unit written: /etc/systemd/system/mpdash-fw.service`, `mpdash-fw: docker.service drop-in written: /etc/systemd/system/docker.service.d/mpdash-fw.conf (Requires= / After=mpdash-fw.service)`, `mpdash-fw.service enabled and started (runs before docker.service at boot; docker.service requires it)` (раздел «Изоляция от служб хоста»);
3. `created /srv/mpdash/secrets/stack.env (values not printed)`, пароли ролей `mpdash_sync`, `mpdash_app`, `mpdash_read`, `mpdash_mcp`, ключ `mcp-log.key`; у каждого файла – 0600 и uid сервиса-читателя (worker 10001, api 10002, mcp 10003, web 10004);
4. `loaded /srv/mpdash/images/mpdash-app-<tag>.tar (sha256 ok, only mpdash-app:<tag>)`, id образа записан в `/srv/mpdash/state/images-owned`, загрузка закреплённых образов Supabase;
5. `db` до healthy; при обновлении (база уже есть) – `worker`, `api`, `mcp`, `web` прежней версии останавливаются (числа строк не меняются во время проверки), дамп и пробное восстановление: `trial restore into mpdash_restore_check: N tables in core / ops / app, same row counts; scratch dropped`, `backup: /srv/mpdash/backups/pre-migrate-<время>.dump (verified by a trial restore …)`; затем `migrations applied (worker migrate)`, `role passwords set: …`;
6. `MPDASH_MCP_ALLOWED_USERS empty – mcp stopped and removed` (на первом запуске это нормально), `compose project mpdash up`;
7. старые образы удаляются только по id из `images-owned` (текущий и предыдущий остаются), архивы – два последних; `watchdog cron file written: /etc/cron.d/mpdash-watchdog`;
8. smoke: `OK` по каждому сервису, `limits: … total within 3 CPU / 5 GiB …`, `mpdash-fw: active …`, `every network of mpdash on a br-mpd* bridge`, `isolation: from worker no host listener answers (…)` и то же `from api` и `from bot` (из контейнера TCP-соединение на каждый слушатель хоста не на loopback, `0.0.0.0` / `[::]` – через адрес шлюза моста mpdash; все должны не ответить), `worker egress: TCP 443 to WB and Ozon`, `port 1830x only on 127.0.0.1`, HTTP-проверки (ответы через опубликованные порты = Caddy → `127.0.0.1:1830x` работает), итог `smoke: PASS`. `FAIL  isolation: … reaches host listeners …` – **СТОП** и откат (шаг 12).

**СТОП** на любой строке `STOP:` или `smoke: FAIL`: `docker compose -p mpdash logs --tail 100 <сервис>`; если не ясно – откат (шаг 12, данные сохраняются). Повторный запуск `up.sh` безопасен: существующие секреты и данные не перезаписываются. Отдельно:
- `the dump does not restore to the same rows` – дамп не восстановился в `mpdash_restore_check` с теми же числами строк (строки `<` – живая база, `>` – восстановленная): миграции не запускались, живая база не тронута, сервисы mpdash остановлены (прежнюю версию вернёт `docker compose -p mpdash -f $S/compose.yml --env-file /srv/mpdash/secrets/stack.env --profile mcp start`); прислать вывод и `/srv/mpdash/backups/pre-migrate-<время>.dump.restore-errors`, не повторять. Ошибки `pg_restore` на объектах Supabase (`trial restore: pg_restore reported N errors`) сами по себе не стоп – решают числа строк;
- `the disk watchdog stop flag appeared during this run` – сторож диска сработал во время запуска (пока `up.sh` держит lock, cron-тики сторожа пропускаются, поэтому `up.sh` после старта сам один раз запускает его проверку), `worker` снова остановлен: освободить место, удалить флаг, повторить.

Проверка, что другие сервисы не задеты:

```bash
systemctl list-units --type=service --state=running --no-legend | awk '{print $1}' | sort | diff /root/mpdash-before-units.txt -
docker ps --format '{{.Names}} {{.Image}} {{.Status}}' | grep -v '^mpdash-' | sort | diff <(grep -v '^mpdash-' /root/mpdash-before-containers.txt) -
```

Ожидается: пусто (у статусов чужих контейнеров меняется только время `Up …` – сверить имена и образы). **СТОП** и откат, если исчез или перезапустился чужой сервис.

## Шаг 7. Учётные записи продавца и владельца

Регистрация закрыта (`DISABLE_SIGNUP=true`), учётные записи создаёт admin API GoTrue через порт шлюза. Ключ и пароль идут в `curl` из файлов, не через аргументы:

```bash
cd /srv/mpdash/state
umask 077
printf 'apikey: %s\nAuthorization: Bearer %s\n' \
  "$(grep -m1 '^SERVICE_ROLE_KEY=' /srv/mpdash/secrets/stack.env | cut -d= -f2-)" \
  "$(grep -m1 '^SERVICE_ROLE_KEY=' /srv/mpdash/secrets/stack.env | cut -d= -f2-)" >admin.hdr
read -r -p 'email: ' EMAIL; read -r -s -p 'password: ' PW; echo
printf '{"email":"%s","password":"%s","email_confirm":true}' "$EMAIL" "$PW" >user.json; unset PW
curl -s -H @admin.hdr -H 'Content-Type: application/json' --data @user.json http://127.0.0.1:18300/auth/v1/admin/users | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id"))'
rm -f user.json
```

Ожидается UUID пользователя – записать. Повторить для второй учётной записи, затем `rm -f admin.hdr`.
Снаружи `/auth/v1/admin/*` закрыт Caddy (404) – это только локальный путь.

## Шаг 8. Списки доступа

```bash
S=/srv/mpdash/src/deploy/shared
$S/seed-access.sh allowed-user <почта владельца> owner <UUID владельца>
$S/seed-access.sh allowed-user <почта продавца> seller <UUID продавца>
$S/seed-access.sh list
```

Ожидается `allowed_user upserted` и обе строки в списке. Значения берутся только из аргументов, в SQL идут переменными `psql`.

Вход через Telegram – привязать Telegram ID к учётной записи (ID владельца – свой, продавца – из его заявки «Запросить доступ»):

```bash
$S/seed-access.sh link-telegram <почта владельца> <Telegram ID владельца>
$S/seed-access.sh list
```

Ожидается `telegram id linked` и `telegram_id` в строке владельца. Нужен `auth_user_id` в этой строке (UUID из шага 7, `allowed-user … owner <UUID>`): без него `link-telegram` отказывает, а веб не входит – сессия выдаётся только существующему пользователю GoTrue с этим UUID и этой почтой. Один Telegram ID – одна учётная запись: при повторной привязке к другой почте он снимается с прежней. `link-telegram <почта> 0` – отвязать. Этот же ID должен быть в `MPDASH_BOT_ALLOWED_TG_IDS` (раздел «Бот»), иначе бот не даст ссылку для браузера.

Проверка: открыть кабинет из бота – «Входим через Telegram…», затем сводка, формы почты нет; в боте «Ссылка для входа в браузере» – ссылка открывается в браузере один раз, второй раз – «Ссылка уже использована».

## Шаг 9. MCP

1. Проверка прав хука (до его включения, `docs/mcp/README.md`, «Деплой», п. 2):
   ```bash
   $S/seed-access.sh hook-check
   ```
   Ожидается `hook-check: OK`. **СТОП** при `FAIL`: хук не включать (он сломал бы выдачу всех токенов, включая вход в веб); `docker compose -p mpdash -f $S/compose.yml --env-file /srv/mpdash/secrets/stack.env run --rm migrate migrate --reapply`, затем снова `hook-check`.
2. В `/srv/mpdash/secrets/stack.env` (редактором, файл не печатать): `MCP_HOOK_ENABLED=true`, `MPDASH_MCP_ALLOWED_USERS=<UUID владельца>,<UUID продавца>`.
3. `$S/up.sh` (без `--images`, тег уже записан). Ожидается `smoke: PASS` с `mcp running, healthy`, `mcp without token -> 401: 401`, `mcp PRM: 200`.
4. Клиенты OAuth (Claude Code, Claude.ai, ChatGPT) – регистрация по `docs/mcp/README.md`, «Регистрация клиентов» (DCR выключен), затем для каждого:
   ```bash
   $S/seed-access.sh mcp-client '<client_id>' 'Claude Code'
   ```
   Переменные хука `GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED` / `_URI` сверены с исходником GoTrue v2.199.0 (`internal/conf/configuration.go`: поле `Hook` с `split_words` – строка 509, `CustomAccessToken` – 969, поля `URI` / `Enabled` – 990-992, префикс `GOTRUE_`); на живом GoTrue проверить, что токен MCP-клиента получает `aud = https://mpdash-mcp.example.com/mcp`.

## Шаг 10. Caddy

DNS обоих доменов – A-записи на хост (без проксирования), иначе Caddy не получит сертификаты. На новом сервере оставьте в Caddyfile сайт `:80 { … }` из пакета Caddy: по нему `caddy-add.sh` видит, что Caddy жив до и после правки.

```bash
$S/caddy-add.sh               # если preflight писал «existing import line picks it up»
$S/caddy-add.sh --add-import  # если preflight писал «caddy-add.sh --add-import appends ONE line» (в Caddyfile нет import)
```

Файлы mpdash в Caddy – только `/etc/caddy/sites/mpdash.caddy` (0644, файл из репозитория с вашими доменами) и `/etc/caddy/sites/mpdash-edge.secret` (0640 root:caddy, заголовок `X-Mpdash-Edge` из `stack.env`). С `--add-import` порядок такой: бэкап `/srv/mpdash/state/Caddyfile.mpdash-bak.<время>`, запись для отката `/srv/mpdash/state/caddy-import` (sha256 бэкапа, sha256 «бэкап + строка», путь бэкапа, `import-added-by-us`) – и только потом новый Caddyfile: временный файл в `/etc/caddy` с тем же владельцем, правами, ACL и xattrs, fsync, переименование поверх (частично записанного Caddyfile не бывает).

Что видно: `existing sites before the change:` со списком существующих сайтов и их кодами, `caddy validate: OK; reloading`, итог `existing sites unchanged after the reload; mpdash.caddy is live at …`.

Если после reload у любого существующего сайта поменялся код: `existing sites CHANGED after the reload:` со строками `<url>: before X, after Y`, затем автоматически – `POST /load` сохранённого работающего конфига (`saved running config loaded back`), возврат файлов (Caddyfile – из бэкапа, только если он ровно «бэкап + строка import»), validate, второй reload, повторная проверка. Итог `mpdash.caddy was reverted automatically` – записи в `/srv/mpdash/state` уже прежние. **СТОП**: прислать вывод, не повторять.
Если `caddy validate failed` – reload не делался, файлы возвращены. Если `reload … failed` – Caddy остался на старой конфигурации, файлы возвращены.
Если итог `reverted, but sites still differ` или любая строка `state records kept` – записи `caddy-installed` / `caddy-import` оставлены для `rollback.sh` и ручной проверки. При `POST /load of the saved config failed` – сразу вручную: `curl -X POST -H 'Content-Type: application/json' --data-binary @/srv/mpdash/state/caddy-live.before.json http://localhost:2019/load`, затем файлы (или весь откат – шаг 12, `rollback.sh` найдёт файлы mpdash по записям). Файлы вручную: удалить `/etc/caddy/sites/mpdash.caddy` и `/etc/caddy/sites/mpdash-edge.secret`, Caddyfile – из бэкапа через временный файл и переименование (`cp -a /etc/caddy/Caddyfile /etc/caddy/.Caddyfile.restore && cat /srv/mpdash/state/Caddyfile.mpdash-bak.<время> >/etc/caddy/.Caddyfile.restore && sync /etc/caddy/.Caddyfile.restore && mv /etc/caddy/.Caddyfile.restore /etc/caddy/Caddyfile`), `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`, `systemctl reload caddy`.

Изменения конфигурации Caddy через admin API (не через файл) теряются при любом reload – если кто-то так делает на этом хосте, сначала перенести их в файл.

## Шаг 11. Проверка через Caddy и снаружи

```bash
$S/smoke.sh --caddy
```

Ожидается `smoke: PASS`: `caddy: auth health: 200`, `PostgREST closed: 404`, `password grant closed: 404`, `consent API closed: 404`, `DCR closed: 404`, `OAuth metadata: 200`, `web login: 200`, `mcp without token -> 401` (после шага 9).

С рабочего компьютера:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://mpdash.example.com/login                          # 200
curl -s -o /dev/null -w '%{http_code}\n' https://mpdash.example.com/rest/v1/                       # 404
curl -s -o /dev/null -w '%{http_code}\n' https://mpdash.example.com/auth/v1/oauth/authorizations/x # 404
curl -si -X POST https://mpdash-mcp.example.com/mcp | grep -i '^www-authenticate'                 # Bearer resource_metadata=…
```

Затем вход в кабинет под своей учётной записью, сводка открывается; MCP Inspector / Claude Code проходит авторизацию и экран согласия.

Приёмка (повторить проверку шага 6):
- `ss -Htln | grep -E ':1830[0-3]'` – только `127.0.0.1`;
- `docker stats --no-stream $(docker ps -q --filter label=com.docker.compose.project=mpdash)` – лимиты как в таблице;
- `diff` списков чужих служб и контейнеров – пусто;
- `ls /etc/caddy /etc/caddy/sites` – добавлены только `sites/mpdash.caddy` и `sites/mpdash-edge.secret` (и строка import в Caddyfile, если был `--add-import`; бэкап `Caddyfile.mpdash-bak.*` – в /srv/mpdash/state).

## Шаг 12. Откат

```bash
$S/rollback.sh                # Caddy-файл mpdash и строка import (если добавляли) убраны, validated reload; compose down -p mpdash; затем mpdash-fw (MPDASH-FW, mpdash-fw.service); данные в /srv/mpdash остаются
$S/rollback.sh --keep-caddy   # контейнеры и mpdash-fw, Caddy остаётся
# Удаление данных – НЕ скриптом (откат никогда не удаляет /srv/mpdash): только решением владельца,
# после `findmnt -R /srv/mpdash` (ничего не смонтировано внутри) и сверки владельца root 0700.
# Бэкап перед миграциями: /srv/mpdash/backups/pre-migrate-*.dump (+ .sha256), каждый проверен пробным
# восстановлением в mpdash_restore_check (числа строк всех таблиц core / ops / app = живой базе). Восстановление:
#   docker compose -p mpdash ... stop worker api mcp web auth rest
#   docker compose -p mpdash ... exec -T db pg_restore -h localhost -U supabase_admin -d postgres --clean --if-exists --single-transaction < DUMP
# Откат Caddy вручную: curl -X POST -H 'Content-Type: application/json' --data-binary @/srv/mpdash/state/caddy-live.before.json http://localhost:2019/load
```

Ожидается `Caddy: mpdash's files removed, reloaded`, `Caddy: existing sites unchanged`, `compose project mpdash: recorded containers and networks removed`, `mpdash-fw: recorded rules removed`, `mpdash-fw: docker.service drop-in removed: /etc/systemd/system/docker.service.d/mpdash-fw.conf`, `mpdash-fw: unit removed: /etc/systemd/system/mpdash-fw.service`, `data kept in /srv/mpdash`. Правила `mpdash-fw` убираются только после контейнеров и только если они ровно как в `/srv/mpdash/state/fw-installed` (иначе остаются, код выхода 1 – раздел «Изоляция от служб хоста»). Caddyfile возвращается из бэкапа (временный файл и переименование) только если он ровно «бэкап + строка import»; иначе `not exactly backup + our import line` – Caddy не трогается, проверить вручную. Если после reload сайты изменились (`existing sites CHANGED`), записи `caddy-installed` / `caddy-import` остаются до успешной повторной проверки. Удаляются только контейнеры и сети с меткой `com.docker.compose.project=mpdash`. Образ остаётся: `docker image rm <id из /srv/mpdash/state/images-owned>` вручную при желании. Плагин compose (если ставили): `rm /root/.docker/cli-plugins/docker-compose`.

## Обновление

Новый коммит – шаг 1, шаг 4 (сначала `preflight.sh --archive-size`, потом копирование архива в `/srv/mpdash/images`), затем `up.sh --images /srv/mpdash/images/mpdash-app-<новый tag>.tar` (дамп с пробным восстановлением, миграции применятся сами, данные и секреты сохраняются). Изменился `mpdash.caddy` – снова `caddy-add.sh` (одинаковый файл – «nothing to do», без reload).

Выкладка входа через Telegram (миграция `0019_login_nonce.sql`, новые секреты `web-service-role.key` и `web-telegram-bot.token` у `web`) – обычным `up.sh --images …`: миграция применяется сама, оба файла `up.sh` создаёт сам (из `SERVICE_ROLE_KEY` в `stack.env` и из `telegram-bot.token`, 0600, uid 10004). `mpdash.caddy` не менялся: `/login/telegram` и `/login/link*` идут в `web` общим правилом. После `up.sh` – шаг 8, `link-telegram`.

### Миграция 0020 (индексы для скорости экранов)

`0020_perf_indexes.sql` создаёт три индекса обычным `CREATE INDEX` (в миграции один транзакционный блок, `CONCURRENTLY` невозможен): пока строится индекс, таблица не принимает записи, и `worker` встал бы в очередь за ним. Поэтому:

- применяется **только через `deploy/shared/up.sh`**: перед миграциями он останавливает `worker`, `api`, `mcp`, `web` (шаг 5, дамп и миграции идут при остановленных писателях), и после них поднимает всё;
- вручную на живой базе – только после остановки ВСЕХ писателей (`worker`, `api`, `mcp`, `web`: `docker compose -p mpdash -f $S/compose.yml --env-file /srv/mpdash/secrets/stack.env --profile mcp stop worker api mcp web`). Миграция сама начинается с `set local lock_timeout = '5s'`: если блокировку таблицы за 5 секунд взять не удалось, она откатывается целиком и падает быстро, а не висит и не держит `worker` за собой;
- `CREATE INDEX IF NOT EXISTS` пропускает индекс с тем же именем, даже если он `INVALID` (остался от оборванного `CREATE INDEX CONCURRENTLY`, запущенного руками). После применения проверить, что все три годны (ожидается `t` в каждой строке и три строки):

```sql
select c.relname, i.indisvalid
from pg_index i join pg_class c on c.oid = i.indexrelid
where c.relname in ('sync_run_ok_idx', 'ad_stat_daily_direct_date_idx', 'order_line_live_idx')
order by c.relname;
```

Строка с `f` – индекс негодный: `drop index <schema>.<имя>;` (владелец `mpdash_owner`) и повторить `worker migrate` (или `up.sh`); миграция идемпотентна и создаст индекс заново.

Бэкап базы по расписанию в этом варианте не автоматизирован (таймера нет; `up.sh` делает дамп только перед миграциями): вручную –
`docker compose -p mpdash -f $S/compose.yml --env-file /srv/mpdash/secrets/stack.env exec -T db pg_dump -U supabase_admin -h localhost -Fc postgres >/srv/mpdash/backups/db-$(date -u +%F).dump`.

## Риски для других сервисов хоста

- **Общий демон Docker.** Проект `mpdash` живёт в том же dockerd/containerd, что и чужие контейнеры. Скрипты демон не перезапускают и не настраивают, но сбой или OOM демона затронет обе системы; `docker load` и `pull` (~1–2 ГБ) нагружают диск во время шага 6.
- **Общие ресурсы.** Лимиты 3.0 CPU и 4064 MiB жёсткие на контейнеры, но диск и сеть общие: рост базы и логов (≤ 50 МБ на контейнер) съедает место других сервисов; лимитов на I/O нет.
- **Reload Caddy.** Graceful reload общего Caddy может оборвать долгие соединения (WebSocket) других сайтов. Делается один раз на шаге 10 (и второй – только при автооткате). Изменения Caddy через admin API, не записанные в файл, reload уберёт.
- **Сертификаты.** Новые хосты получают сертификаты ACME в том же Caddy; лимиты Let's Encrypt общие для хоста.
- **Сеть.** Docker добавляет правила iptables трёх новых мостов в свои цепочки; `mpdash-fw` добавляет по одному переходу в начало `INPUT` и `mangle PREROUTING` (только для `br-mpd*`, только отбрасывание). Службы хоста из контейнеров mpdash недоступны; фильтра исходящего трафика в интернет нет: `worker` и `bot` – в любой адрес интернета. Если `mpdash-fw.service` при загрузке не отработает (например, переехал каталог `/srv/mpdash/src`), Docker не стартует (drop-in `docker.service.d/mpdash-fw.conf`, раздел «Изоляция от служб хоста»): если Docker на хосте служит только этой системе, это задуманный безопасный сбой – кабинет недоступен, юниты systemd других сервисов работают как раньше, контейнеры без изоляции не поднимаются; после перезагрузки хоста проверить `systemctl is-active mpdash-fw docker`, `$S/mpdash-fw.sh status`, `$S/mpdash-fw.sh boot` и `$S/smoke.sh`. Сторож остаётся второй линией: правила, сброшенные позже (`iptables-restore`, `ufw reload`), – стоп контейнеров в течение 5 минут. Если `tailscaled` перезапустится, его `ts-input` встанет в `INPUT` выше `MPDASH-FW`; это не открывает дыру для обычных соединений – пакеты к адресам хоста отбрасываются раньше, в `mangle PREROUTING`; порядок в `INPUT` важен только для широковещательных пакетов.
- **Локальные порты.** 127.0.0.1:18300–18303 доступны любому процессу хоста : подделка `X-Forwarded-For` в обход Caddy, нагрузка на стек mpdash мимо лимитов Caddy.
- **Root.** Все шаги – от root; ошибка в аргументах скриптов (например `--with-data`) действует с правами root, поэтому удаление данных требует маркер `/srv/mpdash/.mpdash-shared`.
