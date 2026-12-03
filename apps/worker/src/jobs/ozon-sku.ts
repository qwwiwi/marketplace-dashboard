// Whose sku it is. Ozon gives a product a new sku when its card is made again or its scheme changes:
// the sales before it stay under the old one, which no card names any more. A posting names the
// article (offer_id) beside the sku, and the product of that article is the product of the sale.
// What is remembered here (core.product_ref) serves everything that names only the sku.
import type { Db } from '../db/index.ts';
import { log } from '../log.ts';
import { queueMarts } from './common.ts';
import type { JobContext } from './types.ts';

/** What Ozon writes where there is no sku (a card without one): goods of any product. */
const NO_SKU = '0';

/**
 * Every known sku of the cabinet, one product each: the one whose card names it ('ozon_sku'), else
 * the remembered one ('ozon_sku_old').
 */
const skuOwners = (db: Db, accountId: number) => db`
  select distinct on (ref_value) ref_value as sku, product_id
  from core.product_ref
  where account_id = ${accountId} and ref_type in ('ozon_sku', 'ozon_sku_old') and ref_value <> ${NO_SKU}
  order by ref_value, (ref_type = 'ozon_sku') desc`;

/** Product ids by Ozon sku, the old ones included. */
export async function productsBySku(db: Db, accountId: number, skus: readonly (string | null | undefined)[]): Promise<Map<string, number>> {
  const ids = [...new Set(skus.filter((s): s is string => typeof s === 'string' && s !== ''))];
  if (ids.length === 0) return new Map();
  const got = await db<{ sku: string; product_id: string }[]>`
    select k.sku, k.product_id from (${skuOwners(db, accountId)}) k where k.sku = any(${ids}::text[])`;
  return new Map(got.map((r) => [r.sku, Number(r.product_id)]));
}

/** A sku that goes from one product to another is never silent: its stored sales go with it. */
function logMoved(ctx: JobContext, job: string, rows: number): void {
  if (rows > 0) log('ozon.sku.moved', { job, run_id: ctx.runId, rows });
}

/** The skus the cards name now: a sku that another product had before is taken over. */
export async function setCardSkus(ctx: JobContext, tx: Db, refs: readonly { sku: string; productId: number }[]): Promise<void> {
  const now = new Map(refs.filter((r) => r.sku !== NO_SKU).map((r) => [r.sku, r.productId]));
  if (now.size === 0) return;
  const was = await productsBySku(tx, ctx.accountId, [...now.keys()]);
  logMoved(ctx, 'ozon.products', [...was].filter(([sku, id]) => now.get(sku) !== id).length);
  await tx`
    insert into core.product_ref (account_id, ref_type, ref_value, product_id)
    select ${ctx.accountId}, 'ozon_sku', v, p from unnest(${[...now.keys()]}::text[], ${[...now.values()]}::bigint[]) as x(v, p)
    on conflict (account_id, ref_type, ref_value) do update set product_id = excluded.product_id
    where product_ref.product_id <> excluded.product_id`;
}

/** Which products the complete product list had. */
export async function setListed(ctx: JobContext, tx: Db, externalIds: readonly string[]): Promise<void> {
  const res = await tx`
    update core.product set listed = not listed
    where account_id = ${ctx.accountId} and marketplace = 'ozon' and listed <> (external_id = any(${[...externalIds]}::text[]))`;
  ctx.counters.rowsUpserted += res.count;
}

/**
 * Remembers the skus no card names by the article of their last posting, when exactly one product of
 * the cabinet has it: of the products in the present list, else of those that left it. Two products
 * of one article: no guess. Returns the skus that are new or went to another product.
 */
async function rememberOldSkus(ctx: JobContext, tx: Db, job: string): Promise<string[]> {
  const rows = await tx<{ sku: string; moved: boolean }[]>`
    with sold as (
      select distinct on (sku) sku, offer_id
      from (select split_part(order_key, ':', 2) as sku, offer_id, ordered_at, order_key from core.order_line
            where account_id = ${ctx.accountId} and marketplace = 'ozon' and offer_id is not null) l
      where sku not in ('', ${NO_SKU})
      order by sku, ordered_at desc, order_key desc),
    owner as (
      select offer_id, min(id) as product_id
      from (select id, offer_id, listed, bool_or(listed) over (partition by offer_id) as any_listed from core.product
            where account_id = ${ctx.accountId} and marketplace = 'ozon' and offer_id is not null) p
      where listed or not any_listed
      group by offer_id having count(*) = 1),
    old as (
      select s.sku, o.product_id, r.product_id as was
      from sold s
      join owner o on o.offer_id = s.offer_id
      left join core.product_ref r on r.account_id = ${ctx.accountId} and r.ref_type = 'ozon_sku_old' and r.ref_value = s.sku
      where r.product_id is distinct from o.product_id
        and not exists (select 1 from core.product_ref c where c.account_id = ${ctx.accountId} and c.ref_type = 'ozon_sku' and c.ref_value = s.sku)),
    written as (
      insert into core.product_ref (account_id, ref_type, ref_value, product_id)
      select ${ctx.accountId}, 'ozon_sku_old', sku, product_id from old
      on conflict (account_id, ref_type, ref_value) do update set product_id = excluded.product_id)
    select sku, was is not null as moved from old`;
  logMoved(ctx, job, rows.filter((r) => r.moved).length);
  return rows.map((r) => r.sku);
}

/**
 * Stored rows that name one of the skus (null: any known one) get the product it belongs to now. The
 * marts of the days they are on are queued with them: a worker that dies here leaves both or none.
 */
async function linkRows(ctx: JobContext, tx: Db, skus: readonly string[] | null): Promise<void> {
  const only = skus === null ? tx`true` : tx`k.sku = any(${[...skus]}::text[])`;
  const owners = tx`(select k.sku, k.product_id from (${skuOwners(tx, ctx.accountId)}) k where ${only}) o`;
  const stale = tx`t.account_id = ${ctx.accountId} and t.product_id is distinct from o.product_id`;
  // The sku is the last part of every key (ozon.ts): 'posting:sku', 'oza:day:accrual:kind:type:sku'.
  // The day of a row is the one the marts count it on (mart.ts).
  const updates = [
    tx`update core.order_line t set product_id = o.product_id from ${owners} where ${stale} and split_part(t.order_key, ':', 2) = o.sku
       returning (t.ordered_at at time zone 'Europe/Moscow')::date as day`,
    tx`update core.sale_event t set product_id = o.product_id from ${owners} where ${stale} and split_part(t.order_key, ':', 2) = o.sku
       returning (t.event_at at time zone 'Europe/Moscow')::date as day`,
    tx`update core.finance_line t set product_id = o.product_id from ${owners}
       where ${stale} and t.line_key like 'oza:%' and split_part(t.line_key, ':', 6) = o.sku
       returning t.operation_date as day`,
    tx`update core.ad_stat_daily t set product_id = o.product_id from ${owners} where ${stale} and t.product_key = o.sku
       returning t.stat_date as day`,
  ];
  const days = new Set<string>();
  for (const update of updates) {
    const rows = await tx<{ day: string; n: number }[]>`with u as (${update}) select day::text, count(*)::int as n from u group by 1`;
    for (const r of rows) {
      days.add(r.day);
      ctx.counters.rowsUpserted += r.n;
    }
  }
  await queueMarts(tx, 'ozon', [...days]);
}

/**
 * The one place that links stored rows, so the order of loading does not matter. After the postings:
 * the rows of the skus learned from them. After the product list: every row of the cabinet, whatever
 * was loaded before its product.
 */
export async function linkSkus(ctx: JobContext, tx: Db, after: 'ozon.products' | 'ozon.postings'): Promise<void> {
  const changed = await rememberOldSkus(ctx, tx, after);
  if (after === 'ozon.products') await linkRows(ctx, tx, null);
  else if (changed.length > 0) await linkRows(ctx, tx, changed);
}
