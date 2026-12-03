import Link from 'next/link';

import type { PeriodState } from '@/lib/params.ts';
import { PICKER_PERIODS, pickerActive } from '@/lib/period-query.ts';

import { LinkPending } from './link-pending.tsx';

export function PeriodButtons({ state, href, onDates }: {
  state: PeriodState;
  href: (state: PeriodState) => string;
  onDates: () => void;
}) {
  return (
    <div className="seg wide" role="group" aria-label="Период">
      {PICKER_PERIODS.map((k) => (
        <Link
          key={k.kind}
          href={href({ period: k.kind, compare: state.compare, marketplace: state.marketplace })}
          aria-current={pickerActive(state.period, k.kind) ? 'true' : undefined}
          prefetch={false}
          data-haptic="selection"
        >
          {k.label}
          <LinkPending />
        </Link>
      ))}
      <button type="button" aria-current={state.period === 'custom' ? 'true' : undefined} aria-haspopup="dialog" data-haptic="selection" onClick={onDates}>
        <svg className="f-icon sm" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 5.5h16V20H4z M4 10h16 M8.5 3v5 M15.5 3v5" />
        </svg>
        Даты
      </button>
    </div>
  );
}
