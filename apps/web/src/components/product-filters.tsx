'use client';

// Filters of «Товары»: the period as one segmented
// switch, the marketplace inside the search bar, sorting behind an icon, own dates in a sheet.
// Every state is a URL with the same parameters as before: the periods are links and the search
// is a GET form.
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import { ONLY_MARKETPLACE } from '@mpdash/queries/marketplaces';

import type { PeriodState } from '@/lib/params.ts';
import { MARKETPLACES, periodQuery } from '@/lib/period-query.ts';
import { type SortOrder, sortParams } from '@/lib/product-sort.ts';

import { PeriodButtons } from './period-buttons.tsx';
import { type FilterDraft, ProductFilterSheet, type SortField } from './product-filter-sheet.tsx';

export function ProductFilters({
  state,
  q,
  sort,
  order,
  fields,
  range,
  today,
}: {
  state: PeriodState;
  q: string | undefined;
  sort: string;
  order: SortOrder;
  fields: SortField[];
  /** The days on the screen: the wheel of own dates starts from them. */
  range: { from: string; to: string };
  today: string;
}) {
  const router = useRouter();
  /** The period the sheet opens with, null while it is closed. */
  const [sheet, setSheet] = useState<PeriodState['period'] | null>(null);
  const extra = { q, ...sortParams(sort, order) };
  const href = (s: PeriodState): string => `/products${periodQuery(s, extra)}`;
  const market = MARKETPLACES.find((m) => m.mp === state.marketplace)?.label;
  const sortLabel = fields.find((f) => f.key === sort)?.label;

  // Another list under an open sheet (a step back of the browser): its choices are stale.
  const address = href(state);
  useEffect(() => setSheet(null), [address]);

  const periodOf = (d: FilterDraft): PeriodState => ({
    period: d.period,
    compare: state.compare,
    marketplace: d.marketplace,
    ...(d.period === 'custom' ? { from: d.from, to: d.to } : {}),
  });
  const target = (d: FilterDraft): string => `/products${periodQuery(periodOf(d), { q, ...sortParams(d.sort, d.order) })}`;

  /** Only with a change: the sheet closes by itself otherwise. */
  const apply = (d: FilterDraft): void => {
    // Another period or marketplace is a step inside the cabinet, so Telegram's «back» knows
    // it; another sorting of the same list takes its place.
    if (periodQuery(periodOf(d)) !== periodQuery(state)) router.push(target(d));
    else router.replace(target(d), { scroll: false });
  };

  return (
    <div className="f">
      <PeriodButtons state={state} href={href} onDates={() => setSheet('custom')} />
      <div className="f-row">
        <form method="get" action="/products" className="f-box f-group" role="search">
          {Object.entries({ ...Object.fromEntries(new URLSearchParams(periodQuery(state).slice(1))), sort: extra.sort, order: extra.order }).map(([k, v]) =>
            v ? <input key={k} type="hidden" name={k} value={v} /> : null,
          )}
          {ONLY_MARKETPLACE ? null : (
            <span className="f-select">
              <span aria-hidden="true">{market}</span>
              <svg className="f-icon sm" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M8 9l4-4 4 4 M8 15l4 4 4-4" />
              </svg>
              {/* The phone's own picker, laid over the label; it has no name, the form sends the hidden field. */}
              <select
                key={state.marketplace}
                aria-label="Маркетплейс"
                defaultValue={state.marketplace}
                data-haptic="selection"
                onChange={(e) => {
                  const next = MARKETPLACES.find((m) => m.mp === e.target.value);
                  if (next) router.push(href({ ...state, marketplace: next.mp }));
                }}
              >
                {MARKETPLACES.map((m) => (
                  <option key={m.mp} value={m.mp}>
                    {m.label}
                  </option>
                ))}
              </select>
            </span>
          )}
          <input key={q ?? ''} type="search" name="q" aria-label="Поиск" defaultValue={q} placeholder="Название, артикул или ID" maxLength={100} enterKeyHint="search" />
          {/* No button on the screen: the keyboard's key sends the form; kept for screen readers. */}
          <button type="submit" className="sr-only" tabIndex={-1}>
            Найти
          </button>
        </form>
        <button
          type="button"
          className="f-box f-btn square f-sort"
          aria-label={`Сортировка: ${sortLabel}, ${order === 'asc' ? 'по возрастанию' : 'по убыванию'}`}
          aria-haspopup="dialog"
          data-haptic="selection"
          onClick={() => setSheet(state.period)}
        >
          <svg className="f-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M7 4v16 M3.5 16.5L7 20l3.5-3.5 M17 20V4 M13.5 7.5L17 4l3.5 3.5" />
          </svg>
        </button>
      </div>
      {sheet !== null ? (
        <ProductFilterSheet
          initial={{ period: sheet, from: range.from, to: range.to, marketplace: state.marketplace, sort, order }}
          fields={fields}
          today={today}
          unchanged={(d) => target(d) === address}
          onApply={apply}
          onClose={() => setSheet(null)}
        />
      ) : null}
    </div>
  );
}
