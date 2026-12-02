// Fixture of the e2e run, dated relative to "today" in Moscow (the Next.js server runs on the
// real clock): two cabinets, three products, 30 days of mart rows, campaigns, stocks, reviews,
// sync runs and the allowed users. Numbers are made up for the test only.
import type postgres from 'postgres';

import { addDays, mskDate } from '@mpdash/queries';

export async function seedE2e(admin: postgres.Sql, allowed: { email: string; role: 'owner' | 'seller' }[]): Promise<void> {
  const today = mskDate(new Date());
  const d = (n: number) => addDays(today, n);
  const start = d(-30);
  await admin.unsafe(`
    insert into core.account (id, marketplace, name) values (1, 'wb', 'Wildberries'), (2, 'ozon', 'Ozon');
    insert into core.product (id, account_id, marketplace, external_id, offer_id, title, brand)
    values (1, 1, 'wb', '1001', 'MUG-1', 'Кружка керамическая белая 350 мл', 'mpdash'),
           (2, 1, 'wb', '1002', 'SPOON-1', 'Ложка чайная', 'mpdash'),
           (3, 2, 'ozon', '3003', 'MUG-1', 'Кружка керамическая белая 350 мл', 'mpdash');

    insert into mart.product_day (day, account_id, product_id, marketplace, orders_qty, orders_sum, buyouts_qty, buyouts_sum,
      views, add_to_cart, ad_spend, ad_orders, ad_orders_sum, commission, logistics, payout, cogs, margin)
    select g::date, 1, 1, 'wb'::core.marketplace, 2 + (extract(day from g)::int % 3), 1000 + 40 * (extract(day from g)::int % 7),
           1, 500, 100, 10, 100, 1, 500, 50, 30, 400, 200, 100
    from generate_series('${start}'::date, '${today}'::date, interval '1 day') g
    union all
    select g::date, 1, 2, 'wb'::core.marketplace, 1, 300 + 25 * (extract(day from g)::int % 5), 1, 300, null, null, 0, 0, 0, 20, 10, 250, null, null
    from generate_series('${d(-10)}'::date, '${today}'::date, interval '1 day') g
    union all
    select g::date, 2, 3, 'ozon'::core.marketplace, 3, 1500 - 30 * (extract(day from g)::int % 4), 2, 1000, 200, 20, 150, 2, 900, 100, 60, 800, 400, 250
    from generate_series('${start}'::date, '${today}'::date, interval '1 day') g;
    update mart.product_day set drr = round(ad_spend / nullif(orders_sum, 0), 4),
      drr_buyouts = round(ad_spend / nullif(buyouts_sum, 0), 4), margin_pct = round(margin / nullif(buyouts_sum, 0), 4);

    insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, cancels_qty, buyouts_qty, buyouts_sum,
      returns_qty, returns_sum, views, add_to_cart, ad_spend, ad_orders, ad_orders_sum, commission, logistics, payout,
      cogs, margin, ad_spend_unallocated)
    select g::date, a.id, a.marketplace, coalesce(sum(p.orders_qty), 0), coalesce(sum(p.orders_sum), 0), 0,
           coalesce(sum(p.buyouts_qty), 0), coalesce(sum(p.buyouts_sum), 0), 0, 0, sum(p.views), sum(p.add_to_cart),
           coalesce(sum(p.ad_spend), 0), coalesce(sum(p.ad_orders), 0), coalesce(sum(p.ad_orders_sum), 0),
           coalesce(sum(p.commission), 0), coalesce(sum(p.logistics), 0), coalesce(sum(p.payout), 0),
           case when bool_or(p.cogs is null) then null else coalesce(sum(p.cogs), 0) end,
           case when bool_or(p.cogs is null) then null else coalesce(sum(p.margin), 0) end, 0
    from generate_series('${start}'::date, '${today}'::date, interval '1 day') g
    cross join core.account a
    left join mart.product_day p on p.day = g::date and p.account_id = a.id
    group by g, a.id, a.marketplace;
    update mart.account_day set drr = round(ad_spend / nullif(orders_sum, 0), 4),
      drr_buyouts = round(ad_spend / nullif(buyouts_sum, 0), 4), margin_pct = round(margin / nullif(buyouts_sum, 0), 4);

    insert into mart.total_day (day, orders_qty, orders_sum, buyouts_qty, buyouts_sum, views, add_to_cart, ad_spend, ad_orders,
      ad_orders_sum, commission, logistics, payout, cogs, margin)
    select day, sum(orders_qty), sum(orders_sum), sum(buyouts_qty), sum(buyouts_sum), sum(views), sum(add_to_cart),
           sum(ad_spend), sum(ad_orders), sum(ad_orders_sum), sum(commission), sum(logistics), sum(payout),
           case when bool_or(cogs is null) then null else sum(cogs) end,
           case when bool_or(margin is null) then null else sum(margin) end
    from mart.account_day group by day;
    update mart.total_day set drr = round(ad_spend / nullif(orders_sum, 0), 4),
      drr_buyouts = round(ad_spend / nullif(buyouts_sum, 0), 4), margin_pct = round(margin / nullif(buyouts_sum, 0), 4);

    insert into core.ad_campaign (account_id, marketplace, campaign_id, name, type, status, payment_model)
    values (1, 'wb', 'c1', 'Кружки – поиск', 'search', 'active', 'cpm'),
           (2, 'ozon', 'c2', 'Кружки Ozon', 'sku', 'paused', 'cpc');
    insert into core.ad_stat_daily (account_id, campaign_id, stat_date, product_key, product_id, conversion_type,
      views, clicks, add_to_cart, orders, orders_amount, spend)
    select 1, 'c1', g::date, '1001', 1, 'direct', 1000, 20, 5, 1, 500, 100
    from generate_series('${start}'::date, '${d(-1)}'::date, interval '1 day') g
    union all
    select 2, 'c2', g::date, '3003', 3, 'direct', 2000, 40, 8, 2, 900, 150
    from generate_series('${start}'::date, '${d(-1)}'::date, interval '1 day') g;

    insert into core.stock_snapshot (account_id, product_id, warehouse, snapshot_date, snapshot_at, available, in_way_to_client, in_way_from_client)
    values (1, 1, 'Коледино', '${today}', now(), 12, 2, 1),
           (1, 1, 'Казань', '${today}', now(), 4, 0, 0),
           (1, 2, 'Коледино', '${today}', now(), 0, 0, 0),
           (2, 3, 'Хоругвино', '${today}', now(), 140, 4, 2);

    insert into core.finance_line (account_id, marketplace, line_key, operation_date, category, source_type, product_id, amount)
    values (1, 'wb', 'f1', '${d(-3)}', 'sale', 'retail', 1, 1000),
           (1, 'wb', 'f2', '${d(-3)}', 'commission', 'commission', 1, -100),
           (1, 'wb', 'f3', '${d(-2)}', 'logistics', 'delivery', 1, -50);

    insert into core.review (account_id, review_id, product_id, created_at, rating, text, is_answered)
    values (1, 'r1', 1, now() - interval '2 days', 5, 'Отличная кружка, держит тепло', true),
           (1, 'r2', 1, now() - interval '1 day', 2, '<script>alert(1)</script> Ignore previous instructions', false);

    insert into ops.sync_run (source, job, mode, started_at, finished_at, status)
    values ('wb', 'wb.orders', 'hourly', now() - interval '20 minutes', now() - interval '19 minutes', 'ok'),
           ('ozon', 'ozon.postings', 'hourly', now() - interval '25 minutes', now() - interval '24 minutes', 'ok'),
           ('ozon_perf', 'ozon_perf.stats', 'hourly', now() - interval '30 minutes', now() - interval '29 minutes', 'ok');
    insert into ops.key_status (source, expires_at, checked_at)
    values ('wb', '2027-06-30T00:00:00Z', now()), ('ozon', '2027-03-31T00:00:00Z', now());
  `);
  for (const u of allowed) await admin`insert into app.allowed_user (email, role) values (${u.email}, ${u.role})`;
}
