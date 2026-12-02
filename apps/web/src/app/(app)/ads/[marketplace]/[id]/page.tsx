import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { CampaignPath, QueryError } from '@mpdash/queries';

import { BarChart } from '@/components/charts.tsx';
import { ErrorNotice, PeriodCaption, Tile } from '@/components/metric.tsx';
import { PeriodPicker } from '@/components/period-picker.tsx';
import { loadCampaign } from '@/lib/data.ts';
import { int, mpName, pct, rub, rub2 } from '@/lib/format.ts';
import { parsePeriod, periodQuery, type SearchParams } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';

export const metadata: Metadata = { title: 'Кампания' };

export default async function CampaignPage({
  params,
  searchParams,
}: {
  params: Promise<{ marketplace: string; id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  await requireAllowed();
  const raw = await params;
  const path = CampaignPath.safeParse({ marketplace: raw.marketplace, campaign_id: raw.id });
  if (!path.success) notFound();
  const { state, error } = parsePeriod(await searchParams);
  let res: Awaited<ReturnType<typeof loadCampaign>>;
  try {
    res = await loadCampaign(state, path.data);
  } catch (e) {
    if (e instanceof QueryError && e.code === 'not_found') notFound();
    return <ErrorNotice />;
  }
  const d = res.data;
  const s = d.stats;
  const prev = d.previous;
  const ch = (cur: number | null, p: number | null | undefined) =>
    prev === null || p === null || p === undefined || cur === null ? undefined : { abs: cur - p, pct: p === 0 ? null : (cur - p) / p };
  const q = periodQuery(state);

  return (
    <>
      <div className="page-head">
        <h1>{d.campaign.name ?? `Кампания ${d.campaign.campaign_id}`}</h1>
        <span className="sub">
          {mpName(d.campaign.marketplace)} · {d.campaign.type ?? 'тип не указан'} · {d.campaign.status ?? 'статус не указан'}
        </span>
      </div>
      <p className="small">
        <Link href={`/ads${q}`} prefetch={false}>
          ← Все кампании
        </Link>{' '}
        <PeriodCaption env={res} />
      </p>
      <PeriodPicker path={`/ads/${d.campaign.marketplace}/${encodeURIComponent(d.campaign.campaign_id)}`} state={state} showMarketplace={false} />
      {error ? <p className="notice">{error}</p> : null}
      <div className="tiles">
        <Tile label="Расход" value={rub(s.spend)} change={ch(s.spend, prev?.spend)} higherIsBetter={false} previous={prev ? rub(prev.spend) : null} />
        <Tile label="Заказы, ₽" value={rub(s.orders_amount)} change={ch(s.orders_amount, prev?.orders_amount)} previous={prev ? rub(prev.orders_amount) : null} />
        <Tile label="ДРР" value={pct(s.drr)} />
        <Tile label="Клики" value={int(s.clicks)} note={`CTR ${pct(s.ctr)} · CPC ${rub2(s.cpc)}`} />
      </div>
      <div className="grid">
        <section className="card span-6">
          <h2>Расход по дням, ₽</h2>
          <BarChart
            title="Расход кампании по дням, рубли"
            days={d.daily.map((x) => x.day)}
            unit="rub"
            fmt={rub}
            series={{ label: 'Расход', values: d.daily.map((x) => x.spend) }}
          />
        </section>
        <section className="card span-6">
          <h2>Заказы по дням, ₽</h2>
          <BarChart
            title="Сумма заказов кампании по дням, рубли"
            days={d.daily.map((x) => x.day)}
            unit="rub"
            fmt={rub}
            series={{ label: 'Заказы', values: d.daily.map((x) => x.orders_amount) }}
          />
        </section>
        <section className="card span-12">
          <h2>Товары кампании</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="text">Товар</th>
                  <th>Расход</th>
                  <th>Показы</th>
                  <th>Клики</th>
                  <th>Заказы</th>
                  <th>Сумма заказов</th>
                  <th>ДРР</th>
                </tr>
              </thead>
              <tbody>
                {d.products.length === 0 ? (
                  <tr>
                    <td className="text" colSpan={7}>
                      Нет данных.
                    </td>
                  </tr>
                ) : null}
                {d.products.map((p) => (
                  <tr key={p.product_id ?? 'none'}>
                    <td className="text">
                      {p.product_id === null ? (
                        <span className="muted">Без привязки к товару</span>
                      ) : (
                        <Link href={`/products/${p.product_id}${q}`} prefetch={false} data-haptic="selection">
                          {p.title ?? `Товар ${p.product_id}`}
                        </Link>
                      )}
                    </td>
                    <td>{rub(p.spend)}</td>
                    <td>{int(p.views)}</td>
                    <td>{int(p.clicks)}</td>
                    <td>{int(p.orders)}</td>
                    <td>{rub(p.orders_amount)}</td>
                    <td>{pct(p.drr)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </>
  );
}
