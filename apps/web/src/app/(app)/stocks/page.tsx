import type { Metadata } from 'next';
import Link from 'next/link';

import { MARKETPLACES, ONLY_MARKETPLACE } from '@mpdash/queries/marketplaces';

import { Hint } from '@/components/hint.tsx';
import { LoadMore } from '@/components/load-more.tsx';
import { ErrorNotice, Tile } from '@/components/metric.tsx';
import { MpBadge, WarehouseName } from '@/components/product.tsx';
import { CHUNK, MAX_SHOWN, shownOf } from '@/lib/chunks.ts';
import { loadStocks } from '@/lib/data.ts';
import { day, dec1, int, mpName, mskDateTimeMsk, stockDays } from '@/lib/format.ts';
import { enumParam, type SearchParams } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';

export const metadata: Metadata = { title: 'Остатки' };

function href(mp: string, low: boolean, show?: number): string {
  const q = new URLSearchParams();
  if (mp !== 'all') q.set('marketplace', mp);
  if (low) q.set('low_only', 'true');
  if (show) q.set('show', String(show));
  const s = q.toString();
  return `/stocks${s ? `?${s}` : ''}`;
}

export default async function StocksPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireAllowed();
  const sp = await searchParams;
  const mp = (ONLY_MARKETPLACE ? undefined : enumParam(sp, 'marketplace', MARKETPLACES)) ?? 'all';
  const low = enumParam(sp, 'low_only', ['true', 'false'] as const) === 'true';
  const shown = shownOf(sp);
  let res: Awaited<ReturnType<typeof loadStocks>>;
  try {
    res = await loadStocks({ marketplace: mp, low_only: low }, shown);
  } catch {
    return <ErrorNotice />;
  }
  const d = res.data;
  return (
    <>
      <div className="page-head">
        <h1>
          Остатки
          <Hint text={`Спрос – средние заказы в день за ${day(d.demand_window.from)} – ${day(d.demand_window.to)}; «мало» – меньше 14 дней.`} />
        </h1>
      </div>
      {/* Instead of the common «Обновлено» line (globals.css): that one is the time of the orders. */}
      {d.totals.length > 0 ? (
        <div className="fresh stock-fresh" aria-label="Свежесть остатков">
          <span>Остатки обновлены:</span>
          {d.totals.map((t) => (
            <span key={t.marketplace} className="nowrap">
              {mpName(t.marketplace)} <b>{mskDateTimeMsk(t.snapshot_at)}</b>
            </span>
          ))}
        </div>
      ) : null}
      <div className="controls">
        <div className="control-row">
          {ONLY_MARKETPLACE ? null : (
            <div className="seg" role="group" aria-label="Маркетплейс">
              {(['all', ...MARKETPLACES] as const).map((m) => (
                <Link key={m} href={href(m, low)} aria-current={mp === m ? 'true' : undefined} prefetch={false} data-haptic="selection">
                  {m === 'all' ? 'Все' : mpName(m)}
                </Link>
              ))}
            </div>
          )}
          <div className="seg" role="group" aria-label="Фильтр">
            <Link href={href(mp, false)} aria-current={!low ? 'true' : undefined} prefetch={false} data-haptic="selection">
              Все товары
            </Link>
            <Link href={href(mp, true)} aria-current={low ? 'true' : undefined} prefetch={false} data-haptic="selection">
              Мало или нет
            </Link>
          </div>
        </div>
      </div>
      <div className="tiles">
        {d.totals.map((t) => (
          <Tile
            key={t.marketplace}
            label={`${mpName(t.marketplace)}: доступно, шт`}
            value={int(t.available)}
            note={`товаров ${int(t.products)} · мало ${int(t.low)} · нет при спросе ${int(t.out_of_stock_with_demand)}`}
          />
        ))}
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th className="text">Товар</th>
              <th className="tag">Склад</th>
              <th>Доступно</th>
              <th>К покупателю</th>
              <th>От покупателя</th>
              <th>Заказов в день</th>
              <th>Хватит на, дн.</th>
              <th className="tag">Отметка</th>
            </tr>
          </thead>
          <tbody>
            {d.items.length === 0 ? (
              <tr>
                <td className="text head" colSpan={8}>
                  Нет товаров.
                </td>
              </tr>
            ) : null}
            {d.items.flatMap((r) => {
              const mark = r.out_of_stock_with_demand ? (
                <span className="badge bad">нет при спросе</span>
              ) : r.low ? (
                <span className="badge warn">мало</span>
              ) : null;
              const rows = [
                <tr key={r.product_id}>
                  <td className="text head">
                    <Link href={`/products/${r.product_id}`} prefetch={false} data-haptic="selection">
                      {r.title ?? `Товар ${r.product_id}`}
                    </Link>
                    <div className="muted small">
                      <MpBadge marketplace={r.marketplace} /> {r.offer_id ?? '–'} · {day(r.snapshot_date)}
                    </div>
                  </td>
                  <td className="tag rest">Все склады</td>
                  <td data-label="Доступно">{int(r.available)}</td>
                  <td data-label="К покупателю">{int(r.in_way_to_client)}</td>
                  <td data-label="От покупателя" className="rest">{int(r.in_way_from_client)}</td>
                  <td data-label="Заказов в день">{dec1(r.avg_daily_orders_14d)}</td>
                  <td data-label="Хватит на, дн.">{stockDays(r.days_of_stock)}</td>
                  <td className="tag mark">{mark}</td>
                </tr>,
              ];
              for (const w of r.warehouses) {
                rows.push(
                  <tr key={`${r.product_id}-${w.seller_warehouse}-${w.warehouse}`} className="sub-row rest">
                    <td className="text" />
                    <td className="tag muted"><WarehouseName w={w} /></td>
                    <td>{int(w.available)}</td>
                    <td>{int(w.in_way_to_client)}</td>
                    <td>{int(w.in_way_from_client)}</td>
                    <td />
                    <td />
                    <td />
                  </tr>,
                );
              }
              return rows;
            })}
          </tbody>
        </table>
      </div>
      <LoadMore href={shown < d.page.total && shown < MAX_SHOWN ? href(mp, low, shown + CHUNK) : null} shown={shown} total={d.page.total} />
    </>
  );
}
