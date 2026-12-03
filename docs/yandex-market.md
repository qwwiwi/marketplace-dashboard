# Яндекс Маркет: где подключать

Кода для Яндекс Маркета в репозитории нет. Здесь – места, которые надо дописать, и правила, которые уже действуют для WB и Ozon. Образец для нового адаптера («переходника» к API маркетплейса) – Ozon: `apps/worker/src/sources/ozon/` и `apps/worker/src/jobs/ozon.ts`.

Адреса методов, лимиты и виды ключей берите из официальной документации: https://yandex.ru/dev/market/partner-api/doc/ru/ . Перед кодом составьте справочник `docs/apis/yandex-market.md` по образцу `docs/apis/ozon-seller.md`: только методы чтения, лимиты, глубина истории, ссылка у каждого факта.

## Интерфейс адаптера

Общего класса «маркетплейс» нет. Адаптер – это две части: клиент API и список задач.

**Клиент** – по образцу `OzonSellerApi` и `WbApi`:

```ts
interface YandexApi {
  http: HttpClient; // apps/worker/src/sources/http.ts: белый список, лимиты, повторы
  call<S extends z.ZodType>(schema: S, req: HttpRequest): Promise<{ data: z.output<S>; res: HttpResponse }>;
}
```

**Задачи** – массив `JobDef` (`apps/worker/src/jobs/types.ts`): `name` (`yandex.orders`), `source` (`yandex`), окно дат по умолчанию и `run(ctx)`. Задача сохраняет ответ в `raw`, приводит его к общей модели `core` и обновляет счётчики. Повторный запуск за тот же период не должен создавать дублей.

## Новые файлы

| Файл | Что в нём |
|---|---|
| `apps/worker/src/sources/yandex/endpoints.ts` | адреса, белый список методов чтения, лимиты |
| `apps/worker/src/sources/yandex/schemas.ts` | проверка ответов (Zod) |
| `apps/worker/src/sources/yandex/api.ts` | клиент: ключ читается из файла при первом запросе |
| `apps/worker/src/jobs/yandex.ts` | задачи и `YANDEX_JOBS` |
| `apps/worker/test/fixtures/yandex/*.json` | выдуманные ответы API, без данных настоящего продавца |
| две миграции `db/migrations/00NN_….sql` (следующий номер – в `docs/MIGRATIONS.md`) | см. ниже |

## Что изменить

| Где | Что |
|---|---|
| `db/migrations` | `yandex` в тип `core.marketplace` (`0003_core.sql`) и в проверку `source` таблицы `raw.api_response` (`0002_raw.sql`). Новое значение типа нельзя использовать в той же транзакции, где его добавили, поэтому миграций две. Старые файлы не менять, строку о новых добавить в `docs/MIGRATIONS.md` |
| `apps/worker/src/jobs/types.ts` | `source` в `JobDef`, клиент в `JobContext` |
| `apps/worker/src/runner.ts` | `YANDEX_JOBS` в карте `JOBS`, кабинет в `accountFor`, клиент в `WorkerDeps` |
| `apps/worker/src/config.ts`, `main.ts` | путь к файлу ключа, создание клиента, ключ в списке `secrets` (его вырезают из текста ошибок) |
| `apps/worker/src/backfill.ts` | окна истории в `backfillWindows` и шаблон источников, после которых пересчитываются витрины |
| `apps/worker/config/schedule.json` | расписание: до `mart.recompute` |
| `apps/worker/src/jobs/mart.ts`, `qa.ts` | расходы на рекламу из удержаний и проверки свежести: сейчас там правила WB и Ozon |
| `packages/queries/src/period.ts`, `util.ts` | `MarketplaceFilter` и `Marketplace`; типы `'wb' \| 'ozon'` в соседних файлах подскажет проверка типов |
| `apps/web/src` | `lib/format.ts` (название), `lib/params.ts`, `components/period-picker.tsx`, `components/freshness.tsx`, `app/(app)/stocks/page.tsx` |
| `apps/mcp/src/tools.ts`, `app.ts` | выбор маркетплейса и описание для агента |
| `docs/rest-api/openapi.yaml` | не руками: `npm run openapi --workspace @mpdash/api` |
| `deploy/shared/lib.sh`, `compose.yml` | файл ключа: `MPDASH_OWNER_SECRETS`, владелец в `mpdash_secret_uid`, `secrets` сервиса `worker` |
| `INSTRUCTION.md` | как получить ключ только на чтение |

## Правила

1. Только чтение. Запрос не из белого списка клиент отклоняет до выхода в сеть.
2. Ключ – в файле `/srv/mpdash/secrets/`, права 0600. Не в переменных, не в логах, не в репозитории.
3. Имена и телефоны покупателей не сохранять: пример – `withoutBuyerData` в `apps/worker/src/jobs/ozon.ts`.
4. Деньги считать без дробных ошибок – через `apps/worker/src/money.ts`.
5. Сначала тесты на выдуманных ответах, потом живой ключ. Итоги за день сверить с кабинетом Маркета.
