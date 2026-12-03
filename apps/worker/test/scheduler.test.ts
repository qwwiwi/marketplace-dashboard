// Scheduler in Moscow time from config/schedule.json, cron subset, backfill windows.
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { backfillWindows } from '../src/backfill.ts';
import { parseCron } from '../src/cron.ts';
import type { WorkerDeps } from '../src/runner.ts';
import { Scheduler, loadSchedule, loadScheduleFile } from '../src/scheduler.ts';

const schedule = loadScheduleFile(join(import.meta.dirname, '..', 'config', 'schedule.json'));
const jobsAt = (iso: string): string[] => schedule.due(new Date(iso)).map((r) => `${r.job}:${r.mode}`);

describe('schedule (Moscow time)', () => {
  it('hourly at :05 MSK', () => {
    expect(jobsAt('2026-11-27T09:05:00Z')).toEqual([
      'wb.orders:hourly', 'wb.sales:hourly', 'wb.order_feed:hourly', 'wb.stocks:hourly', 'wb.ads:hourly',
      'ozon.postings_fbo:hourly', 'ozon.postings_fbs:hourly', 'ozon.stocks:hourly', 'ozon.stocks_fbs:hourly', 'ozon_perf.ads:hourly', 'mart.recompute:hourly',
    ]);
    expect(jobsAt('2026-11-27T09:06:00Z')).toEqual([]);
  });

  it('funnel every 2 hours (even Moscow hours)', () => {
    expect(jobsAt('2026-11-27T09:35:00Z')).toEqual(['wb.funnel:hourly']); // 12:35 MSK
    expect(jobsAt('2026-11-27T10:35:00Z')).toEqual([]); // 13:35 MSK
  });

  it('nightly at 03:30 MSK = 00:30 UTC, not at 03:30 UTC', () => {
    const n = jobsAt('2026-11-27T00:30:00Z');
    expect(n).toHaveLength(28);
    expect(n).toContain('ops.journal_cleanup:nightly');
    expect(n).toContain('wb.finance:nightly');
    // Ozon: products first (other jobs find products by sku), all data before the marts.
    expect(n.indexOf('ozon.products:nightly')).toBeLessThan(n.indexOf('ozon.postings_fbo:nightly'));
    for (const j of ['ozon.finance', 'ozon.analytics', 'ozon.returns', 'ozon.reviews', 'ozon_perf.ads', 'ozon.prices', 'ozon.postings_fbs']) {
      expect(n.indexOf(`${j}:nightly`)).toBeGreaterThan(-1);
      expect(n.indexOf(`${j}:nightly`)).toBeLessThan(n.indexOf('mart.recompute:nightly'));
    }
    expect(n).toContain('ozon.key_expiry:nightly');
    expect(n.at(-1)).toBe('qa.key_expiry:nightly');
    expect(jobsAt('2026-11-27T03:30:00Z')).toEqual([]);
  });

  it('weekly finance on Monday 05:00 MSK', () => {
    const runs = schedule.due(new Date('2026-11-30T02:00:00Z'));
    expect(runs.map((r) => [r.job, r.params])).toEqual([
      ['wb.finance', { days: 35, period: 'weekly' }],
      ['qa.wb_finance_week', {}],
    ]);
    expect(schedule.due(new Date('2026-12-01T02:00:00Z'))).toEqual([]); // Tuesday
  });

  it('Ozon realization report of the previous month on the 5th at 06:00 MSK', () => {
    const runs = schedule.due(new Date('2026-12-05T03:00:00Z'));
    expect(runs.map((r) => [r.job, r.params])).toEqual([['ozon.realization', {}]]);
    expect(schedule.due(new Date('2026-12-06T03:00:00Z'))).toEqual([]);
  });

  it('a schedule with an unknown job is rejected', () => {
    expect(() => loadSchedule({ entries: [{ cron: '* * * * *', mode: 'hourly', jobs: [{ job: 'wb.prices_update' }] }] })).toThrow();
  });

  it('minutes passed while a long job was running are caught up once', () => {
    const s = new Scheduler({} as WorkerDeps, schedule);
    s.tick(new Date('2026-11-27T09:00:00Z'));
    expect(s.pending()).toBe(0);
    s.tick(new Date('2026-11-27T09:07:00Z')); // :05 was missed
    expect(s.pending()).toBe(11);
    s.tick(new Date('2026-11-27T09:08:00Z'));
    expect(s.pending()).toBe(11);
  });
});

describe('cron', () => {
  it('lists, ranges, steps; bad fields rejected', () => {
    const c = parseCron('*/15 9-10 * * 1-5');
    expect(c.matches(new Date('2026-11-27T06:30:00Z'))).toBe(true); // Fri 09:30 MSK
    expect(c.matches(new Date('2026-11-28T06:30:00Z'))).toBe(false); // Saturday
    expect(c.matches(new Date('2026-11-27T06:31:00Z'))).toBe(false);
    expect(() => parseCron('61 * * * *')).toThrow();
    expect(() => parseCron('* * *')).toThrow();
  });
});

describe('backfill windows', () => {
  const today = '2026-11-27';
  it('feedbacks by month, storage by 8 days (paid_storage max), funnel only 7 days back', () => {
    expect(backfillWindows('wb.feedbacks', '2026-10-15', '2026-11-27', today)).toEqual([
      { from: '2026-10-15', to: '2026-10-31' },
      { from: '2026-11-01', to: '2026-11-27' },
    ]);
    expect(backfillWindows('wb.storage', '2026-11-01', '2026-11-20', today)).toEqual([
      { from: '2026-11-01', to: '2026-11-08' },
      { from: '2026-11-09', to: '2026-11-16' },
      { from: '2026-11-17', to: '2026-11-20' },
    ]);
    expect(backfillWindows('wb.funnel', '2026-01-01', today, today)).toEqual([{ from: '2026-11-21', to: today }]);
    expect(backfillWindows('wb.ads', '2026-10-01', '2026-11-27', today)).toEqual([
      { from: '2026-10-01', to: '2026-10-31' },
      { from: '2026-11-01', to: '2026-11-27' },
    ]);
  });
});
