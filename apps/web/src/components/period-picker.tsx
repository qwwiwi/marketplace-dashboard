'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { ONLY_MARKETPLACE } from '@mpdash/queries/marketplaces';

import type { PeriodState } from '@/lib/params.ts';
import { MARKETPLACES, periodQuery } from '@/lib/period-query.ts';
import { DEFAULT_SORT, defaultOrder } from '@/lib/product-sort.ts';

import { CompareChip } from './compare-chip.tsx';
import { LinkPending } from './link-pending.tsx';
import { PeriodButtons } from './period-buttons.tsx';
import { ProductFilterSheet, type FilterDraft } from './product-filter-sheet.tsx';

export function PeriodPicker({ path, state, range, today, extra = {}, showMarketplace = true }: {
  path: string;
  state: PeriodState;
  range: { from: string; to: string } | null;
  today: string;
  extra?: Record<string, string | undefined>;
  showMarketplace?: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const href = (s: PeriodState) => path + periodQuery(s, extra);
  const target = (d: FilterDraft) => href({ ...state, period: d.period, from: d.from, to: d.to });
  return (
    <div className="f">
      <PeriodButtons state={state} href={href} onDates={() => setOpen(true)} />
      <div className="control-row">
        {showMarketplace && !ONLY_MARKETPLACE ? (
          <div className="seg" role="group" aria-label="Маркетплейс">
            {MARKETPLACES.map((m) => (
              <Link key={m.mp} href={href({ ...state, marketplace: m.mp })} aria-current={state.marketplace === m.mp ? 'true' : undefined} prefetch={false} data-haptic="selection">
                {m.label}
                <LinkPending />
              </Link>
            ))}
          </div>
        ) : null}
        <CompareChip href={href({ ...state, compare: !state.compare })} on={state.compare} />
      </div>
      {open ? (
        <ProductFilterSheet
          initial={{ period: 'custom', from: range?.from ?? today, to: range?.to ?? today, marketplace: state.marketplace, sort: DEFAULT_SORT, order: defaultOrder(DEFAULT_SORT) }}
          fields={[]}
          showMarketplace={false}
          today={today}
          unchanged={(draft) => target(draft) === href(state)}
          onApply={(draft) => router.push(target(draft))}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}
