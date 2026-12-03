// SQL of scripts/demo-seed.ts: one transaction that fills (or removes) the demo shop. The mart
// rows are not generated here: the statements are the worker's own recompute
// (apps/worker/src/jobs/mart.ts), recorded with the dates written in, so a later recompute of
// the same days changes nothing.
//
// What marks a row as written by this script:
//   core.account      external_id 'demo-seed' (never an Ozon Client-Id)
//   core.*            raw_id = RAW_ID (the worker's ids are positive)
//   core.finance_day  loaded_at = LOADED_AT
//   app.item          sku_code of DEMO_OFFER_IDS
//   ops.sync_run      error_detail = 'demo-seed' (the readers have no grant on this column)
import type { Sql } from '../../apps/worker/src/db/index.ts';
import { recomputeMarts } from '../../apps/worker/src/jobs/mart.ts';
import { addDays } from '../../apps/worker/src/time.ts';
import { buildShop, DEMO_OFFER_IDS, FULL_DAYS, type Shop } from './shop.ts';

const MARK = 'demo-seed';
const RAW_ID = -7_700_000_001;
const LOADED_AT = '2000-01-01T00:00:00Z';
const ROWS_PER_INSERT = 500;

/** The days of the demo shop: FULL_DAYS full days and the end date itself. */
export function demoWindow(end: string): { from: string; to: string } {
  return { from: addDays(end, -FULL_DAYS), to: end };
}

type Value = string | number | boolean | null;

function lit(v: Value): string {
  if (v === null) return 'null';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new RangeError('demo-seed: not a number');
    return String(v);
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return `'${v.replaceAll("'", "''")}'`;
}

/** `statement(valuesClause)` for the rows in batches. */
function batched(rows: readonly (readonly Value[])[], statement: (values: string) => string): string[] {
  const out: string[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const values = rows.slice(i, i + ROWS_PER_INSERT).map((r) => `(${r.map(lit).join(',')})`);
    out.push(`${statement(`(values\n${values.join(',\n')})`)};`);
  }
  return out;
}

/** The statements recomputeMarts would run: $1 and $2 replaced by the SQL given for them. */
async function martStatements(from: string, to: string): Promise<string[]> {
  const out: string[] = [];
  const recorder = {
    unsafe: async (text: string): Promise<{ count: number }> => {
      out.push(`${text.replace(/\$([12])(?!\d)/g, (_, n: string) => (n === '1' ? from : to))};`);
      return { count: 0 };
    },
    begin: async (fn: (tx: unknown) => Promise<void>): Promise<void> => fn(recorder),
  };
  // Only begin() and unsafe() are used by recomputeMarts; nothing is connected.
  await recomputeMarts({ sql: recorder as unknown as Sql }, '', '');
  return out;
}

const DEMO_ACCOUNT = `x.account_id in (select a.id from core.account a where a.marketplace = 'ozon' and a.external_id = '${MARK}')`;
const MARKED = `${DEMO_ACCOUNT} and x.raw_id = ${RAW_ID}`;

/** Rows of core written by this script (alias x), in the order they can be deleted. */
const OWN: readonly (readonly [table: string, condition: string])[] = [
  ['order_line', MARKED],
  ['sale_event', MARKED],
  ['stock_snapshot', MARKED],
  ['finance_line', MARKED],
  ['finance_day', `${DEMO_ACCOUNT} and x.loaded_at = '${LOADED_AT}'`],
  ['ad_stat_daily', MARKED],
  ['ad_campaign', MARKED],
  ['funnel_daily', MARKED],
  ['review', MARKED],
  ['product', MARKED],
];
const OWN_ACCOUNT = `x.marketplace = 'ozon' and x.external_id = '${MARK}'`;

const LOCK = `set local standard_conforming_strings = on;
set local lock_timeout = '15s';
-- No writer may slip a row in between the check and the commit; readers go on.
lock table core.account, ${OWN.map(([t]) => `core.${t}`).join(', ')} in share row exclusive mode;`;

/** Stops the transaction when any table of core has a row this script did not write. */
function guard(): string {
  const cases = [['account', OWN_ACCOUNT] as const, ...OWN]
    .map(([t, c]) => `      when '${t}' then ${lit(c)}`)
    .join('\n');
  return `do $guard$
declare
  t record;
  n bigint;
  foreign_rows text[] := '{}';
begin
  -- Every table of core, also one added later: a table the script does not fill must be empty.
  for t in
    select c.relname as name from pg_class c join pg_namespace s on s.oid = c.relnamespace
    where s.nspname = 'core' and c.relkind in ('r', 'p') order by 1
  loop
    execute format('select count(*) from core.%I x where not coalesce((%s), false)', t.name, case t.name
${cases}
      else 'false' end) into n;
    if n > 0 then
      foreign_rows := foreign_rows || format('core.%s: %s', t.name, n);
    end if;
  end loop;
  if cardinality(foreign_rows) > 0 then
    raise exception 'demo-seed: refused, nothing changed: core has rows this script did not create (%). It fills only an empty database or replaces its own demo data; see docs/demo-data.md',
      array_to_string(foreign_rows, ', ');
  end if;
end
$guard$;`;
}

/** Deletes the demo rows and nothing else; a no-op without them. */
async function removal(): Promise<string[]> {
  const skus = DEMO_OFFER_IDS.map(lit).join(',');
  const demoIds = `(select id from demo_old_account)`;
  const accountUnused = OWN.map(([t]) => `  and not exists (select 1 from core.${t} r where r.account_id = x.id)`).join('\n');
  // total_day is the sum of the cabinets: where others have rows on a demo day, it is
  // computed again from what is left, by the worker's own statements.
  const totals = (await martStatements(
    '(select min(t.day) from mart.total_day t join demo_old_day d on d.day = t.day)',
    '(select max(t.day) from mart.total_day t join demo_old_day d on d.day = t.day)',
  )).filter((s) => /(delete from|insert into) mart\.total_day /.test(s));
  return [
    `create temp table demo_old_account on commit drop as select x.id from core.account x where ${OWN_ACCOUNT};`,
    `create temp table demo_old_day on commit drop as select distinct day from mart.account_day where account_id in ${demoIds};`,
    `create temp table demo_old_item on commit drop as
  select i.id from app.item i where i.sku_code in (${skus}) and exists (select 1 from demo_old_account);`,
    `delete from mart.product_day where account_id in ${demoIds};`,
    `delete from mart.account_day where account_id in ${demoIds};`,
    `delete from mart.total_day t where t.day in (select day from demo_old_day)
  and not exists (select 1 from mart.account_day a where a.day = t.day);`,
    ...totals,
    ...OWN.map(([t, c]) => `delete from core.${t} x where ${c};`),
    `delete from core.account x where ${OWN_ACCOUNT}\n${accountUnused};`,
    // An item a card of somebody else is linked to stays.
    `delete from demo_old_item d where exists (select 1 from core.product p where p.item_id = d.id);`,
    `delete from app.item_cost where item_id in (select id from demo_old_item);`,
    `delete from app.item where id in (select id from demo_old_item);`,
    `delete from ops.sync_run where error_detail = '${MARK}';`,
  ];
}

/** The inserts of core and app; ids come from the sequences, rows find them by natural keys. */
function inserts(shop: Shop): string[] {
  const { from, to } = shop;
  const costFrom = addDays(from, -30);
  const endOfDay = `${to}T23:00:00+03:00`;
  const demo = 'cross join demo_account a';
  const product = `${demo} join demo_product p on p.n = v.n`;
  return [
    `insert into core.account (marketplace, name, external_id) values ('ozon', 'Ozon (демо)', '${MARK}');`,
    `create temp table demo_account on commit drop as select x.id from core.account x where ${OWN_ACCOUNT};`,
    ...batched(
      shop.products.map((p) => [p.title, p.offerId]),
      (v) => `insert into app.item (name, sku_code) select v.name, v.sku from ${v} v(name, sku)`,
    ),
    ...batched(
      shop.products.map((p) => [p.offerId, p.unitCost]),
      (v) => `insert into app.item_cost (item_id, valid_from, unit_cost, note)
select i.id, '${costFrom}'::date, v.cost, 'демо-данные' from ${v} v(sku, cost) join app.item i on i.sku_code = v.sku`,
    ),
    ...batched(
      shop.products.map((p) => [p.n, p.externalId, p.offerId, p.title, p.category]),
      (v) => `insert into core.product (account_id, marketplace, external_id, offer_id, title, brand, category, item_id, raw_id)
select a.id, 'ozon', v.ext, v.offer, v.title, 'Демо-бренд', v.category, i.id, ${RAW_ID}
from ${v} v(n, ext, offer, title, category) join app.item i on i.sku_code = v.offer ${demo} order by v.n`,
    ),
    `create temp table demo_product on commit drop as
  select p.id, v.n from core.product p
  join demo_account a on a.id = p.account_id
  join (values ${shop.products.map((p) => `(${p.n},${lit(p.offerId)})`).join(',')}) v(n, offer) on v.offer = p.offer_id;`,
    // Orders of the end date later than the moment of the load have not happened yet.
    ...batched(
      shop.orders.map((o) => [o.key, o.product, o.at, o.scheme, o.warehouse, o.region, o.quantity, o.priceSeller, o.priceBuyer, o.status]),
      (v) => `insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, scheme, warehouse, region,
  quantity, price_seller, price_buyer, status, raw_id)
select a.id, 'ozon', v.key, p.id, v.at::timestamptz, v.scheme, v.warehouse, v.region, v.quantity, v.seller, v.buyer, v.status, ${RAW_ID}
from ${v} v(key, n, at, scheme, warehouse, region, quantity, seller, buyer, status) ${product}
where v.at::timestamptz <= now()`,
    ),
    ...batched(
      shop.sales.map((s) => [s.key, s.type, s.product, s.orderKey, s.day, s.quantity, s.amount]),
      (v) => `insert into core.sale_event (account_id, marketplace, event_key, event_type, product_id, order_key, event_at,
  quantity, amount_buyer, raw_id)
select a.id, 'ozon', v.key, v.type, p.id, v.order_key, (v.day::date)::timestamp at time zone 'Europe/Moscow', v.quantity, v.amount, ${RAW_ID}
from ${v} v(key, type, n, order_key, day, quantity, amount) ${product}`,
    ),
    ...batched(
      shop.finance.map((f) => [f.key, f.day, f.category, f.sourceType, f.product, f.orderKey, f.quantity, f.amount]),
      (v) => `insert into core.finance_line (account_id, marketplace, line_key, operation_date, category, source_type, product_id,
  order_key, quantity, amount, raw_id)
select a.id, 'ozon', v.key, v.day::date, v.category, v.source_type, p.id, v.order_key, v.quantity::integer, v.amount, ${RAW_ID}
from ${v} v(key, day, category, source_type, n, order_key, quantity, amount) ${demo}
left join demo_product p on p.n = v.n::integer`,
    ),
    ...batched(
      shop.financeDays.map((d) => [d]),
      (v) => `insert into core.finance_day (account_id, day, loaded_at)
select a.id, v.day::date, '${LOADED_AT}'::timestamptz from ${v} v(day) ${demo}`,
    ),
    ...batched(
      shop.campaigns.map((c) => [c.id, c.name, c.type, c.status, c.paymentModel]),
      (v) => `insert into core.ad_campaign (account_id, marketplace, campaign_id, name, type, status, payment_model, created_at, raw_id)
select a.id, 'ozon', v.id, v.name, v.type, v.status, v.model, '${from}T09:00:00+03:00'::timestamptz, ${RAW_ID}
from ${v} v(id, name, type, status, model) ${demo}`,
    ),
    ...batched(
      shop.adStats.map((s) => [s.campaign, s.day, s.product, s.views, s.clicks, s.orders, s.ordersAmount, s.spend]),
      (v) => `insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, conversion_type,
  views, clicks, orders, orders_amount, spend, raw_id)
select a.id, v.campaign, v.day::date, x.external_id, p.id, 'direct', v.views, v.clicks, v.orders, v.orders_amount, v.spend, ${RAW_ID}
from ${v} v(campaign, day, n, views, clicks, orders, orders_amount, spend) ${product}
join core.product x on x.id = p.id`,
    ),
    ...batched(
      shop.funnel.map((f) => [f.product, f.day, f.views, f.addToCart, f.orders, f.ordersAmount]),
      (v) => `insert into core.funnel_daily (account_id, product_id, stat_date, views, add_to_cart, orders, orders_amount, raw_id)
select a.id, p.id, v.day::date, v.views, v.cart, v.orders, v.amount, ${RAW_ID}
from ${v} v(n, day, views, cart, orders, amount) ${product}`,
    ),
    // The end date: only the orders that were loaded above.
    `update core.funnel_daily f set (orders, orders_amount) = (
  select coalesce(sum(o.quantity), 0), coalesce(sum(o.price_seller), 0) from core.order_line o
  where o.product_id = f.product_id and o.ordered_at >= '${to}T00:00:00+03:00'::timestamptz)
where f.stat_date = '${to}' and f.account_id in (select id from demo_account);`,
    ...batched(
      shop.stocks.map((s) => [s.product, s.warehouse, s.available, s.inWayFromClient, s.own]),
      (v) => `insert into core.stock_snapshot (account_id, product_id, warehouse, snapshot_date, snapshot_at, available,
  in_way_from_client, raw_id, seller_warehouse)
select a.id, p.id, v.warehouse, '${to}'::date, least(now() - interval '20 minutes', '${endOfDay}'::timestamptz), v.available, v.back, ${RAW_ID}, v.own
from ${v} v(n, warehouse, available, back, own) ${product}`,
    ),
    ...batched(
      shop.reviews.map((r) => [r.id, r.product, r.at, r.rating, r.text, r.answered]),
      (v) => `insert into core.review (account_id, review_id, product_id, created_at, rating, text, is_answered, raw_id)
select a.id, v.id, p.id, v.at::timestamptz, v.rating, v.text, v.answered, ${RAW_ID}
from ${v} v(id, n, at, rating, text, answered) ${product}`,
    ),
  ];
}

/**
 * A tidy history of the Ozon jobs, relative to the moment of the load: a day of hourly runs and
 * a week of nightly ones. «Данные обновлены» is fresh for three hours after a load.
 */
function syncRuns(): string {
  // [source, job, seconds after the start of the entry, seconds it took, rows]
  const hourly = [
    ['ozon', 'ozon.postings_fbo', 0, 19, 62], ['ozon', 'ozon.postings_fbs', 21, 8, 14], ['ozon', 'ozon.stocks', 31, 4, 128],
    ['ozon', 'ozon.stocks_fbs', 36, 2, 10],
    ['ozon_perf', 'ozon_perf.ads', 39, 44, 96], ['mart', 'mart.recompute', 85, 3, 124],
  ] as const;
  const nightly = [
    ['ozon', 'ozon.products', 0, 12, 40], ['ozon', 'ozon.postings_fbo', 14, 71, 1480], ['ozon', 'ozon.analytics', 88, 24, 320],
    ['ozon', 'ozon.finance', 115, 96, 3900], ['ozon', 'ozon.prices', 213, 5, 40], ['ozon', 'ozon.returns', 220, 9, 31],
    ['ozon', 'ozon.reviews', 231, 7, 24], ['ozon_perf', 'ozon_perf.ads', 240, 130, 1300], ['mart', 'mart.recompute', 375, 11, 1500],
  ] as const;
  const values = (list: typeof hourly | typeof nightly): string =>
    list.map(([s, j, after, took, rows]) => `(${lit(s)},${lit(j)},${after},${took},${rows})`).join(',');
  const insert = (mode: 'hourly' | 'nightly', list: typeof hourly | typeof nightly, runs: number, first: string, step: string): string =>
    `insert into ops.sync_run (source, job, mode, started_at, finished_at, status, rows_raw, rows_upserted, error_detail)
select v.source, v.job, '${mode}', s.at + make_interval(secs => v.after), s.at + make_interval(secs => v.after + v.took), 'ok',
       1, v.rows, '${MARK}'
from (select ${first} - k * ${step} as at from generate_series(0, ${runs - 1}) k) s
cross join (values ${values(list)}) v(source, job, after, took, rows)
order by 4;`;
  return [
    // Minute 5 of an hour, at least a few minutes ago.
    insert('hourly', hourly, 24, `date_trunc('hour', now() - interval '8 minutes') + interval '5 minutes'`, `interval '1 hour'`),
    // 03:30 Moscow, at least half an hour ago.
    insert(
      'nightly', nightly, 7,
      `((((now() at time zone 'Europe/Moscow') - interval '4 hours')::date + time '03:30') at time zone 'Europe/Moscow')`,
      `interval '1 day'`,
    ),
  ].join('\n');
}

function script(title: string, body: readonly string[]): string {
  return [
    `-- ${title}`,
    '-- Pipe into psql as the superuser of the database; one transaction (docs/demo-data.md).',
    '\\set ON_ERROR_STOP on',
    "set client_encoding = 'UTF8';",
    'begin;',
    LOCK,
    ...body,
    'commit;',
    '',
  ].join('\n');
}

/** SQL that fills an empty database with the demo shop, or replaces its earlier demo data. */
export async function demoSeedSql(opts: { end: string; seed: number }): Promise<string> {
  const { from, to } = demoWindow(opts.end);
  return script(`Demo data of an invented Ozon shop: ${from}..${to}, end ${to}, seed ${opts.seed}.`, [
    guard(),
    ...(await removal()),
    ...inserts(buildShop(opts.end, opts.seed)),
    ...(await martStatements(`'${from}'`, `'${to}'`)),
    syncRuns(),
  ]);
}

/** SQL that removes the demo data and nothing else. */
export async function demoRemoveSql(): Promise<string> {
  return script('Removes the demo data of scripts/demo-seed.ts and nothing else.', await removal());
}
