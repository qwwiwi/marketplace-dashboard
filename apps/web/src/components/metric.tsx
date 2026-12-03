import type { Envelope } from '@mpdash/queries';

import { day, DASH, mskTime, signedPct } from '@/lib/format.ts';

import { Hint } from './hint.tsx';

export interface ChangeValue {
  abs: number | null;
  pct: number | null;
}

/**
 * Relative change with a sign; colored by meaning (higher is better or worse), the sign and
 * the text carry it too, never the color alone.
 */
export function Delta({ change, higherIsBetter = true }: { change: ChangeValue | null | undefined; higherIsBetter?: boolean }) {
  if (!change || change.pct === null) return <span>{DASH}</span>;
  const good = change.pct === 0 ? null : (change.pct > 0) === higherIsBetter;
  return <span className={good === null ? undefined : good ? 'up' : 'down'}>{signedPct(change.pct)}</span>;
}

export function Tile({
  label,
  value,
  change,
  previous,
  previousNote,
  higherIsBetter = true,
  note,
}: {
  label: string;
  value: string;
  change?: ChangeValue | null;
  previous?: string | null;
  /** What is missing in the previous value: it is judged on its own data, not on this period's. */
  previousNote?: string;
  higherIsBetter?: boolean;
  note?: string;
}) {
  return (
    <div className="tile">
      <span className="tile-label">{label}</span>
      <span className="tile-value">{value}</span>
      {change !== undefined ? (
        <span className="tile-delta">
          <Delta change={change} higherIsBetter={higherIsBetter} />
          {previous !== undefined && previous !== null ? <span className="nowrap">было {previous}</span> : null}
          {previousNote ? <span>прошлый период: {previousNote}</span> : null}
        </span>
      ) : null}
      {note ? <span className="tile-delta">{note}</span> : null}
    </div>
  );
}

type PeriodEnv = Pick<Envelope<unknown>, 'period' | 'compare_period' | 'data_fresh_at'>;

/** "20.11.2026 – 26.11.2026, сравнение с …"; today with "данные на ЧЧ:ММ МСК". */
export function periodText(env: PeriodEnv): string {
  const p = env.period;
  if (!p) return '';
  const range = p.from === p.to ? day(p.from) : `${day(p.from)} – ${day(p.to)}`;
  const cmp = env.compare_period;
  const current = p.partial
    ? `Сегодня, ${day(p.from)} – неполный день, данные на ${mskTime(env.data_fresh_at ?? p.as_of)} МСК.`
    : `Период (дни по МСК): ${range}.`;
  if (!cmp) return current;
  return cmp.until
    ? `${current} Сравнение со вчера до ${mskTime(cmp.until)} МСК (только заказы).`
    : `${current} Сравнение с ${cmp.from === cmp.to ? day(cmp.from) : `${day(cmp.from)} – ${day(cmp.to)}`}.`;
}

/** «?» next to a page title: the period and what the screen's numbers mean. */
export function PeriodHint({ env, about }: { env: PeriodEnv; about?: string }) {
  return <Hint text={[periodText(env), about].filter(Boolean).join(' ')} />;
}

export function ErrorNotice({ text }: { text?: string }) {
  return <p className="notice error">{text ?? 'Не удалось загрузить данные. Обновите страницу позже.'}</p>;
}
