import type { Metadata } from 'next';
import Link from 'next/link';

import { addDays, mskDate } from '@mpdash/queries';
import { ONLY_MARKETPLACE } from '@mpdash/queries/marketplaces';

import { CompareChip } from '@/components/compare-chip.tsx';
import { LoadMore } from '@/components/load-more.tsx';
import { Delta, ErrorNotice, PeriodHint } from '@/components/metric.tsx';
import { MpBadge, Thumb } from '@/components/product.tsx';
import { ProductActions } from '@/components/product-actions.tsx';
import { ProductFilters } from '@/components/product-filters.tsx';
import { CHUNK, MAX_SHOWN, shownOf } from '@/lib/chunks.ts';
import { loadPhotos, loadProducts } from '@/lib/data.ts';
import { stockDays, fin, int, pct, rub } from '@/lib/format.ts';
import { accrualsNote, historyNotes, marketsOf } from '@/lib/data-start.ts';
import { enumParam, parsePeriod, periodQuery, type SearchParams, textParam } from '@/lib/params.ts';
import { DEFAULT_SORT, defaultOrder, sortParams } from '@/lib/product-sort.ts';
import { requireAllowed } from '@/lib/session.ts';
import { PARTIAL, unpricedNote } from '@/lib/unpriced-note.ts';
import { unlinkedNote } from '@/lib/unlinked-note.ts';
import { articlesOf } from '@/lib/articles.ts';

export const metadata: Metadata = { title: 'Товары' };

const SORTS = [
  'orders_sum', 'orders_qty', 'buyouts_sum', 'buyouts_qty', 'buyout_rate', 'ad_spend', 'drr', 'commission', 'logistics',
  'payout', 'cogs', 'margin', 'margin_pct', 'title', 'stock_available', 'days_of_stock',
] as const;
type Sort = (typeof SORTS)[number];

/** The numbers of a product card on a phone; the rest are on the product's screen. */
const CARD_KEYS: readonly Sort[] = ['orders_sum', 'orders_qty', 'drr', 'stock_available'];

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
  const sort: Sort = enumParam(sp, 'sort', SORTS) ?? DEFAULT_SORT;
  const order = enumParam(sp, 'order', ['asc', 'desc'] as const) ?? defaultOrder(sort);
  const shown = shownOf(sp);
  let res: Awaited<ReturnType<typeof loadProducts>>;
  let photos: Awaited<ReturnType<typeof loadPhotos>>;
  try {
    res = await loadProducts(state, { q, sort, order }, shown);
    photos = await loadPhotos(res.data.items.map((r) => r.id));
  } catch {
    return <ErrorNotice />;
  }
  const extra = { q, ...sortParams(sort, order) };
  const sortHref = (k: Sort) => {
    const nextOrder = sort === k ? (order === 'desc' ? 'asc' : 'desc') : defaultOrder(k);
    return `/products${periodQuery(state, { q, sort: k, order: nextOrder })}`;
  };
  const page = res.data.page;
  const cardQ = periodQuery(state);
  const period = res.period;
  // A search shows what it found: orders of other articles are not a part of it.
  const unlinked = q ? '' : unlinkedNote(res.data.unlinked);
  const notes = period ? historyNotes(res.data.history_from, marketsOf(state.marketplace), period.from, res.compare_period?.from ?? null) : [];
  if (res.data.items.some((r) => r.buyouts_incomplete)) notes.push(accrualsNote(res.data.accruals_loaded));
  // Always four numbers: the sorted one takes the last place when it is not among them.
  const onCard = new Set<Sort>(sort === 'title' || CARD_KEYS.includes(sort) ? CARD_KEYS : [...CARD_KEYS.slice(0, 3), sort]);
  const cell = (key: Sort) => ({ 'data-label': COLUMNS.find((c) => c.key === key)?.label, className: onCard.has(key) ? undefined : 'rest' });
  const today = mskDate(new Date());
  // The days on the screen; without them the default 30 days ending yesterday.
  const range = period ? { from: period.from, to: period.to } : { from: addDays(today, -30), to: addDays(today, -1) };

  return (
    <>
      <div className="page-head">
        <div className="f-title">
          <h1>
            Товары
            <PeriodHint env={res} about="Суммы заказов – по предельной цене, выкупы – по цене покупателя." />
          </h1>
          <CompareChip href={`/products${periodQuery({ ...state, compare: !state.compare }, extra)}`} on={state.compare} />
        </div>
      </div>
      <ProductFilters
        state={state}
        q={q}
        sort={sort}
        order={order}
        fields={COLUMNS.map((c) => ({ key: c.key, label: c.key === 'title' ? 'Название' : c.label }))}
        range={range}
        today={today}
      />
      {error ? <p className="notice">{error}</p> : null}
      {q || notes.length > 0 || unlinked ? (
        <div className="f-notes">
          {q ? (
            <Link href={`/products${periodQuery(state)}`} prefetch={false} className="small f-reset">
              Сбросить
            </Link>
          ) : null}
          {notes.map((n) => (
            <p key={n} className="small data-note">
              {n}
            </p>
          ))}
          {unlinked ? <p className="small muted">{unlinked}</p> : null}
        </div>
      ) : null}
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Товары">
        <table className="by-parts">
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
                <td className="text head" colSpan={COLUMNS.length + 1}>
                  Ничего не найдено.
                </td>
              </tr>
            ) : null}
            {res.data.items.map((r) => {
              const orders = unpricedNote(r.metrics.orders_unpriced_qty, r.metrics.orders_qty);
              const buyouts = r.buyouts_incomplete ? PARTIAL : unpricedNote(r.metrics.buyouts_unpriced_qty, r.metrics.buyouts_qty, 'buyouts');
              // Unknown buyouts: the other figures over them say it too.
              const unknown = r.buyouts_incomplete ? <div className="muted small">{PARTIAL}</div> : null;
              return (
              <tr key={r.id}>
                <td className="text head">
                  <div className="product-cell">
                    <Thumb url={photos.get(r.id)} />
                    <div>
                      <Link href={`/products/${r.id}${cardQ}`} prefetch={false} data-haptic="selection">
                        {r.title ?? `Товар ${r.external_id}`}
                      </Link>
                      <div className="muted small">
                        <MpBadge marketplace={r.marketplace} />
                        {r.is_archived ? ' · в архиве' : ''}
                        {/* «Not paired between the marketplaces»: with one there is nothing to pair. */}
                        {r.item_id === null && !ONLY_MARKETPLACE ? ' · без связки' : ''}
                      </div>
                      <ProductActions articles={articlesOf(r)} url={r.public_url} marketplace={r.marketplace} />
                    </div>
                  </div>
                </td>
                <td {...cell('orders_sum')}>
                  {rub(r.metrics.orders_sum)}
                  {orders ? <div className="muted small">{orders}</div> : null}
                </td>
                <td {...cell('orders_qty')}>{int(r.metrics.orders_qty)}</td>
                <td {...cell('buyouts_sum')}>
                  {rub(r.metrics.buyouts_sum)}
                  {buyouts ? <div className="muted small">{buyouts}</div> : null}
                </td>
                <td {...cell('buyouts_qty')}>
                  {int(r.metrics.buyouts_qty)}
                  {unknown}
                </td>
                <td {...cell('buyout_rate')}>
                  {pct(r.metrics.buyout_rate)}
                  {unknown}
                </td>
                <td {...cell('ad_spend')}>{rub(r.metrics.ad_spend)}</td>
                <td {...cell('drr')}>
                  {pct(r.metrics.drr)}
                  {r.metrics.drr === null && orders === PARTIAL ? <div className="muted small">{orders}</div> : null}
                </td>
                <td {...cell('commission')}>{fin(r.metrics.commission, r.finance_incomplete)}</td>
                <td {...cell('logistics')}>{fin(r.metrics.logistics, r.finance_incomplete)}</td>
                <td {...cell('payout')}>{fin(r.metrics.payout, r.finance_incomplete)}</td>
                <td {...cell('cogs')}>
                  {rub(r.metrics.cogs)}
                  {unknown}
                </td>
                {/* No margin over a payout the marketplace has not sent. */}
                <td {...cell('margin')}>{r.metrics.payout === null ? fin(null, r.finance_incomplete) : rub(r.metrics.margin)}</td>
                <td {...cell('margin_pct')}>
                  {r.metrics.payout === null ? fin(null, r.finance_incomplete) : pct(r.metrics.margin_pct)}
                  {r.metrics.payout !== null && r.metrics.margin_pct === null && buyouts === PARTIAL ? <div className="muted small">{buyouts}</div> : null}
                </td>
                <td {...cell('stock_available')}>{int(r.stock_available)}</td>
                <td {...cell('days_of_stock')}>{stockDays(r.days_of_stock)}</td>
                {state.compare ? (
                  <td className="rest" data-label="Заказы, изм.">
                    <Delta change={r.change?.orders_sum ?? null} />
                  </td>
                ) : null}
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <LoadMore
        href={shown < page.total && shown < MAX_SHOWN ? `/products${periodQuery(state, { ...extra, show: String(shown + CHUNK) })}` : null}
        shown={shown}
        total={page.total}
      />
    </>
  );
}
