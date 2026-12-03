// Finance coverage: a cabinet day counts as having its financial report only by core.finance_day – written once a whole report walk ended – never
// by a ledger line or a non-null mart value. Migration 0028 clears the ledger
// columns of the marts on the other days; it marks no day of the history as loaded.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { runJob } from '../src/runner.ts';
import { fixture, harness, resetDb, testDb, wbOnFixtures } from './helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});

beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

const DETAIL = 'finance-api.wildberries.ru/api/finance/v1/sales-reports/detailed';
const MIGRATION = join(import.meta.dirname, '..', '..', '..', 'db', 'migrations', '0028_finance_day_only.sql');

type Fin = { day: string; payout: string | null; commission: string | null; margin: string | null };

describe('a WB report walk that failed on a later page', () => {
  it('lines of its first page do not make the day loaded: the marts keep null', async () => {
    const wb = wbOnFixtures();
    // Page 1 (rrdId 0): the two lines of 16.11 (report 501); page 2 fails – no 204 is reached.
    wb.on('POST', DETAIL, (c) => {
      const b = c.body as { rrdId?: number; period?: string };
      if ((b.rrdId ?? 0) === 0) return { json: (fixture('finance-detailed-daily') as unknown[]).slice(0, 2) };
      return { status: 400, json: { title: 'Bad Request', detail: 'fake failure', origin: 'fake-wb' } };
    });
    const h = await harness(db, wb);
    for (const job of ['wb.cards', 'wb.orders', 'wb.sales']) await runJob(h.deps, job, 'nightly');
    expect((await runJob(h.deps, 'wb.finance', 'nightly', { days: 14, period: 'daily' })).status).not.toBe('ok');
    const lines = await db.admin<{ n: number }[]>`
      select count(*)::int as n from core.finance_line where operation_date = '2026-11-16' and report_id is not null`;
    expect(lines[0]?.n).toBeGreaterThan(0); // the first page is stored …
    expect(await db.admin`select 1 from core.finance_day`).toHaveLength(0);
    await runJob(h.deps, 'mart.recompute', 'manual', { from: '2026-11-14', to: '2026-11-27' });
    // … but its day stays unknown in every mart.
    const a = await db.admin<Fin[]>`
      select a.day::text, a.payout, a.commission, a.margin from mart.account_day a
      join core.account c on c.id = a.account_id where c.marketplace = 'wb' and a.day = '2026-11-16'`;
    expect(a).toEqual([{ day: '2026-11-16', payout: null, commission: null, margin: null }]);
    const p = await db.admin<{ n: number }[]>`
      select count(*)::int as n from mart.product_day where day = '2026-11-16' and (payout is not null or commission is not null)`;
    expect(p[0]?.n).toBe(0);
    const t = await db.admin<{ payout: string | null }[]>`select payout from mart.total_day where day = '2026-11-16'`;
    expect(t).toEqual([{ payout: null }]);
  });
});

describe('migration 0028 on a database whose marts were computed before 0026', () => {
  it('report lines make no day loaded; the ledger columns stay on the days of core.finance_day only', async () => {
    await db.admin`insert into core.account (id, marketplace, name) values (1, 'wb', 'WB'), (2, 'ozon', 'Ozon')`;
    await db.admin`
      insert into core.product (id, account_id, marketplace, external_id, title)
      values (1, 1, 'wb', '1001', 'Кружка'), (2, 2, 'ozon', '2002', 'Ложка')`;
    // Report lines on 20.11 and 21.11; only 20.11 is in core.finance_day.
    await db.admin`
      insert into core.finance_line (account_id, marketplace, line_key, operation_date, report_id, category, source_type, product_id, amount)
      values (1, 'wb', 'w1', '2025-11-20', 501, 'sale', 'retailAmount', 1, 700), (2, 'ozon', 'o1', '2025-11-20', null, 'sale', 'accrual', 2, 500),
             (1, 'wb', 'w2', '2025-11-21', 502, 'sale', 'retailAmount', 1, 100), (2, 'ozon', 'o2', '2025-11-21', null, 'sale', 'accrual', 2, 100)`;
    await db.admin`insert into core.finance_day (account_id, day) values (1, '2025-11-20'), (2, '2025-11-20')`;
    // Mart rows as the code before 0026 wrote them: a day without lines is 0, not null.
    await db.admin`
      insert into mart.product_day (day, account_id, product_id, marketplace, orders_qty, orders_sum, buyouts_qty, buyouts_sum,
        ad_spend, commission, logistics, storage, penalties, acquiring, other_fees, payout, cogs, margin, margin_pct)
      values ('2025-11-20', 1, 1, 'wb', 1, 900, 1, 700, 0, 0, 0, 0, 0, 0, 0, 700, 300, 400, 0.5714),
             ('2025-11-21', 1, 1, 'wb', 1, 900, 0, 0, 30, 0, 0, 0, 0, 0, 0, 0, 0, -30, null)`;
    await db.admin`
      insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, buyouts_qty, buyouts_sum, ad_spend,
        ad_spend_unallocated, commission, logistics, storage, penalties, acquiring, other_fees, payout, storage_unallocated, cogs, margin)
      values ('2025-11-20', 1, 'wb', 1, 900, 1, 700, 0, 0, 0, 0, 0, 0, 0, 0, 700, 0, 300, 400),
             ('2025-11-21', 1, 'wb', 1, 900, 0, 0, 30, 30, 0, 0, 0, 0, 0, 0, 0, 0, 0, -30),
             ('2025-11-20', 2, 'ozon', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 500, 0, 0, 500),
             ('2025-11-21', 2, 'ozon', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)`;
    await db.admin`
      insert into mart.total_day (day, orders_qty, orders_sum, buyouts_qty, buyouts_sum, ad_spend,
        commission, logistics, storage, penalties, acquiring, other_fees, payout, cogs, margin)
      values ('2025-11-20', 1, 900, 1, 700, 0, 0, 0, 0, 0, 0, 0, 1200, 300, 900),
             ('2025-11-21', 1, 900, 0, 0, 30, 0, 0, 0, 0, 0, 0, 0, 0, -30)`;
    // Before 0028 a summary of 20–21.11.2025 shows 700 ₽ for two days, one of which has no report.
    // The test cluster recorded 0028 at setup: the first application is simulated without its
    // ledger row, which is put back afterwards.
    const ledger = await db.admin<{ version: string; checksum: string }[]>`
      delete from ops.schema_migration where version = '0028_finance_day_only.sql' returning version, checksum`;
    expect(ledger).toHaveLength(1);
    try {
      await db.admin.begin(async (tx) => tx.unsafe(readFileSync(MIGRATION, 'utf8')));
    } finally {
      await db.admin`insert into ops.schema_migration (version, checksum) values (${ledger[0]?.version ?? ''}, ${ledger[0]?.checksum ?? ''})`;
    }
    const days = await db.admin<{ account_id: number; day: string }[]>`
      select account_id::int, day::text from core.finance_day order by 1, 2`;
    expect(days).toEqual([
      { account_id: 1, day: '2025-11-20' },
      { account_id: 2, day: '2025-11-20' },
    ]);
    const a = await db.admin<(Fin & { account_id: number; storage_unallocated: string | null })[]>`
      select account_id::int, day::text, payout, commission, margin, storage_unallocated from mart.account_day order by 1, 2`;
    expect(a).toEqual([
      { account_id: 1, day: '2025-11-20', payout: '700.00', commission: '0.00', margin: '400.00', storage_unallocated: '0.00' },
      { account_id: 1, day: '2025-11-21', payout: null, commission: null, margin: null, storage_unallocated: null },
      { account_id: 2, day: '2025-11-20', payout: '500.00', commission: '0.00', margin: '500.00', storage_unallocated: '0.00' },
      { account_id: 2, day: '2025-11-21', payout: null, commission: null, margin: null, storage_unallocated: null },
    ]);
    const p = await db.admin<(Fin & { margin_pct: string | null; cogs: string | null })[]>`
      select day::text, payout, commission, margin, margin_pct, cogs from mart.product_day order by day`;
    expect(p).toEqual([
      { day: '2025-11-20', payout: '700.00', commission: '0.00', margin: '400.00', margin_pct: '0.5714', cogs: '300.00' },
      { day: '2025-11-21', payout: null, commission: null, margin: null, margin_pct: null, cogs: '0.00' },
    ]);
    const t = await db.admin<{ day: string; payout: string | null; margin: string | null }[]>`
      select day::text, payout, margin from mart.total_day order by day`;
    expect(t).toEqual([
      { day: '2025-11-20', payout: '1200.00', margin: '900.00' },
      { day: '2025-11-21', payout: null, margin: null },
    ]);
    const pc = await db.admin<{ period: string; payout: string | null; margin: string | null }[]>`
      select period, payout, margin from mart.period_compare('2025-11-20', '2025-11-21', 'wb') where period = 'current'`;
    expect(pc).toEqual([{ period: 'current', payout: null, margin: null }]);
  });

  it('period_compare: a mart payout of a day without core.finance_day is not counted as reported', async () => {
    await db.admin`insert into core.account (id, marketplace, name) values (1, 'wb', 'WB')`;
    // Two days with a non-null payout each (an old row keeps its 0), one loaded report.
    await db.admin`
      insert into mart.account_day (day, account_id, marketplace, orders_qty, orders_sum, buyouts_qty, buyouts_sum, ad_spend,
        ad_spend_unallocated, commission, logistics, payout, cogs, margin)
      values ('2025-11-20', 1, 'wb', 0, 0, 0, 0, 0, 0, 0, 0, 700, 0, 700),
             ('2025-11-21', 1, 'wb', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)`;
    await db.admin`insert into core.finance_day (account_id, day) values (1, '2025-11-20')`;
    const pc = await db.admin<{ payout: string | null; margin: string | null }[]>`
      select payout, margin from mart.period_compare('2025-11-20', '2025-11-21', 'wb') where period = 'current'`;
    expect(pc).toEqual([{ payout: null, margin: null }]);
    await db.admin`insert into core.finance_day (account_id, day) values (1, '2025-11-21')`;
    const full = await db.admin<{ payout: string | null }[]>`
      select payout from mart.period_compare('2025-11-20', '2025-11-21', 'wb') where period = 'current'`;
    expect(full).toEqual([{ payout: '700.00' }]);
  });
});
