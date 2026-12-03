// What the migrations 0022-0030 do with the rows of the release before them. Its worker may have
// stored WB buyouts and financial reports wrongly, so both are unknown until they are loaded
// again – and `migrate --reapply` changes nothing once the new worker has written data.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { recomputeMarts } from '../src/jobs/mart.ts';
import { migrate } from '../src/migrate.ts';
import { fakeWbKey, testDb } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const MIGRATIONS = join(ROOT, 'db', 'migrations');
const NAME = 'upgrade_data';
const db = testDb();
const pg = inject('pg');

let sql: postgres.Sql;
let dir = '';

beforeEach((t) => {
  if (db.skip) t.skip();
});

afterAll(async () => {
  if (!db.skip) {
    await sql.end();
    rmSync(dir, { recursive: true, force: true });
    await db.admin.unsafe(`drop database if exists ${NAME} with (force)`);
  }
  await db.sql.end();
  await db.admin.end();
});

/** A finance run that ended ok over [from, to] (Moscow days) and the report lines it stored. */
async function financeRun(o: { mp: 'wb' | 'ozon'; from: string; to: string; at: string; lines: { day: string; amount: number }[] }): Promise<void> {
  const account = o.mp === 'wb' ? 1 : 2;
  const [run] = await sql<{ id: string }[]>`
    insert into ops.sync_run (source, job, mode, status, started_at, finished_at, window_from, window_to, rows_upserted)
    values (${o.mp}, ${`${o.mp}.finance`}, 'nightly', 'ok', ${o.at}, ${o.at}::timestamptz + interval '10 minutes',
            (${o.from}::date)::timestamp at time zone 'Europe/Moscow', (${o.to}::date + 1)::timestamp at time zone 'Europe/Moscow', ${o.lines.length})
    returning id`;
  const [raw] = await sql<{ id: string }[]>`
    insert into raw.api_response (source, account_id, endpoint, request, http_status, fetched_at, sync_run_id, payload, payload_sha)
    values (${o.mp}, ${account}, 'finance', '{}', 200, ${o.at}::timestamptz + interval '1 minute', ${run?.id ?? 0}, '[]',
            sha256(convert_to(${JSON.stringify(o)}, 'UTF8')))
    returning id`;
  for (const l of o.lines) {
    await sql`
      insert into core.finance_line (account_id, marketplace, line_key, report_id, operation_date, category, source_type, amount, raw_id)
      values (${account}, ${o.mp}, ${`${o.at}:${l.day}`}, ${o.mp === 'wb' ? '77' : null}, ${l.day}, 'sale', 'retailAmount', ${l.amount}, ${raw?.id ?? 0})`;
  }
}

const financeDays = async (): Promise<string[]> =>
  (await sql<{ d: string }[]>`select account_id || ' ' || day as d from core.finance_day order by account_id, day`).map((r) => r.d);

beforeAll(async () => {
  if (db.skip) return;
  await db.admin.unsafe(`drop database if exists ${NAME} with (force)`);
  await db.admin.unsafe(`create database ${NAME}`);
  sql = postgres({ host: pg.host, port: pg.port, database: NAME, username: 'supabase_admin', max: 1, onnotice: () => {} });
  dir = mkdtempSync(join(tmpdir(), 'mig'));
  const files = readdirSync(MIGRATIONS).sort();
  for (const f of files.filter((x) => x < '0022')) copyFileSync(join(MIGRATIONS, f), join(dir, f));
  await migrate(sql, dir);

  await sql`insert into core.account (id, marketplace, name, external_id) overriding system value values (1, 'wb', 'Wildberries', null), (2, 'ozon', 'Ozon', '1')`;
  await sql`select setval(pg_get_serial_sequence('core.account', 'id'), 2)`;
  await sql`insert into core.product (id, account_id, marketplace, external_id) overriding system value values (1, 1, 'wb', '1001'), (2, 2, 'ozon', '9001')`;
  await sql`
    insert into core.order_line (account_id, marketplace, order_key, product_id, ordered_at, quantity, price_buyer, status)
    values (2, 'ozon', 'p1:9001', 2, '2025-08-30T07:00:00Z', 1, 900, 'ordered')`;

  // Buyouts: the old worker stored priceWithDisc (1000) as the buyer price of every WB row.
  //   01.09  S1 and the return R1 (WB), an Ozon buyout for 900
  //   02.09  S2-S4 in core; the marts were computed after S2 only
  //   03.09  the return R2 (WB), an Ozon buyout for 500
  const answer = JSON.stringify([{ saleID: 'S1', finishedPrice: 760, priceWithDisc: 1000, forPay: 700, nmId: 1001, lastChangeDate: '2025-09-01T12:00:00' }]);
  await sql`
    insert into raw.api_response (source, account_id, endpoint, request, http_status, fetched_at, payload, payload_sha)
    values ('wb', 1, 'statistics-api:/api/v1/supplier/sales', '{}', 200, '2025-09-03T00:00:00Z', (${answer}::text)::jsonb, sha256('s'))`;
  await sql`
    insert into core.sale_event (account_id, marketplace, event_key, event_type, product_id, event_at, quantity, amount_buyer, amount_payout) values
      (1, 'wb', 'S1', 'sale', 1, '2025-09-01T07:00:00Z', 1, 1000, 700), (1, 'wb', 'R1', 'return', 1, '2025-09-01T07:00:00Z', 1, -1000, -700),
      (2, 'ozon', 'acc:1', 'sale', 2, '2025-09-01T07:00:00Z', 1, 900, null),
      (1, 'wb', 'S2', 'sale', 1, '2025-09-02T07:00:00Z', 1, 1000, 700), (1, 'wb', 'S3', 'sale', 1, '2025-09-02T08:00:00Z', 1, 1000, 700),
      (1, 'wb', 'S4', 'sale', 1, '2025-09-02T09:00:00Z', 1, 1000, 700),
      (1, 'wb', 'R2', 'return', 1, '2025-09-03T07:00:00Z', 1, -1000, -700), (2, 'ozon', 'acc:2', 'sale', 2, '2025-09-03T07:00:00Z', 1, 500, null)`;
  await sql`
    insert into mart.product_day (day, account_id, product_id, marketplace, buyouts_qty, buyouts_sum, returns_qty, returns_sum, ad_spend, drr_buyouts) values
      ('2025-09-01', 1, 1, 'wb', 1, 1000, 1, 1000, 76, 0.076), ('2025-09-01', 2, 2, 'ozon', 1, 900, 0, 0, 9, 0.01),
      ('2025-09-02', 1, 1, 'wb', 1, 1000, 0, 0, 30, 0.03),
      ('2025-09-03', 1, 1, 'wb', 0, 0, 1, 1000, 0, null), ('2025-09-03', 2, 2, 'ozon', 1, 500, 0, 0, 5, 0.01)`;
  await sql`
    insert into mart.account_day (day, account_id, marketplace, buyouts_qty, buyouts_sum, returns_qty, returns_sum, ad_spend, drr_buyouts) values
      ('2025-09-01', 1, 'wb', 1, 1000, 1, 1000, 76, 0.076), ('2025-09-01', 2, 'ozon', 1, 900, 0, 0, 9, 0.01),
      ('2025-09-02', 1, 'wb', 1, 1000, 0, 0, 30, 0.03), ('2025-09-02', 2, 'ozon', 0, 0, 0, 0, 0, null),
      ('2025-09-03', 1, 'wb', 0, 0, 1, 1000, 0, null), ('2025-09-03', 2, 'ozon', 1, 500, 0, 0, 5, 0.01)`;
  await sql`
    insert into mart.total_day (day, buyouts_qty, buyouts_sum, returns_qty, returns_sum, ad_spend, drr_buyouts) values
      ('2025-09-01', 2, 1900, 1, 1000, 85, 0.0447), ('2025-09-02', 1, 1000, 0, 0, 30, 0.03), ('2025-09-03', 1, 500, 1, 1000, 5, 0.01)`;

  // Financial reports. 01.10: a walk that saved its first page (100 of 1000), got the same cursor
  // again and ended ok. 04.10: an ordinary nightly walk. Nothing stored tells them apart.
  await financeRun({ mp: 'wb', from: '2025-10-01', to: '2025-10-01', at: '2025-12-01T10:00:00Z', lines: [{ day: '2025-10-01', amount: 100 }] });
  await financeRun({ mp: 'wb', from: '2025-09-26', to: '2025-10-09', at: '2025-10-09T01:00:00Z', lines: [{ day: '2025-10-04', amount: 40 }] });
  await financeRun({ mp: 'ozon', from: '2025-09-26', to: '2025-10-09', at: '2025-10-09T01:00:00Z', lines: [{ day: '2025-10-01', amount: 10 }, { day: '2025-10-04', amount: 10 }] });
  await sql`
    insert into mart.product_day (day, account_id, product_id, marketplace, payout, margin, margin_pct) values
      ('2025-10-01', 1, 1, 'wb', 100, 100, 0.1), ('2025-10-04', 1, 1, 'wb', 40, 40, 0.1), ('2025-10-04', 2, 2, 'ozon', 10, 10, 0.1)`;
  await sql`
    insert into mart.account_day (day, account_id, marketplace, payout, margin) values
      ('2025-10-01', 1, 'wb', 100, 100), ('2025-10-01', 2, 'ozon', 10, 10), ('2025-10-04', 1, 'wb', 40, 40), ('2025-10-04', 2, 'ozon', 10, 10)`;
  await sql`insert into mart.total_day (day, payout, margin) values ('2025-10-01', 110, 110), ('2025-10-04', 50, 50)`;
  await sql`insert into ops.sync_cursor (source, job, account_id, cursor) values ('wb', 'wb.cards', 1, '{"nmID": 1}')`;

  for (const f of files) copyFileSync(join(MIGRATIONS, f), join(dir, f));
  await migrate(sql, dir);
}, 60_000);

describe('WB buyouts stored before the upgrade', () => {
  it('have no buyer price in core, whatever the stored answers say; Ozon stays', async () => {
    expect(await sql`select event_key, amount_buyer, amount_payout from core.sale_event order by event_key`).toEqual([
      { event_key: 'R1', amount_buyer: null, amount_payout: '-700.00' },
      { event_key: 'R2', amount_buyer: null, amount_payout: '-700.00' },
      { event_key: 'S1', amount_buyer: null, amount_payout: '700.00' },
      { event_key: 'S2', amount_buyer: null, amount_payout: '700.00' },
      { event_key: 'S3', amount_buyer: null, amount_payout: '700.00' },
      { event_key: 'S4', amount_buyer: null, amount_payout: '700.00' },
      { event_key: 'acc:1', amount_buyer: '900.00', amount_payout: null },
      { event_key: 'acc:2', amount_buyer: '500.00', amount_payout: null },
    ]);
  });

  it('are unpriced in every mart level, as many units as the row shows – also where the mart lags behind core', async () => {
    const rows = async (from: string, where: string): Promise<unknown[]> => [
      ...(await sql.unsafe(`
        select day::text, buyouts_qty, buyouts_sum, buyouts_unpriced_qty, returns_qty, returns_sum, returns_unpriced_qty, drr_buyouts
        from ${from} where day < '2025-10-01' and ${where} order by day`)),
    ];
    const none = { returns_sum: '0.00', drr_buyouts: null };
    const wb = [
      { ...none, day: '2025-09-01', buyouts_qty: 1, buyouts_sum: '0.00', buyouts_unpriced_qty: 1, returns_qty: 1, returns_unpriced_qty: 1 },
      { ...none, day: '2025-09-02', buyouts_qty: 1, buyouts_sum: '0.00', buyouts_unpriced_qty: 1, returns_qty: 0, returns_unpriced_qty: 0 },
      { ...none, day: '2025-09-03', buyouts_qty: 0, buyouts_sum: '0.00', buyouts_unpriced_qty: 0, returns_qty: 1, returns_unpriced_qty: 1 },
    ];
    expect(await rows('mart.product_day', 'account_id = 1')).toEqual(wb);
    expect(await rows('mart.account_day', 'account_id = 1')).toEqual(wb);
    // The total keeps its Ozon part, and the ratio of a day on which only a return is unpriced.
    expect(await rows('mart.total_day', 'true')).toEqual([
      { ...none, day: '2025-09-01', buyouts_qty: 2, buyouts_sum: '900.00', buyouts_unpriced_qty: 1, returns_qty: 1, returns_unpriced_qty: 1 },
      wb[1],
      { ...none, day: '2025-09-03', buyouts_qty: 1, buyouts_sum: '500.00', buyouts_unpriced_qty: 0, returns_qty: 1, returns_unpriced_qty: 1, drr_buyouts: '0.0100' },
    ]);
    // Ozon rows are as they were (a null counter reads as 0).
    const ozon = { ...none, buyouts_qty: 1, buyouts_unpriced_qty: null, returns_qty: 0, returns_unpriced_qty: null, drr_buyouts: '0.0100' };
    for (const table of ['mart.product_day', 'mart.account_day']) {
      expect(await rows(table, 'account_id = 2 and buyouts_qty > 0')).toEqual([
        { ...ozon, day: '2025-09-01', buyouts_sum: '900.00' },
        { ...ozon, day: '2025-09-03', buyouts_sum: '500.00' },
      ]);
    }
  });
});

describe('financial reports stored before the upgrade', () => {
  it('no day counts as loaded, so a half-loaded one cannot: every mart level is null', async () => {
    expect(await financeDays()).toEqual([]);
    for (const [table, n] of [['mart.product_day', 3], ['mart.account_day', 4], ['mart.total_day', 2]] as const) {
      const rows = await sql.unsafe(`select payout, commission, margin, margin_pct from ${table} where day >= '2025-10-01'`);
      expect([...rows], table).toEqual(Array(n).fill({ payout: null, commission: null, margin: null, margin_pct: null }));
    }
  });
});

describe('docs/deploy-shared.md, «После обновления через 0022»', () => {
  const doc = readFileSync(join(ROOT, 'docs', 'deploy-shared.md'), 'utf8');
  const section = /### После обновления через 0022\n([\s\S]*?)\n### /.exec(doc)?.[1] ?? '';
  const [load = '', check = ''] = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');

  /** Runs commands as written, with a `docker` that starts the worker CLI and answers `psql -Atc` from the test database. */
  function guide(script: string): string {
    const bin = mkdtempSync(join(tmpdir(), 'guide'));
    try {
      const docker = [
        '#!/bin/bash',
        'while [ "$1" != exec ]; do shift; done',
        '[ "$2" = -T ] || exit 64',
        'service=$3; shift 3',
        'cat >/dev/null', // exec -T reads stdin to its end
        'case "$service" in',
        '  worker) exec "$@" ;;',
        '  db) exec node --input-type=module -e "$TEST_PSQL" -- "$@" ;;',
        '  *) exit 64 ;;',
        'esac',
      ];
      const psql = `
        import postgres from ${JSON.stringify(createRequire(import.meta.url).resolve('postgres'))};
        const args = process.argv.slice(1);
        if (args[0] !== 'psql' || args.at(-2) !== '-Atc') process.exit(64);
        const sql = postgres({ host: process.env.MPDASH_DB_HOST, port: Number(process.env.MPDASH_DB_PORT), database: process.env.MPDASH_DB_NAME, username: 'supabase_admin' });
        for (const r of await sql.unsafe(args.at(-1)).values()) console.log(r.map((v) => (v instanceof Date ? v.toISOString().slice(0, 10) : (v ?? ''))).join('|'));
        await sql.end();`;
      writeFileSync(join(bin, 'docker'), `${docker.join('\n')}\n`, { mode: 0o755 });
      writeFileSync(join(bin, 'db.pw'), pg.syncPassword, { mode: 0o600 });
      writeFileSync(join(bin, 'wb.key'), fakeWbKey(), { mode: 0o600 });
      // On stdin, like a block pasted into a terminal: a command that reads stdin would swallow the rest.
      return execFileSync('bash', ['-eu'], {
        cwd: ROOT,
        input: script,
        encoding: 'utf8',
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          TEST_PSQL: psql,
          MPDASH_DB_HOST: pg.host,
          MPDASH_DB_PORT: String(pg.port),
          MPDASH_DB_NAME: NAME,
          MPDASH_DB_PASSWORD_FILE: join(bin, 'db.pw'),
          MPDASH_WB_KEY_FILE: join(bin, 'wb.key'),
        },
      });
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }

  it('its commands queue every load from the right date; after the loads the figures are known', async () => {
    expect(load).not.toBe('');
    guide(load);
    const queued = await sql<{ job: string; ok: boolean }[]>`
      with today as (select (now() at time zone 'Europe/Moscow')::date as d),
      want (job, first_day) as (
        select v.job, today.d - v.back from today, (values ('wb.orders', 89), ('wb.sales', 89), ('wb.order_feed', 30)) v (job, back)
        union all values ('ozon.postings_fbo', date '2025-08-30'), ('ozon.postings_fbs', '2025-08-30'),
                         ('wb.finance', '2025-10-01'), ('ozon.finance', '2025-10-01'), ('mart.recompute', '2025-09-01'))
      select t.job, bool_or(t.window_from = w.first_day) and max(t.window_to) = (select d from today) as ok
      from ops.backfill_task t left join want w on w.job = t.job group by t.job order by t.job collate "C"`;
    expect([...queued]).toEqual(
      ['mart.recompute', 'ozon.finance', 'ozon.postings_fbo', 'ozon.postings_fbs', 'wb.finance', 'wb.order_feed', 'wb.orders', 'wb.sales'].map((job) => ({ job, ok: true })),
    );

    // The loads need the marketplaces. What they leave here: the reports of 01.10 read to the end
    // and the price of S1; the other buyouts are older than WB gives.
    await sql`insert into core.finance_day (account_id, day) values (1, '2025-10-01'), (2, '2025-10-01')`;
    await sql`update core.finance_line set amount = 1000 where account_id = 1 and operation_date = '2025-10-01'`;
    await sql`update core.sale_event set amount_buyer = 760 where event_key = 'S1'`;
    await sql`update ops.backfill_task set status = 'done' where job <> 'mart.recompute'`;
    // The queued recomputes, as the worker runs them.
    guide('node apps/worker/src/main.ts backfill mart mart.recompute --from 2025-09-01 --run');

    expect(await sql`select day::text, payout from mart.total_day where payout is not null`).toEqual([{ day: '2025-10-01', payout: '1010.00' }]);
    expect(await sql`select day::text, buyouts_qty, buyouts_sum, buyouts_unpriced_qty from mart.account_day where account_id = 1 and buyouts_qty > 0 order by 1`).toEqual([
      { day: '2025-09-01', buyouts_qty: 1, buyouts_sum: '760.00', buyouts_unpriced_qty: 0 },
      { day: '2025-09-02', buyouts_qty: 3, buyouts_sum: '0.00', buyouts_unpriced_qty: 3 },
    ]);
    // The check of the guide: an empty queue, then the finance days still unknown.
    const [left, ...unknown] = guide(check).trim().split('\n');
    expect(left).toBe('0');
    expect(unknown.map((l) => l.split('|').slice(0, 2))).toEqual([['wb', '2025-10-02'], ['ozon', '2025-10-02']]);
  }, 60_000);
});

describe('migrate --reapply after the new worker has written data', () => {
  it('changes no row: loaded and half-read reports, buyer prices, the cards cursor', async () => {
    // 01.08: lines of a first page, no core.finance_day. 02.08: loaded again to the end.
    await financeRun({ mp: 'wb', from: '2025-08-01', to: '2025-08-01', at: '2026-01-10T10:00:00Z', lines: [{ day: '2025-08-01', amount: 100 }] });
    await financeRun({ mp: 'wb', from: '2025-08-02', to: '2025-08-02', at: '2026-01-10T11:00:00Z', lines: [{ day: '2025-08-02', amount: 200 }] });
    await sql`insert into core.finance_day (account_id, day) values (1, '2025-08-02'), (2, '2025-08-02')`;
    await sql`
      insert into core.sale_event (account_id, marketplace, event_key, event_type, product_id, event_at, quantity, amount_buyer, amount_payout)
      values (1, 'wb', 'S9', 'sale', 1, '2025-08-01T07:00:00Z', 1, 555, 400)`;
    await sql`insert into ops.sync_cursor (source, job, account_id, cursor) values ('wb', 'wb.cards', 1, '{"nmID": 2}')`;
    await recomputeMarts({ sql }, '2025-08-01', '2025-08-02');
    // A cabinet added later has no report of those days: the totals stay until a recompute.
    await sql`insert into core.account (id, marketplace, name, external_id) overriding system value values (3, 'ozon', 'Ozon 2', '2')`;
    const state = async (): Promise<unknown> => ({
      days: await financeDays(),
      cursors: [...(await sql`select job, cursor from ops.sync_cursor order by job`)],
      events: [...(await sql`select event_key, amount_buyer from core.sale_event order by 1`)],
      product: [...(await sql`select * from mart.product_day order by day, account_id`)],
      account: [...(await sql`select * from mart.account_day order by day, account_id`)],
      total: [...(await sql`select * from mart.total_day order by day`)],
    });
    const before = await state();
    expect(await sql`select day::text, payout, buyouts_sum from mart.account_day where day < '2025-08-03' and account_id = 1 order by 1`).toEqual([
      { day: '2025-08-01', payout: null, buyouts_sum: '555.00' },
      { day: '2025-08-02', payout: '200.00', buyouts_sum: '0.00' },
    ]);
    expect(await sql`select payout from mart.total_day where day = '2025-08-02'`).toEqual([{ payout: '200.00' }]);
    await migrate(sql, dir, true);
    expect(await state()).toEqual(before);
  });
});
