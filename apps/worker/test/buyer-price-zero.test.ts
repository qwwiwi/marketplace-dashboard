// WB may answer finishedPrice 0 for a while. That is an
// unknown buyer price, never 0 ₽: stored as null, a known price is not replaced by it, and the
// mart counts the unit as unpriced, with no drr_buyouts.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { runJob } from '../src/runner.ts';
import { harness, resetDb, testDb, wbOnFixtures } from './helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

const STAT = 'statistics-api.wildberries.ru';

function row(srid: string, finishedPrice: number, lastChangeDate: string): Record<string, unknown> {
  return {
    date: '2026-11-25T10:00:00',
    lastChangeDate,
    nmId: 1001,
    supplierArticle: 'ART-1001',
    totalPrice: 1250,
    priceWithDisc: 1000,
    finishedPrice,
    forPay: 700,
    isCancel: false,
    srid,
  };
}

const sale = (saleID: string, price: number, changed: string): Record<string, unknown> => ({ ...row(saleID, price, changed), saleID });

describe('WB finishedPrice 0', () => {
  it('is stored as an unknown price, keeps a known one and leaves no drr_buyouts on the day', async () => {
    const wb = wbOnFixtures();
    let sales: Record<string, unknown>[] = [
      sale('S1', 800, '2026-11-25T12:00:00'),
      sale('S2', 0, '2026-11-25T12:00:00'),
      sale('R3', 0, '2026-11-25T12:00:00'),
    ];
    let orders = [row('o1', 0, '2026-11-25T12:00:00')];
    const after = (q: string | undefined, rows: Record<string, unknown>[]) => rows.filter((r) => String(r.lastChangeDate) > (q ?? ''));
    wb.on('GET', `${STAT}/api/v1/supplier/sales`, (c) => ({ json: after(c.query.dateFrom, sales) }));
    wb.on('GET', `${STAT}/api/v1/supplier/orders`, (c) => ({ json: after(c.query.dateFrom, orders) }));
    const h = await harness(db, wb);
    const win = { from: '2026-11-25', to: '2026-11-25' };
    const run = async (job: string): Promise<void> => {
      expect((await runJob(h.deps, job, 'manual', win)).status).toBe('ok');
    };
    const events = () => db.admin<{ event_key: string; amount_buyer: string | null }[]>`
      select event_key, amount_buyer from core.sale_event order by event_key`;
    const day = async () => {
      await run('mart.recompute');
      return db.admin<Record<string, string | number | null>[]>`
        select buyouts_qty, buyouts_sum, buyouts_unpriced_qty, returns_qty, returns_unpriced_qty, ad_spend, drr_buyouts, margin_pct
        from mart.total_day where day = '2026-11-25'`;
    };

    await run('wb.sales');
    await run('wb.orders');
    expect(await events()).toEqual([
      { event_key: 'R3', amount_buyer: null },
      { event_key: 'S1', amount_buyer: '800.00' },
      { event_key: 'S2', amount_buyer: null },
    ]);
    expect(await db.admin`select price_buyer from core.order_line`).toEqual([{ price_buyer: null }]);
    await db.admin`insert into core.ad_stat_daily (account_id, campaign_id, stat_date, spend) values (${h.deps.accountId}, 'c', '2026-11-25', 80)`;
    expect(await day()).toEqual([
      { buyouts_qty: 2, buyouts_sum: '800.00', buyouts_unpriced_qty: 1, returns_qty: 1, returns_unpriced_qty: 1, ad_spend: '80.00', drr_buyouts: null, margin_pct: null },
    ]);

    // The price arrives later: the units become priced and ДРР of buyouts appears.
    sales = [sale('S2', 800, '2026-11-25T13:00:00'), sale('R3', 300, '2026-11-25T13:00:00')];
    orders = [row('o1', 800, '2026-11-25T13:00:00')];
    await run('wb.sales');
    await run('wb.orders');
    expect(await day()).toEqual([
      expect.objectContaining({ buyouts_sum: '1600.00', buyouts_unpriced_qty: 0, returns_unpriced_qty: 0, drr_buyouts: '0.0500' }),
    ]);

    // A temporary 0 again: the known prices stay.
    sales = [sale('S2', 0, '2026-11-25T14:00:00'), sale('R3', 0, '2026-11-25T14:00:00')];
    orders = [row('o1', 0, '2026-11-25T14:00:00')];
    await run('wb.sales');
    await run('wb.orders');
    expect(await events()).toEqual([
      { event_key: 'R3', amount_buyer: '-300.00' },
      { event_key: 'S1', amount_buyer: '800.00' },
      { event_key: 'S2', amount_buyer: '800.00' },
    ]);
    expect(await db.admin`select price_buyer from core.order_line`).toEqual([{ price_buyer: '800.00' }]);

    // An order line stored with 0 before the fix is not a 0 RUB sum at the buyer price either.
    await db.admin`update core.order_line set price_buyer = 0`;
    await run('mart.recompute');
    expect(await db.admin`select orders_qty, orders_sum_buyer from mart.total_day where day = '2026-11-25'`).toEqual([
      { orders_qty: 1, orders_sum_buyer: null },
    ]);
  });
});
