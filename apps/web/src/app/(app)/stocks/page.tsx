import type { Metadata } from 'next';
import Link from 'next/link';

import { ErrorNotice, Tile } from '@/components/metric.tsx';
import { loadStocks } from '@/lib/data.ts';
import { day, dec1, int, mpName } from '@/lib/format.ts';
import { enumParam, intParamOf, type SearchParams } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';

export const metadata: Metadata = { title: 'Остатки' };

const PAGE = 100;

function href(mp: string, low: boolean, offset?: number): string {
  const q = new URLSearchParams();
  if (mp !== 'all') q.set('marketplace', mp);
  if (low) q.set('low_only', 'true');
  if (offset) q.set('offset', String(offset));
  const s = q.toString();
  return `/stocks${s ? `?${s}` : ''}`;
}

export default async function StocksPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireAllowed();
  const sp = await searchParams;
  const mp = enumParam(sp, 'marketplace', ['all', 'wb', 'ozon'] as const) ?? 'all';
  const low = enumParam(sp, 'low_only', ['true', 'false'] as const) === 'true';
  const offset = intParamOf(sp, 'offset', 0, 1_000_000) ?? 0;
  let res: Awaited<ReturnType<typeof loadStocks>>;
  try {
    res = await loadStocks({ marketplace: mp, low_only: low, limit: PAGE, offset });
  } catch {
    return <ErrorNotice />;
  }
  const d = res.data;
  return (
    <>
      <div className="page-head">
        <h1>Остатки</h1>
        <span className="sub">
          Спрос – средние заказы в день за {day(d.demand_window.from)} – {day(d.demand_window.to)}; «мало» – меньше 14 дней
        </span>
      </div>
      <div className="controls">
        <div className="control-row">
          <div className="seg" role="group" aria-label="Маркетплейс">
            {(['all', 'wb', 'ozon'] as const).map((m) => (
              <Link key={m} href={href(m, low)} aria-current={mp === m ? 'true' : undefined} prefetch={false} data-haptic="selection">
                {m === 'all' ? 'Все' : mpName(m)}
              </Link>
            ))}
          </div>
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
                <td className="text" colSpan={8}>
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
                  <td className="text">
                    <Link href={`/products/${r.product_id}`} prefetch={false} data-haptic="selection">
                      {r.title ?? `Товар ${r.product_id}`}
                    </Link>
                    <div className="muted small">
                      {mpName(r.marketplace)} · {r.offer_id ?? '–'} · {day(r.snapshot_date)}
                    </div>
                  </td>
                  <td className="tag">Все склады</td>
                  <td>{int(r.available)}</td>
                  <td>{int(r.in_way_to_client)}</td>
                  <td>{int(r.in_way_from_client)}</td>
                  <td>{dec1(r.avg_daily_orders_14d)}</td>
                  <td>{dec1(r.days_of_stock)}</td>
                  <td className="tag">{mark}</td>
                </tr>,
              ];
              for (const w of r.warehouses) {
                rows.push(
                  <tr key={`${r.product_id}-${w.warehouse}`} className="sub-row">
                    <td className="text" />
                    <td className="tag muted">{w.warehouse}</td>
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
      <div className="pager">
        <span className="muted">
          {d.page.total === 0 ? '0' : `${d.page.offset + 1}–${Math.min(d.page.offset + d.page.limit, d.page.total)}`} из {d.page.total}
        </span>
        {d.page.offset > 0 ? (
          <Link className="btn secondary" prefetch={false} href={href(mp, low, Math.max(0, d.page.offset - PAGE))}>
            Назад
          </Link>
        ) : null}
        {d.page.offset + d.page.limit < d.page.total ? (
          <Link className="btn secondary" prefetch={false} href={href(mp, low, d.page.offset + PAGE)}>
            Дальше
          </Link>
        ) : null}
      </div>
    </>
  );
}
