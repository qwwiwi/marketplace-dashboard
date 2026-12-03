'use client';

// The sheet of filters of «Товары»:
// period with own dates, marketplace and sorting. Nothing changes until «Показать»; a tap
// outside, the cross and Escape leave the list as it was. A native modal <dialog>: the page
// under it is inert and the focus returns to the button that opened it.
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { ONLY_MARKETPLACE } from '@mpdash/queries/marketplaces';

import { day } from '@/lib/format.ts';
import type { PeriodState } from '@/lib/params.ts';
import { DEFAULT_PERIOD, MARKETPLACES, PICKER_PERIODS, pickerActive } from '@/lib/period-query.ts';
import { DEFAULT_SORT, defaultOrder, type SortOrder } from '@/lib/product-sort.ts';

import { DateWheel } from './date-wheel.tsx';

export interface FilterDraft {
  period: PeriodState['period'];
  /** Own dates, used with period=custom. */
  from: string;
  to: string;
  marketplace: PeriodState['marketplace'];
  sort: string;
  order: SortOrder;
}

export interface SortField {
  key: string;
  label: string;
}

function Icon({ d, small = false }: { d: string; small?: boolean }) {
  return (
    <svg className={small ? 'f-icon sm' : 'f-icon'} viewBox="0 0 24 24" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export function ProductFilterSheet({
  initial,
  fields,
  showMarketplace = true,
  today,
  unchanged,
  onApply,
  onClose,
}: {
  initial: FilterDraft;
  fields: SortField[];
  showMarketplace?: boolean;
  today: string;
  /** The draft leads to the list that is already on the screen. */
  unchanged: (draft: FilterDraft) => boolean;
  onApply: (draft: FilterDraft) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const pressedOutside = useRef(false);
  const [draft, setDraft] = useState(initial);
  const [bound, setBound] = useState<'from' | 'to'>('from');
  const change = (part: Partial<FilterDraft>): void => setDraft((d) => ({ ...d, ...part }));

  // Before the passive effects: the wheel inside scrolls only in an open dialog.
  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  useEffect(() => {
    // The chosen field is in sight, one row above it shows that the list scrolls.
    const chosen = list.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    if (list.current && chosen) list.current.scrollTop = chosen.offsetTop - chosen.offsetHeight;
  }, []);

  const close = (): void => dialog.current?.close();
  const same = unchanged(draft);
  // A form: its submit tells the list under the sheet that the user chose another one
  // (components/load-more stops loading the old one). With nothing changed «Показать» only
  // closes the sheet: a submit would leave the same list without its loading on scroll.
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    close();
    onApply(draft);
  };

  return (
    <dialog
      ref={dialog}
      className="filter-sheet"
      aria-label="Фильтры"
      onClose={onClose}
      // The dialog has no padding: a click on itself is a click on the dimmed page around it,
      // unless the press began inside the sheet.
      onPointerDown={(e) => {
        pressedOutside.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedOutside.current && e.target === e.currentTarget) close();
      }}
    >
      <form className="sheet-body" onSubmit={submit}>
        <span className="grab" aria-hidden="true" />
        <div className="bar">
          <button
            type="button"
            className="text-btn"
            data-haptic="selection"
            onClick={() => change({ period: DEFAULT_PERIOD, marketplace: 'all', sort: DEFAULT_SORT, order: defaultOrder(DEFAULT_SORT) })}
          >
            Сбросить
          </button>
          <h2>Фильтры</h2>
          <button type="button" className="round" aria-label="Закрыть" data-haptic="selection" onClick={close}>
            <Icon d="M6 6l12 12 M18 6L6 18" />
          </button>
        </div>
        <div className="ios-seg" role="group" aria-label="Период">
          {PICKER_PERIODS.map((k) => (
            <button key={k.kind} type="button" aria-pressed={pickerActive(draft.period, k.kind)} data-haptic="selection" onClick={() => change({ period: k.kind })}>
              {k.label}
            </button>
          ))}
          <button type="button" aria-pressed={draft.period === 'custom'} data-haptic="selection" onClick={() => change({ period: 'custom' })}>
            Даты
          </button>
        </div>
        {draft.period === 'custom' ? (
          <div className="dates-box">
            <div className="ios-seg" role="group" aria-label="Граница периода">
              {(['from', 'to'] as const).map((b) => (
                <button key={b} type="button" aria-pressed={bound === b} data-haptic="selection" onClick={() => setBound(b)}>
                  {b === 'from' ? 'с' : 'по'} {day(draft[b])}
                </button>
              ))}
            </div>
            <DateWheel key={bound} value={draft[bound]} today={today} onChange={(iso) => change({ [bound]: iso })} />
          </div>
        ) : null}
        {!showMarketplace || ONLY_MARKETPLACE ? null : (
          <div>
            <span className="group-label">Маркетплейс</span>
            <div className="chips" role="radiogroup" aria-label="Маркетплейс">
              {MARKETPLACES.map((m) => (
                <button key={m.mp} type="button" className="chip" role="radio" aria-checked={draft.marketplace === m.mp} data-haptic="selection" onClick={() => change({ marketplace: m.mp })}>
                  {m.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {fields.length > 0 ? <div>
          <div className="sort-head">
            <span className="group-label">Сортировка · {fields.length} полей</span>
            <button type="button" className="text-btn" data-haptic="selection" onClick={() => change({ order: draft.order === 'asc' ? 'desc' : 'asc' })}>
              <Icon small d={draft.order === 'asc' ? 'M12 20V4 M6 10l6-6 6 6' : 'M12 4v16 M6 14l6 6 6-6'} />
              {draft.order === 'asc' ? 'По возрастанию' : 'По убыванию'}
            </button>
          </div>
          <div ref={list} className="sort-list" role="radiogroup" aria-label="Поле сортировки">
            {fields.map((f) => (
              <button
                key={f.key}
                type="button"
                role="radio"
                aria-checked={draft.sort === f.key}
                data-haptic="selection"
                onClick={() => {
                  if (draft.sort !== f.key) change({ sort: f.key, order: defaultOrder(f.key) });
                }}
              >
                {f.label}
                {draft.sort === f.key ? <Icon d="M5 12.5l4.5 4.5L19 7.5" /> : null}
              </button>
            ))}
          </div>
        </div> : null}
        <button type={same ? 'button' : 'submit'} className="btn cta" data-haptic="selection" onClick={same ? close : undefined}>
          Показать
        </button>
      </form>
    </dialog>
  );
}
