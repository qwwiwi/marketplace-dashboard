import type { Metadata } from 'next';
import Link from 'next/link';

import { Delta, ErrorNotice, PeriodCaption } from '@/components/metric.tsx';
import { PeriodPicker } from '@/components/period-picker.tsx';
import { loadProducts } from '@/lib/data.ts';
import { dec1, int, mpName, pct, rub } from '@/lib/format.ts';
import { enumParam, intParamOf, parsePeriod, periodQuery, type SearchParams, textParam } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';

export const metadata: Metadata = { title: 'Товары' };

const PAGE = 50;
const SORTS = [
  'orders_sum', 'orders_qty', 'buyouts_sum', 'buyouts_qty', 'buyout_rate', 'ad_spend', 'drr', 'commission', 'logistics',
  'payout', 'cogs', 'margin', 'margin_pct', 'title', 'stock_available', 'days_of_stock',
] as const;
type Sort = (typeof SORTS)[number];

const COLUMNS: { key: Sort; label: string; cls?: string }[] = [
  { key: 'title', label: 'Товар', cls: 'text' },
  { key: 'orders_sum', label: 'Заказы, ₽' },
  { key: 'orders_qty', label: 'Заказы, шт' },
  { key: 'buyouts_sum', label: 'Выкупы, ₽' },
  { key: 'buyouts_qty', label: 'Выкупы, шт' },
  { key: 'buyout_rate', label: 'Выкуп' },
  { key: 'ad_spend', label: 'Реклама' },
  { key: 'drr', label: 'ДРР' },
  { key: 'commission', label: 'Комиссия' },
  { key: 'logistics', label: 'Логистика' },
  { key: 'payout', label: 'К перечислению' },
  { key: 'cogs', label: 'Себестоимость' },
  { key: 'margin', label: 'Маржа' },
  { key: 'margin_pct', label: 'Маржа, %' },
  { key: 'stock_available', label: 'Остаток' },
  { key: 'days_of_stock', label: 'Дней до нуля' },
];

export default async function ProductsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireAllowed();
  const sp = await searchParams;
  const { state, error } = parsePeriod(sp);
  const q = textParam(sp, 'q');
  const sort: Sort = enumParam(sp, 'sort', SORTS) ?? 'orders_sum';
  const order = enumParam(sp, 'order', ['asc', 'desc'] as const) ?? (sort === 'title' ? 'asc' : 'desc');
  const offset = intParamOf(sp, 'offset', 0, 1_000_000) ?? 0;
  let res: Awaited<ReturnType<typeof loadProducts>>;
  try {
    res = await loadProducts(state, { q, sort, order, limit: PAGE, offset });
  } catch {
    return <ErrorNotice />;
  }
  const extra = { q, sort: sort === 'orders_sum' ? undefined : sort, order: order === 'desc' && sort !== 'title' ? undefined : order };
  const sortHref = (k: Sort) => {
    const nextOrder = sort === k ? (order === 'desc' ? 'asc' : 'desc') : k === 'title' ? 'asc' : 'desc';
    return `/products${periodQuery(state, { q, sort: k, order: nextOrder })}`;
  };
  const page = res.data.page;
  const cardQ = periodQuery(state);

  return (
    <>
      <div className="page-head">
        <h1>Товары</h1>
        <PeriodCaption env={res} />
      </div>
      <PeriodPicker path="/products" state={state} extra={extra} />
      {error ? <p className="notice">{error}</p> : null}
      <form method="get" action="/products" className="range" role="search">
        {Object.entries({ ...Object.fromEntries(new URLSearchParams(periodQuery(state).slice(1))), sort: extra.sort, order: extra.order }).map(([k, v]) =>
          v ? <input key={k} type="hidden" name={k} value={v} /> : null,
        )}
        <label className="field">
          <span className="sr-only">Поиск</span>
          <input type="search" name="q" defaultValue={q} placeholder="Название, артикул или ID" maxLength={100} />
        </label>
        <button type="submit" className="btn secondary">
          Найти
        </button>
        {q ? (
          <Link href={`/products${periodQuery(state)}`} prefetch={false} className="small">
            Сбросить
          </Link>
        ) : null}
      </form>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {COLUMNS.map((c) => (
                <th key={c.key} className={c.cls} aria-sort={sort === c.key ? (order === 'asc' ? 'ascending' : 'descending') : undefined}>
                  <Link href={sortHref(c.key)} prefetch={false}>
                    {c.label}
                    {sort === c.key ? (order === 'asc' ? ' ↑' : ' ↓') : ''}
                  </Link>
                </th>
              ))}
              {state.compare ? <th>Заказы, изм.</th> : null}
            </tr>
          </thead>
          <tbody>
            {res.data.items.length === 0 ? (
              <tr>
                <td className="text" colSpan={COLUMNS.length + 1}>
                  Ничего не найдено.
                </td>
              </tr>
            ) : null}
            {res.data.items.map((r) => (
              <tr key={r.id}>
                <td className="text">
                  <Link href={`/products/${r.id}${cardQ}`} prefetch={false} data-haptic="selection">
                    {r.title ?? `Товар ${r.external_id}`}
                  </Link>
                  <div className="muted small">
                    {mpName(r.marketplace)} · {r.offer_id ?? r.external_id}
                    {r.is_archived ? ' · в архиве' : ''}
                    {r.item_id === null ? ' · без связки' : ''}
                  </div>
                </td>
                <td>{rub(r.metrics.orders_sum)}</td>
                <td>{int(r.metrics.orders_qty)}</td>
                <td>{rub(r.metrics.buyouts_sum)}</td>
                <td>{int(r.metrics.buyouts_qty)}</td>
                <td>{pct(r.metrics.buyout_rate)}</td>
                <td>{rub(r.metrics.ad_spend)}</td>
                <td>{pct(r.metrics.drr)}</td>
                <td>{rub(r.metrics.commission)}</td>
                <td>{rub(r.metrics.logistics)}</td>
                <td>{rub(r.metrics.payout)}</td>
                <td>{rub(r.metrics.cogs)}</td>
                <td>{rub(r.metrics.margin)}</td>
                <td>{pct(r.metrics.margin_pct)}</td>
                <td>{int(r.stock_available)}</td>
                <td>{dec1(r.days_of_stock)}</td>
                {state.compare ? (
                  <td>
                    <Delta change={r.change?.orders_sum ?? null} />
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pager">
        <span className="muted">
          {page.total === 0 ? '0' : `${page.offset + 1}–${Math.min(page.offset + page.limit, page.total)}`} из {page.total}
        </span>
        {page.offset > 0 ? (
          <Link className="btn secondary" prefetch={false} href={`/products${periodQuery(state, { ...extra, offset: String(Math.max(0, page.offset - PAGE)) })}`}>
            Назад
          </Link>
        ) : null}
        {page.offset + page.limit < page.total ? (
          <Link className="btn secondary" prefetch={false} href={`/products${periodQuery(state, { ...extra, offset: String(page.offset + PAGE) })}`}>
            Дальше
          </Link>
        ) : null}
      </div>
    </>
  );
}
