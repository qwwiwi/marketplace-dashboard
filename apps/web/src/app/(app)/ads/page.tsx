import type { Metadata } from 'next';
import Link from 'next/link';

import { Delta, ErrorNotice, PeriodCaption, Tile } from '@/components/metric.tsx';
import { PeriodPicker } from '@/components/period-picker.tsx';
import { loadCampaigns } from '@/lib/data.ts';
import { int, mpName, pct, rub, rub2 } from '@/lib/format.ts';
import { enumParam, intParamOf, parsePeriod, periodQuery, type SearchParams } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';

export const metadata: Metadata = { title: 'Реклама' };

const PAGE = 50;
const STATUSES = ['active', 'paused', 'finished', 'other'] as const;
const STATUS_RU: Record<string, string> = { active: 'Идёт', paused: 'Пауза', finished: 'Завершена', other: 'Другое' };

export default async function AdsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireAllowed();
  const sp = await searchParams;
  const { state, error } = parsePeriod(sp);
  const status = enumParam(sp, 'status', STATUSES);
  const offset = intParamOf(sp, 'offset', 0, 1_000_000) ?? 0;
  let res: Awaited<ReturnType<typeof loadCampaigns>>;
  try {
    res = await loadCampaigns(state, { status, limit: PAGE, offset });
  } catch {
    return <ErrorNotice />;
  }
  const t = res.data.totals;
  const page = res.data.page;
  const q = periodQuery(state);
  const statusHref = (s: string | undefined) => `/ads${periodQuery(state, { status: s })}`;

  return (
    <>
      <div className="page-head">
        <h1>Реклама</h1>
        <PeriodCaption env={res} />
      </div>
      <PeriodPicker path="/ads" state={state} extra={{ status }} />
      {error ? <p className="notice">{error}</p> : null}
      <div className="tiles">
        <Tile label="Расход на рекламу" value={rub(t.ad_spend)} />
        <Tile label="ДРР общий" value={pct(t.drr)} />
        <Tile label="Заказы, ₽" value={rub(t.orders_sum)} />
        <Tile label="Расход без привязки к товару" value={rub(t.ad_spend_unallocated)} />
      </div>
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
      <div className="table-wrap">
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
              <th>Корзины</th>
              <th>Заказы</th>
              <th>Сумма заказов</th>
              <th>ДРР</th>
            </tr>
          </thead>
          <tbody>
            {res.data.items.length === 0 ? (
              <tr>
                <td className="text" colSpan={13}>
                  Нет кампаний за период.
                </td>
              </tr>
            ) : null}
            {res.data.items.map((k) => {
              const prevSpend = k.previous?.spend ?? null;
              const ch = prevSpend === null ? null : { abs: k.stats.spend - prevSpend, pct: prevSpend === 0 ? null : (k.stats.spend - prevSpend) / prevSpend };
              return (
                <tr key={`${k.marketplace}-${k.campaign_id}`}>
                  <td className="text">
                    <Link href={`/ads/${k.marketplace}/${encodeURIComponent(k.campaign_id)}${q}`} prefetch={false} data-haptic="selection">
                      {k.name ?? `Кампания ${k.campaign_id}`}
                    </Link>
                    <div className="muted small">
                      {mpName(k.marketplace)} · {k.campaign_id}
                    </div>
                  </td>
                  <td className="tag">{k.type ?? '–'}</td>
                  <td className="tag">{k.status ? (STATUS_RU[k.status] ?? k.status) : '–'}</td>
                  <td>{rub(k.stats.spend)}</td>
                  {state.compare ? (
                    <td>
                      <Delta change={ch} higherIsBetter={false} />
                    </td>
                  ) : null}
                  <td>{int(k.stats.views)}</td>
                  <td>{int(k.stats.clicks)}</td>
                  <td>{pct(k.stats.ctr)}</td>
                  <td>{rub2(k.stats.cpc)}</td>
                  <td>{int(k.stats.add_to_cart)}</td>
                  <td>{int(k.stats.orders)}</td>
                  <td>{rub(k.stats.orders_amount)}</td>
                  <td>{pct(k.stats.drr)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="pager">
        <span className="muted">
          {page.total === 0 ? '0' : `${page.offset + 1}–${Math.min(page.offset + page.limit, page.total)}`} из {page.total}
        </span>
        {page.offset > 0 ? (
          <Link className="btn secondary" prefetch={false} href={`/ads${periodQuery(state, { status, offset: String(Math.max(0, page.offset - PAGE)) })}`}>
            Назад
          </Link>
        ) : null}
        {page.offset + page.limit < page.total ? (
          <Link className="btn secondary" prefetch={false} href={`/ads${periodQuery(state, { status, offset: String(page.offset + PAGE) })}`}>
            Дальше
          </Link>
        ) : null}
      </div>
    </>
  );
}
