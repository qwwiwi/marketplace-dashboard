# Marketplace Dashboard

Self-hosted sales analytics for one seller on **Wildberries** and **Ozon**: a web cabinet that also opens as a Telegram Mini App, a REST API, an MCP server for AI agents, a Telegram bot, and a worker that reads the marketplaces on a schedule. The marketplaces are only read, nothing is ever changed there.

**Как поставить свой кабинет – по шагам, простыми словами: [INSTRUCTION.md](INSTRUCTION.md).**

## Что внутри / What is inside

| Путь / Path | Что это / What |
|---|---|
| `apps/worker` | забирает данные WB, Ozon и Ozon Performance по расписанию / syncs data on a schedule |
| `apps/web` | кабинет (Next.js) и мини-приложение Telegram / web cabinet and Mini App |
| `apps/api` | REST API, только чтение / read-only REST API |
| `apps/mcp` | MCP-сервер: ИИ-агент сам читает цифры / MCP server for AI agents |
| `apps/bot` | Telegram-бот: вход и заявки на доступ / login and access requests |
| `apps/cli` | программа `mpdash`: подключает терминал и ИИ-агента по коду / CLI, connects a terminal or an AI agent by a code |
| `packages/queries` | запросы к базе и проверка бренда / shared queries, brand check |
| `db/migrations` | структура базы (Postgres 17, Supabase) / database schema |
| `deploy/shared` | установка на сервер: Docker Compose + Caddy / deployment |
| `brand.json`, `brand/` | название, цвета, логотип, тексты бота / name, colours, logo, bot texts |

## Своё название и логотип / Branding

Edit `brand.json`, put a square logo into `brand/`, then:

```bash
npm ci
node scripts/brand.ts icons
node scripts/brand.ts check
```

Domains and Telegram ids belong to the server, not to the code: `deploy/shared/env.example`.

## Разработка / Development

Node.js 22.18+ and Postgres 17 (`PG_BIN` = the directory with `initdb`).

```bash
npm ci && npm ci --prefix apps/worker
scripts/check.sh
```

## Документация / Docs

- [INSTRUCTION.md](INSTRUCTION.md) – установка для нового продавца / step-by-step setup (Russian)
- [docs/deploy-shared.md](docs/deploy-shared.md) – подробности установки, откат, обновление / deployment reference
- [docs/architecture.md](docs/architecture.md) – устройство и метрики / architecture
- [docs/web/README.md](docs/web/README.md), [docs/rest-api/README.md](docs/rest-api/README.md), [docs/mcp/README.md](docs/mcp/README.md) – кабинет, API, MCP
- [docs/api/cli-login.md](docs/api/cli-login.md) – подключить своего ИИ-агента или терминал / connect an AI agent or a terminal
- [docs/demo-data.md](docs/demo-data.md) – демо-магазин без ключей маркетплейсов / synthetic demo data, no marketplace keys
- [docs/ozon-ingest.md](docs/ozon-ingest.md) – данные Ozon собирает скрипт на компьютере продавца, ключей на сервере нет / Ozon data from a collector, no keys on the server
- [docs/demo-to-ingest.md](docs/demo-to-ingest.md) – перевести работающее демо на данные этого скрипта и вернуть обратно / switch a live demo to collected data and back
- [docs/yandex-market.md](docs/yandex-market.md) – где подключать Яндекс Маркет (кода нет) / where a Yandex Market adapter goes
- [docs/upstream-port.md](docs/upstream-port.md) – перенос обновлений исходного продукта (для разработчиков) / porting an upstream release
- [docs/deploy-rootless.md](docs/deploy-rootless.md) – второй, сложный вариант установки базы / optional rootless variant

Keys, tokens and `.env` files never go into git. Test data in this repository is synthetic.
