import type { Metadata } from 'next';
import Link from 'next/link';

import { mskDate } from '@mpdash/queries';

import { MissingAdReport } from '@/components/missing-ad-report.tsx';
import { LoadMore } from '@/components/load-more.tsx';
import { AdsCharts } from '@/components/ads-charts.tsx';
import { AdsKpis } from '@/components/ads-kpis.tsx';
import { AdsRankings } from '@/components/ads-ranking.tsx';
import { Delta, ErrorNotice, PeriodHint } from '@/components/metric.tsx';
import { PeriodPicker } from '@/components/period-picker.tsx';
import { MpBadge } from '@/components/product.tsx';
import { CHUNK, MAX_SHOWN, shownOf } from '@/lib/chunks.ts';
import { campaignHref, campaignStatus, campaignTitle, campaignType, HAS_CARTS, historyStartNote, noChangeNote, overviewDays, overviewKpis, STATUS_RU } from '@/lib/ads-dashboard.ts';
import { loadAdCoverage, loadAdsOverview, loadCampaigns } from '@/lib/data.ts';
import { DASH, int, pct, rub, rub2 } from '@/lib/format.ts';
import { enumParam, parsePeriod, periodQuery, type SearchParams } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';
import { missingAdReport, LIMIT_PRICE } from '@/lib/summary-v3.ts';
import { PARTIAL, unpricedNote } from '@/lib/unpriced-note.ts';

export const metadata: Metadata = { title: 'Реклама' };

const STATUSES = ['active', 'paused', 'finished', 'other'] as const;

export default async function AdsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireAllowed();
  const sp = await searchParams;
  const { state, error } = parsePeriod(sp);
  const status = enumParam(sp, 'status', STATUSES);
  const shown = shownOf(sp);
  let res: Awaited<ReturnType<typeof loadCampaigns>>;
  let overview: Awaited<ReturnType<typeof loadAdsOverview>>;
  let coverage: Awaited<ReturnType<typeof loadAdCoverage>>;
  try {
    [res, overview, coverage] = await Promise.all([loadCampaigns(state, { status }, shown), loadAdsOverview(state), loadAdCoverage()]);
  } catch {
    return <ErrorNotice />;
  }
  const dash = overview.data;
  const unavailable = state.marketplace === 'ozon' ? coverage.ozon : state.marketplace !== 'wb' && coverage.combined;
  const noReport = missingAdReport(unavailable && dash.total.metrics.spend === null, dash.total.history_from);
  const noChange = noChangeNote(dash, state.compare);
  const started = historyStartNote(dash);
  const page = res.data.page;
  const q = periodQuery(state);
  const statusHref = (s: string | undefined) => `/ads${periodQuery(state, { status: s })}`;

  const header = (
    <>
      <div className="page-head">
        <h1>
          Реклама
          <PeriodHint env={overview} about={`Сумма заказов кампании – заказы из рекламного отчёта ${LIMIT_PRICE} товара, ДРР кампании – от неё.`} />
        </h1>
      </div>
      <PeriodPicker range={overview.period ?? null} today={mskDate(new Date())} path="/ads" state={state} extra={{ status }} />
      {error ? <p className="notice">{error}</p> : null}
    </>
  );
  if (noReport) return <>{header}<MissingAdReport /></>;

  return (
    <>
      {header}
      {started ? <p className="small data-note">{started}</p> : null}
      {noChange ? <p className="small data-note">{noChange}</p> : null}
      <AdsKpis items={overviewKpis(dash)} />
      <AdsCharts days={overviewDays(dash)} />
      <AdsRankings data={dash} query={q} />
      <h2>Кампании</h2>
      <div className="seg" role="group" aria-label="Статус кампании">
        <Link href={statusHref(undefined)} aria-current={status === undefined ? 'true' : undefined} prefetch={false} data-haptic="selection">
          Все
        </Link>
        {STATUSES.map((s) => (
          <Link key={s} href={statusHref(s)} aria-current={status === s ? 'true' : undefined} prefetch={false} data-haptic="selection">
            {STATUS_RU[s]}
          </Link>
        ))}
      </div>
      {status ? <p className="small muted">Фильтр статуса – только для списка; плитки, графики и рейтинги выше – по всем кампаниям.</p> : null}
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Кампании">
        <table>
          <thead>
            <tr>
              <th className="text">Кампания</th>
              <th className="tag">Тип</th>
              <th className="tag">Статус</th>
              <th>Расход</th>
              {state.compare ? <th>Изм.</th> : null}
              <th>Показы</th>
              <th>Клики</th>
              <th>CTR</th>
              <th>CPC</th>
              {HAS_CARTS ? <th>Корзины</th> : null}
              <th>Заказы</th>
              <th>Сумма заказов</th>
              <th>ДРР</th>
            </tr>
          </thead>
          <tbody>
            {res.data.items.length === 0 ? (
              <tr>
                <td className="text head" colSpan={13}>
                  Нет кампаний за период.
                </td>
              </tr>
            ) : null}
            {res.data.items.map((k) => {
              // No change against a previous period that is not fully collected.
              const prevSpend = dash[k.marketplace]?.previous_partial ? null : (k.previous?.spend ?? null);
              const note = unpricedNote(k.stats.orders_unpriced_qty, k.stats.orders);
              const ch = prevSpend === null ? null : { abs: k.stats.spend - prevSpend, pct: prevSpend === 0 ? null : (k.stats.spend - prevSpend) / prevSpend };
              return (
                <tr key={`${k.marketplace}-${k.campaign_id}`}>
                  <td className="text head">
                    <Link href={campaignHref(k, q)} prefetch={false} data-haptic="selection">
                      {campaignTitle(k.name, k.campaign_id)}
                    </Link>
                    <div className="muted small">
                      <MpBadge marketplace={k.marketplace} /> {k.campaign_id}
                      <span className="only-cards"> · {campaignStatus(k.status)}</span>
                    </div>
                  </td>
                  <td data-label="Тип" className="tag rest">{campaignType(k.marketplace, k.type)}</td>
                  <td data-label="Статус" className="tag rest">{campaignStatus(k.status)}</td>
                  <td data-label="Расход">{rub(k.stats.spend)}</td>
                  {state.compare ? (
                    <td className="rest" data-label="Изм.">
                      <Delta change={ch} higherIsBetter={false} />
                    </td>
                  ) : null}
                  <td data-label="Показы" className="rest">{int(k.stats.views)}</td>
                  <td data-label="Клики" className="rest">{int(k.stats.clicks)}</td>
                  <td data-label="CTR" className="rest">{pct(k.stats.ctr)}</td>
                  <td data-label="CPC" className="rest">{rub2(k.stats.cpc)}</td>
                  {HAS_CARTS ? <td data-label="Корзины" className="rest">{int(k.stats.add_to_cart)}</td> : null}
                  <td data-label="Заказы">{int(k.stats.orders)}</td>
                  <td data-label="Сумма заказов">
                    {rub(k.stats.orders_sum)}
                    {note ? <div className="muted small">{note}</div> : null}
                  </td>
                  <td data-label="ДРР">{k.stats.drr === null && note === PARTIAL ? DASH : pct(k.stats.drr)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <LoadMore
        href={shown < page.total && shown < MAX_SHOWN ? `/ads${periodQuery(state, { status, show: String(shown + CHUNK) })}` : null}
        shown={shown}
        total={page.total}
      />
    </>
  );
}
