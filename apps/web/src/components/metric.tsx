import type { Envelope } from '@mpdash/queries';

import { day, DASH, mskTime, signedPct } from '@/lib/format.ts';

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
  higherIsBetter = true,
  note,
}: {
  label: string;
  value: string;
  change?: ChangeValue | null;
  previous?: string | null;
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
        </span>
      ) : null}
      {note ? <span className="tile-delta">{note}</span> : null}
    </div>
  );
}

/** "20.11.2026 – 26.11.2026 · сравнение с 13.11.2026 – 19.11.2026"; today with "данные на ЧЧ:ММ". */
export function PeriodCaption({ env }: { env: Pick<Envelope<unknown>, 'period' | 'compare_period' | 'data_fresh_at'> }) {
  const p = env.period;
  if (!p) return null;
  const range = p.from === p.to ? day(p.from) : `${day(p.from)} – ${day(p.to)}`;
  const cmp = env.compare_period;
  return (
    <span className="sub">
      {p.partial ? `Сегодня, ${day(p.from)} – неполный день, данные на ${mskTime(env.data_fresh_at ?? p.as_of)} МСК` : range}
      {cmp
        ? cmp.until
          ? ` · сравнение со вчера до ${mskTime(cmp.until)} МСК (только заказы)`
          : ` · сравнение с ${cmp.from === cmp.to ? day(cmp.from) : `${day(cmp.from)} – ${day(cmp.to)}`}`
        : ''}
    </span>
  );
}

export function ErrorNotice({ text }: { text?: string }) {
  return <p className="notice error">{text ?? 'Не удалось загрузить данные. Обновите страницу позже.'}</p>;
}
