import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';

import type { Totals } from '@mpdash/queries';

import { BarChart, LineChart } from '@/components/charts.tsx';
import { Delta, ErrorNotice, PeriodCaption, Tile } from '@/components/metric.tsx';
import { PeriodPicker } from '@/components/period-picker.tsx';
import { SkeletonRows } from '@/components/skeleton.tsx';
import { loadDaily, loadProducts, loadSummary } from '@/lib/data.ts';
import { int, mpName, pct, rub } from '@/lib/format.ts';
import { parsePeriod, type PeriodState, periodQuery, type SearchParams } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';

export const metadata: Metadata = { title: 'Сводка' };

type Change = { abs: number | null; pct: number | null };

/** Margin, or «до себестоимости» = payout − ad_spend while cost price is incomplete (metrics.ts). */
function marginTile(t: Totals, prev: Totals | null, change: Record<string, Change> | null) {
  if (t.margin !== null) {
    return <Tile label="Маржа" value={rub(t.margin)} change={change?.margin ?? null} previous={prev ? rub(prev.margin) : null} />;
  }
  const before = t.payout !== null && t.ad_spend !== null ? t.payout - t.ad_spend : null;
  return <Tile label="Маржа до себестоимости" value={rub(before)} note="Себестоимость введена не для всех товаров" />;
}

function Tiles({ t, prev, change }: { t: Totals; prev: Totals | null; change: Record<string, Change> | null }) {
  const c = (k: keyof Totals) => (change ? (change[k] ?? null) : undefined);
  const p = (v: string) => (prev ? v : null);
  return (
    <div className="tiles">
      <Tile label="Заказы, ₽" value={rub(t.orders_sum)} change={c('orders_sum')} previous={p(rub(prev?.orders_sum))} />
      <Tile label="Заказы, шт" value={int(t.orders_qty)} change={c('orders_qty')} previous={p(int(prev?.orders_qty))} />
      <Tile label="Выкупы, ₽" value={rub(t.buyouts_sum)} change={c('buyouts_sum')} previous={p(rub(prev?.buyouts_sum))} />
      <Tile label="Выкупы, шт" value={int(t.buyouts_qty)} change={c('buyouts_qty')} previous={p(int(prev?.buyouts_qty))} />
      <Tile label="Возвраты, шт" value={int(t.returns_qty)} change={c('returns_qty')} previous={p(int(prev?.returns_qty))} higherIsBetter={false} />
      <Tile label="Процент выкупа" value={pct(t.buyout_rate)} change={c('buyout_rate')} previous={p(pct(prev?.buyout_rate))} />
      <Tile label="К перечислению" value={rub(t.payout)} change={c('payout')} previous={p(rub(prev?.payout))} />
      <Tile label="Реклама" value={rub(t.ad_spend)} change={c('ad_spend')} previous={p(rub(prev?.ad_spend))} higherIsBetter={false} />
      <Tile label="ДРР" value={pct(t.drr)} change={c('drr')} previous={p(pct(prev?.drr))} higherIsBetter={false} />
      {marginTile(t, prev, change)}
      <Tile label="Средний чек" value={rub(t.avg_check)} change={c('avg_check')} previous={p(rub(prev?.avg_check))} />
    </div>
  );
}

type ProductRows = Awaited<ReturnType<typeof loadProducts>>['data']['items'];

// Top-5 growth and decline of orders ₽ (needs a whole-day comparison, not for today). It reads
// the whole product list, the heaviest query of the page, so it streams in after the tiles and
// charts instead of holding them back.
async function Movers({ state }: { state: PeriodState }) {
  let movers: { up: ProductRows; down: ProductRows } | null = null;
  if (state.compare && state.period !== 'today') {
    try {
      const all = (await loadProducts(state, { sort: 'orders_sum', order: 'desc', limit: 200 })).data.items;
      const withChange = all.filter((r) => r.change && r.change.orders_sum.abs !== null && r.change.orders_sum.abs !== 0);
      const by = (r: (typeof all)[number]) => r.change?.orders_sum.abs ?? 0;
      movers = {
        up: withChange.filter((r) => by(r) > 0).sort((a, b) => by(b) - by(a)).slice(0, 5),
        down: withChange.filter((r) => by(r) < 0).sort((a, b) => by(a) - by(b)).slice(0, 5),
      };
    } catch {
      movers = null;
    }
  }
  const q = periodQuery(state);
  if (movers === null) {
    return <p className="muted">{state.period === 'today' ? 'Для неполного дня товары не сравниваются.' : 'Включите сравнение, чтобы увидеть рост и падение.'}</p>;
  }
  return (
    <div className="split">
      {(['up', 'down'] as const).map((dir) => (
        <div key={dir}>
          <h3>{dir === 'up' ? 'Рост' : 'Падение'}</h3>
          {movers[dir].length === 0 ? (
            <p className="muted small">Нет товаров.</p>
          ) : (
            <dl className="kv">
              {movers[dir].map((r) => (
                <div key={r.id} className="kv-row">
                  <dt>
                    <Link href={`/products/${r.id}${q}`} prefetch={false} data-haptic="selection">
                      {r.title ?? r.offer_id ?? `#${r.id}`}
                    </Link>{' '}
                    <span className="muted small">{mpName(r.marketplace)}</span>
                  </dt>
                  <dd>
                    {rub(r.change?.orders_sum.abs ?? null)} <Delta change={r.change?.orders_sum ?? null} />
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      ))}
    </div>
  );
}

export default async function SummaryPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireAllowed();
  const { state, error } = parsePeriod(await searchParams);
  let summary: Awaited<ReturnType<typeof loadSummary>>;
  let daily: Awaited<ReturnType<typeof loadDaily>>;
  try {
    [summary, daily] = await Promise.all([loadSummary(state), loadDaily({ ...state, compare: false }, ['orders_sum', 'buyouts_sum', 'ad_spend', 'drr'])]);
  } catch {
    return <ErrorNotice />;
  }
  const s = summary.data;
  const days = daily.data.series.map((p) => p.day);
  const series = (m: string) => daily.data.series.map((p) => p.values[m] ?? null);

  return (
    <>
      <div className="page-head">
        <h1>Сводка</h1>
        <PeriodCaption env={summary} />
      </div>
      <PeriodPicker path="/" state={state} />
      {error ? <p className="notice">{error}</p> : null}

      <Tiles t={s.totals} prev={s.previous} change={s.change} />

      {s.by_marketplace.length > 0 ? (
        <section className="card">
          <h2>WB и Ozon</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="tag">Маркетплейс</th>
                  <th>Заказы, ₽</th>
                  <th>Изм.</th>
                  <th>Заказы, шт</th>
                  <th>Выкупы, ₽</th>
                  <th>Выкуп</th>
                  <th>К перечислению</th>
                  <th>Реклама</th>
                  <th>ДРР</th>
                  <th>Маржа</th>
                </tr>
              </thead>
              <tbody>
                {s.by_marketplace.map((m) => (
                  <tr key={m.marketplace}>
                    <td className="tag">{mpName(m.marketplace)}</td>
                    <td>{rub(m.totals.orders_sum)}</td>
                    <td>
                      <Delta change={m.change?.orders_sum ?? null} />
                    </td>
                    <td>{int(m.totals.orders_qty)}</td>
                    <td>{rub(m.totals.buyouts_sum)}</td>
                    <td>{pct(m.totals.buyout_rate)}</td>
                    <td>{rub(m.totals.payout)}</td>
                    <td>{rub(m.totals.ad_spend)}</td>
                    <td>{pct(m.totals.drr)}</td>
                    <td>{rub(m.totals.margin)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <div className="grid">
        <section className="card span-6">
          <h2>Заказы и выкупы по дням, ₽</h2>
          <LineChart
            title="Заказы и выкупы по дням, рубли"
            days={days}
            unit="rub"
            fmt={rub}
            series={[
              { label: 'Заказы', values: series('orders_sum') },
              { label: 'Выкупы', values: series('buyouts_sum') },
            ]}
          />
        </section>
        <section className="card span-6">
          <h2>Реклама по дням, ₽</h2>
          <BarChart title="Расход на рекламу по дням, рубли" days={days} unit="rub" fmt={rub} series={{ label: 'Реклама', values: series('ad_spend') }} />
        </section>
        <section className="card span-6">
          <h2>ДРР по дням</h2>
          <LineChart title="ДРР по дням, доля расхода от заказов" days={days} unit="pct" fmt={pct} series={[{ label: 'ДРР', values: series('drr') }]} />
        </section>
        <section className="card span-6">
          <h2>Товары: рост и падение заказов</h2>
          <Suspense fallback={<SkeletonRows rows={5} />}>
            <Movers state={state} />
          </Suspense>
        </section>
      </div>
    </>
  );
}
