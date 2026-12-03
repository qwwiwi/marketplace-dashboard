import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { CampaignPath, mskDate, QueryError } from '@mpdash/queries';

import { AdsCharts } from '@/components/ads-charts.tsx';
import { AdsKpis } from '@/components/ads-kpis.tsx';
import { BackLink } from '@/components/list-return.tsx';
import { ErrorNotice, PeriodHint } from '@/components/metric.tsx';
import { PeriodPicker } from '@/components/period-picker.tsx';
import { campaignDays, campaignKpis, campaignStatus, campaignTitle, campaignType } from '@/lib/ads-dashboard.ts';
import { loadCampaign } from '@/lib/data.ts';
import { int, mpName, pct, rub } from '@/lib/format.ts';
import { intParamOf, parsePeriod, periodQuery, type SearchParams } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';
import { LIMIT_PRICE } from '@/lib/summary-v3.ts';
import { unpricedNote } from '@/lib/unpriced-note.ts';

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
  const sp = await searchParams;
  const { state, error } = parsePeriod(sp);
  // The cabinet of the campaign: the same id may exist in two of them.
  const accountId = intParamOf(sp, 'account_id', 1, 32_767);
  let res: Awaited<ReturnType<typeof loadCampaign>>;
  try {
    res = await loadCampaign(state, path.data, accountId);
  } catch (e) {
    if (e instanceof QueryError && e.code === 'not_found') notFound();
    return <ErrorNotice />;
  }
  const d = res.data;
  const q = periodQuery(state);

  return (
    <>
      <div className="page-head">
        <h1>
          {campaignTitle(d.campaign.name, d.campaign.campaign_id)}
          <PeriodHint env={res} about={`Сумма заказов кампании – заказы из рекламного отчёта ${LIMIT_PRICE} товара, ДРР – от неё.`} />
        </h1>
        <span className="sub">
          {mpName(d.campaign.marketplace)} · {campaignType(d.campaign.marketplace, d.campaign.type)} · {campaignStatus(d.campaign.status)}
        </span>
      </div>
      <BackLink fallback={`/ads${q}`} label="Все кампании" />
      <PeriodPicker range={res.period ?? null} today={mskDate(new Date())} path={`/ads/${d.campaign.marketplace}/${encodeURIComponent(d.campaign.campaign_id)}`} state={state} extra={{ account_id: accountId === undefined ? undefined : String(accountId) }} showMarketplace={false} />
      {error ? <p className="notice">{error}</p> : null}
      {d.current_partial && d.history_from ? (
        <p className="small data-note">
          Статистика кабинета с {d.history_from.split('-').reverse().slice(0, 2).join('.')}: раньше данных нет, суммы за период неполные.
        </p>
      ) : null}
      {state.compare && d.previous_partial ? (
        <p className="small data-note">
          Без сравнения: прошлый период собран не весь{d.history_from ? ` (статистика с ${d.history_from.split('-').reverse().join('.')})` : ''}.
        </p>
      ) : null}
      <AdsKpis items={campaignKpis(d)} />
      <AdsCharts days={campaignDays(d)} campaign />
      <div className="grid">
        <section className="card span-12">
          <h2>Товары кампании</h2>
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Товары кампании">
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
                    <td className="text head" colSpan={7}>
                      Нет данных.
                    </td>
                  </tr>
                ) : null}
                {d.products.map((p) => (
                  <tr key={p.product_id ?? 'none'}>
                    <td className="text head">
                      {p.product_id === null ? (
                        <span className="muted">Без привязки к товару</span>
                      ) : (
                        <Link href={`/products/${p.product_id}${q}`} prefetch={false} data-haptic="selection">
                          {p.title ?? `Товар ${p.product_id}`}
                        </Link>
                      )}
                    </td>
                    <td data-label="Расход">{rub(p.spend)}</td>
                    <td data-label="Показы">{int(p.views)}</td>
                    <td data-label="Клики">{int(p.clicks)}</td>
                    <td data-label="Заказы">{int(p.orders)}</td>
                    <td data-label="Сумма заказов">
                      {rub(p.orders_sum)}
                      {p.orders_unpriced_qty ? <div className="muted small">{unpricedNote(p.orders_unpriced_qty, p.orders)}</div> : null}
                    </td>
                    <td data-label="ДРР">{pct(p.drr)}</td>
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
