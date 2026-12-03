-- 0030: WB buyouts and returns stored before this release have no known buyer price. The old
-- worker wrote priceWithDisc – the seller price – as core.sale_event.amount_buyer, so a buyout
-- paid 760 by the buyer was shown as 1000 and ДРР от выкупов was too low. Nothing is recovered or
-- guessed: every such unit becomes unpriced until wb.sales is loaded again
-- (docs/deploy-shared.md, «После обновления через 0022»). WB gives about 89 days; older units
-- stay unpriced.
--   core.sale_event – amount_buyer of WB rows: null;
--   mart.product_day, mart.account_day – the WB rows: sums 0, the counters of 0024 = the
--     quantities of the same row, whatever core has by now, so a counter never exceeds them;
--   mart.total_day – those days: the sum of their cabinets' rows, which is what it always is.
-- Ozon rows do not change: they hold the sale amount of the accruals.
--
-- A file of its own, not a part of 0024: its ALTERs would keep readers out of the marts until this
-- is done. Here are row locks only – readers do not wait, writers do (up.sh stops them).
-- lock_timeout gives up after 5 s. Runs once: a reapply finds the file in ops.schema_migration and
-- changes no row – what the new worker writes is the buyer price.
set local role mpdash_owner;
set local lock_timeout = '5s';

do $$
begin
  if exists (select 1 from ops.schema_migration where version = '0030_wb_buyouts_unknown.sql') then
    return;
  end if;

  update core.sale_event set amount_buyer = null where marketplace = 'wb' and amount_buyer is not null;

  update mart.product_day
  set buyouts_sum = 0, buyouts_unpriced_qty = buyouts_qty, returns_sum = 0, returns_unpriced_qty = returns_qty,
      drr_buyouts = null, margin_pct = null
  where marketplace = 'wb' and (buyouts_qty <> 0 or returns_qty <> 0);

  update mart.account_day
  set buyouts_sum = 0, buyouts_unpriced_qty = buyouts_qty, returns_sum = 0, returns_unpriced_qty = returns_qty,
      drr_buyouts = null, margin_pct = null
  where marketplace = 'wb' and (buyouts_qty <> 0 or returns_qty <> 0);

  -- The ratios over buyouts stay on a day whose buyouts are all priced (only a return is not).
  update mart.total_day t
  set buyouts_qty = a.buyouts_qty, buyouts_sum = a.buyouts_sum, buyouts_unpriced_qty = a.buyouts_unpriced_qty,
      returns_qty = a.returns_qty, returns_sum = a.returns_sum, returns_unpriced_qty = a.returns_unpriced_qty,
      drr_buyouts = case when a.buyouts_unpriced_qty = 0 then t.drr_buyouts end,
      margin_pct = case when a.buyouts_unpriced_qty = 0 then t.margin_pct end
  from (
    select day, sum(buyouts_qty) as buyouts_qty, sum(buyouts_sum) as buyouts_sum,
           coalesce(sum(buyouts_unpriced_qty), 0) as buyouts_unpriced_qty,
           sum(returns_qty) as returns_qty, sum(returns_sum) as returns_sum,
           coalesce(sum(returns_unpriced_qty), 0) as returns_unpriced_qty
    from mart.account_day group by day
    having count(buyouts_unpriced_qty) > 0) a
  where t.day = a.day;
end
$$;
