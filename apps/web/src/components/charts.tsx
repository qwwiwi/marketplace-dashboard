// Server-rendered SVG charts: no chart library, no client script. One y-axis per chart (two
// measures of different scale go to two charts), 2px lines, legend for two series, a hover
// readout per day (native SVG title over a full-height hit area) and a table view of the same
// numbers for anyone who cannot use the chart.
import { dayShort, day as dayLong } from '@/lib/format.ts';

export interface Series {
  label: string;
  values: (number | null)[];
}

const W = 720;
const H = 220;
const PAD = { top: 14, right: 16, bottom: 30, left: 76 };

/** Top of the axis: 4 equal steps, each step a round number (1, 2, 2.5, 5 × 10^n). */
function niceMax(v: number): number {
  if (v <= 0) return 1;
  const raw = v / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return 4 * m * p;
  return 40 * p;
}

function compact(v: number, unit: 'rub' | 'pct' | 'num'): string {
  if (unit === 'pct') return `${Math.round(v * 1000) / 10}%`;
  const a = Math.abs(v);
  const s = a >= 1_000_000 ? `${Math.round(v / 100_000) / 10} млн` : a >= 1_000 ? `${Math.round(v / 100) / 10} тыс` : `${Math.round(v)}`;
  return s.replace('.', ',');
}

function ticks(max: number): number[] {
  return [0, max / 4, max / 2, (3 * max) / 4, max];
}

function labelEvery(n: number): number {
  return n <= 8 ? 1 : n <= 16 ? 2 : n <= 40 ? 7 : Math.ceil(n / 6);
}

function TableView({ days, series, fmt }: { days: string[]; series: Series[]; fmt: (v: number | null) => string }) {
  return (
    <details className="table-view">
      <summary>Таблица</summary>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th className="tag">День</th>
              {series.map((s) => (
                <th key={s.label}>{s.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {days.map((d, i) => (
              <tr key={d}>
                <td className="tag">{dayLong(d)}</td>
                {series.map((s) => (
                  <td key={s.label}>{fmt(s.values[i] ?? null)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export function LineChart({
  title,
  days,
  series,
  unit,
  fmt,
}: {
  title: string;
  days: string[];
  series: Series[];
  unit: 'rub' | 'pct' | 'num';
  fmt: (v: number | null) => string;
}) {
  if (days.length === 0) return <p className="muted">Нет данных за период.</p>;
  const all = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const max = niceMax(Math.max(0, ...all));
  const iw = W - PAD.left - PAD.right;
  const ih = H - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (days.length === 1 ? iw / 2 : (i * iw) / (days.length - 1));
  const y = (v: number) => PAD.top + ih - (v / max) * ih;
  const step = labelEvery(days.length);
  const slot = days.length === 1 ? iw : iw / (days.length - 1);
  const path = (vals: (number | null)[]) => {
    let d = '';
    let pen = false;
    vals.forEach((v, i) => {
      if (v === null) {
        pen = false;
        return;
      }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  const showDots = days.length <= 31;
  return (
    <figure className="chart-fig" aria-label={title}>
      {series.length > 1 ? (
        <div className="legend">
          {series.map((s, i) => (
            <span key={s.label}>
              <i className={`l${i + 1}`} />
              {s.label}
            </span>
          ))}
        </div>
      ) : null}
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title}>
        {ticks(max).map((t) => (
          <g key={t}>
            <line className={t === 0 ? 'axis' : 'grid-line'} x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} />
            <text x={PAD.left - 8} y={y(t) + 4} textAnchor="end">
              {compact(t, unit)}
            </text>
          </g>
        ))}
        {days.map((d, i) =>
          i % step === 0 || i === days.length - 1 ? (
            <text key={d} x={x(i)} y={H - 8} textAnchor={i === 0 && days.length > 1 ? 'start' : i === days.length - 1 && days.length > 1 ? 'end' : 'middle'}>
              {dayShort(d)}
            </text>
          ) : null,
        )}
        {series.map((s, si) => (
          <path key={s.label} className={`s${si + 1}`} d={path(s.values)} strokeLinejoin="round" strokeLinecap="round" />
        ))}
        {showDots
          ? series.map((s, si) =>
              s.values.map((v, i) => (v === null ? null : <circle key={`${s.label}-${days[i]}`} className={`dot${si + 1}`} cx={x(i)} cy={y(v)} r={3.5} />)),
            )
          : null}
        {days.map((d, i) => (
          <g key={`hit-${d}`}>
            <rect className="hit" x={x(i) - slot / 2} y={PAD.top} width={slot} height={ih}>
              <title>{`${dayLong(d)}\n${series.map((s) => `${s.label}: ${fmt(s.values[i] ?? null)}`).join('\n')}`}</title>
            </rect>
            <line className="hover-mark" x1={x(i)} x2={x(i)} y1={PAD.top} y2={PAD.top + ih} />
          </g>
        ))}
      </svg>
      <TableView days={days} series={series} fmt={fmt} />
    </figure>
  );
}

export function BarChart({
  title,
  days,
  series,
  unit,
  fmt,
}: {
  title: string;
  days: string[];
  series: Series;
  unit: 'rub' | 'pct' | 'num';
  fmt: (v: number | null) => string;
}) {
  if (days.length === 0) return <p className="muted">Нет данных за период.</p>;
  const max = niceMax(Math.max(0, ...series.values.filter((v): v is number => v !== null)));
  const iw = W - PAD.left - PAD.right;
  const ih = H - PAD.top - PAD.bottom;
  const slot = iw / days.length;
  const bw = Math.max(2, Math.min(28, slot - 2));
  const y = (v: number) => PAD.top + ih - (v / max) * ih;
  const step = labelEvery(days.length);
  return (
    <figure className="chart-fig" aria-label={title}>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title}>
        {ticks(max).map((t) => (
          <g key={t}>
            <line className={t === 0 ? 'axis' : 'grid-line'} x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} />
            <text x={PAD.left - 8} y={y(t) + 4} textAnchor="end">
              {compact(t, unit)}
            </text>
          </g>
        ))}
        {days.map((d, i) => {
          const v = series.values[i] ?? null;
          const cx = PAD.left + slot * i + slot / 2;
          const h = v === null || v <= 0 ? 0 : Math.max(1, ih - (y(v) - PAD.top));
          return (
            <g key={d}>
              {h > 0 ? <rect className="bar1" x={cx - bw / 2} y={PAD.top + ih - h} width={bw} height={h} rx={Math.min(4, bw / 2)} /> : null}
              {i % step === 0 || i === days.length - 1 ? (
                <text x={cx} y={H - 8} textAnchor="middle">
                  {dayShort(d)}
                </text>
              ) : null}
              <rect className="hit" x={cx - slot / 2} y={PAD.top} width={slot} height={ih}>
                <title>{`${dayLong(d)}\n${series.label}: ${fmt(v)}`}</title>
              </rect>
            </g>
          );
        })}
      </svg>
      <TableView days={days} series={[series]} fmt={fmt} />
    </figure>
  );
}
