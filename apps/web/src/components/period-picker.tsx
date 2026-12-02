import Link from 'next/link';

import { periodQuery, type PeriodState } from '@/lib/params.ts';

import { LinkPending } from './link-pending.tsx';

const KINDS = [
  { kind: 'day', label: 'Вчера' },
  { kind: 'today', label: 'Сегодня' },
  { kind: 'week', label: 'Неделя' },
  { kind: 'month', label: '30 дней' },
] as const;

const MPS = [
  { mp: 'all', label: 'Все' },
  { mp: 'wb', label: 'WB' },
  { mp: 'ozon', label: 'Ozon' },
] as const;

/**
 * Period, comparison and marketplace filter as plain links and a GET form – works without
 * JavaScript, every state is a shareable URL with the same parameters as REST (5.3).
 */
export function PeriodPicker({
  path,
  state,
  extra = {},
  showCompare = true,
  showMarketplace = true,
}: {
  path: string;
  state: PeriodState;
  extra?: Record<string, string | undefined>;
  showCompare?: boolean;
  showMarketplace?: boolean;
}) {
  const href = (s: PeriodState) => `${path}${periodQuery(s, extra)}`;
  return (
    <div className="controls">
      <div className="control-row">
        <div className="seg" role="group" aria-label="Период">
          {KINDS.map((k) => (
            <Link
              key={k.kind}
              href={href({ period: k.kind, compare: state.compare, marketplace: state.marketplace })}
              aria-current={state.period === k.kind ? 'true' : undefined}
              prefetch={false}
              data-haptic="selection"
            >
              {k.label}
              <LinkPending />
            </Link>
          ))}
        </div>
        {showMarketplace ? (
          <div className="seg" role="group" aria-label="Маркетплейс">
            {MPS.map((m) => (
              <Link key={m.mp} href={href({ ...state, marketplace: m.mp })} aria-current={state.marketplace === m.mp ? 'true' : undefined} prefetch={false} data-haptic="selection">
                {m.label}
                <LinkPending />
              </Link>
            ))}
          </div>
        ) : null}
        {showCompare ? (
          <div className="seg" role="group" aria-label="Сравнение">
            <Link href={href({ ...state, compare: true })} aria-current={state.compare ? 'true' : undefined} prefetch={false} data-haptic="selection">
              Сравнивать
              <LinkPending />
            </Link>
            <Link href={href({ ...state, compare: false })} aria-current={!state.compare ? 'true' : undefined} prefetch={false} data-haptic="selection">
              Без сравнения
              <LinkPending />
            </Link>
          </div>
        ) : null}
      </div>
      <form method="get" action={path} className="range" aria-label="Произвольный период">
        <input type="hidden" name="period" value="custom" />
        {state.marketplace !== 'all' ? <input type="hidden" name="marketplace" value={state.marketplace} /> : null}
        {!state.compare ? <input type="hidden" name="compare" value="false" /> : null}
        {Object.entries(extra).map(([k, v]) => (v ? <input key={k} type="hidden" name={k} value={v} /> : null))}
        <label>
          с
          <input type="date" name="from" defaultValue={state.period === 'custom' ? state.from : undefined} min="2000-01-01" max="2099-12-31" required />
        </label>
        <label>
          по
          <input type="date" name="to" defaultValue={state.period === 'custom' ? state.to : undefined} min="2000-01-01" max="2099-12-31" required />
        </label>
        <button type="submit" className="btn secondary" data-haptic="selection">
          Показать
        </button>
      </form>
    </div>
  );
}
