'use client';

// «Сводка»: period Неделя / 30 дней /
// 90 дней, source Все / WB / Ozon in one compact row, the layout Плитки / Сетка /
// WB vs Ozon in a menu behind an icon, ECharts with zoom and a
// day tooltip on click, KPI cards with a «?» explanation. ECharts is the self-hosted file
// public/vendor/echarts-5.5.0, loaded with the CSP nonce.
import Script from 'next/script';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';

import { ONLY_MARKETPLACE } from '@mpdash/queries/marketplaces';

import { MissingAdReport } from '@/components/missing-ad-report.tsx';
import { Hint } from '@/components/hint.tsx';
import { OzonLogo, WbLogo } from '@/components/logos.tsx';
import { attachEChartScrub } from '@/lib/echart-scrub.ts';
import { dayZoom, type EChart, type ECharts, ECHARTS_SRC, echartsOf } from '@/lib/echarts.ts';
import {
  amount,
  buyoutsNote,
  change,
  CHARTS,
  daySum,
  dailyTip,
  date,
  drrSeries,
  emptyText,
  fmt,
  hint,
  historyNote,
  LAYOUTS,
  LABELS,
  type Market,
  MARKETS,
  type MetricKey,
  METRICS,
  PARTIAL,
  PERIODS,
  partialNote,
  periodHint,
  revenueAxis,
  rows,
  shares,
  type SummaryData,
  total,
  valueAxis,
  type View,
  visibleMarket,
} from '@/lib/summary-v3.ts';
import { THEME_EVENT } from '@/lib/theme.ts';

function Segments<T extends string | number>({ values, names, active, onPick, label }: { values: readonly T[]; names: readonly string[]; active: T; onPick: (v: T) => void; label: string }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {values.map((v, i) => (
        <button key={String(v)} type="button" aria-pressed={v === active} onClick={() => onPick(v)} data-haptic="selection">
          {names[i]}
        </button>
      ))}
    </div>
  );
}

/**
 * The layout of the cards: out of the top row, a small icon button that opens a
 * menu. The menu takes the focus on its chosen item, arrows move it, and it closes on a choice,
 * a tap outside, Escape (focus back to the button) and Tab.
 */
function LayoutMenu({ active, onPick }: { active: number; onPick: (v: number) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const items = (): HTMLButtonElement[] => Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
  useEffect(() => {
    if (!open) return;
    (items().find((b) => b.getAttribute('aria-checked') === 'true') ?? items()[0])?.focus();
    const outside = (e: Event): void => {
      if (!(e.target instanceof Node && root.current?.contains(e.target))) setOpen(false);
    };
    const keys = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      } else if (e.key === 'Tab') {
        setOpen(false);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const list = items();
        const i = list.findIndex((b) => b === document.activeElement);
        const next = (i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
        list[next]?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', keys);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', keys);
    };
  }, [open]);
  return (
    <div className="layout-menu" ref={root}>
      <button
        ref={button}
        type="button"
        className="icon-btn"
        aria-label="Раскладка"
        title="Раскладка"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        data-haptic="selection"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1.3" />
          <rect x="9" y="1.5" width="5.5" height="5.5" rx="1.3" />
          <rect x="1.5" y="9" width="5.5" height="5.5" rx="1.3" />
          <rect x="9" y="9" width="5.5" height="5.5" rx="1.3" />
        </svg>
      </button>
      {open ? (
        <div className="layout-pop" role="menu" aria-label="Раскладка">
          {LAYOUTS.map(([v, name]) => (
            <button
              key={v}
              type="button"
              role="menuitemradio"
              aria-checked={v === active}
              onClick={() => {
                onPick(v);
                setOpen(false);
              }}
              data-haptic="selection"
            >
              {name}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** « · без цены N заказов (X%)» or « · неполные данные»; an empty ДРР already says the latter. */
function noteOf(view: View, k: MetricKey, m: Market | '' = view.market): string {
  const note = partialNote(view, k, m);
  return note && !(k === 'drr' && note === PARTIAL) ? ` · ${note}` : '';
}

function MetricCards({ view }: { view: View }) {
  return (
    <div className="metrics">
      {METRICS.map(([k, l, u]) => (
        <article key={k} className="card metric" data-metric={k}>
          <div className="caption">
            {l}
            <Hint text={hint(k)} />
          </div>
          <div className="value">{amount(total(view, k), u, emptyText(view, k))}</div>
          <div className="detail">{(change(view, k) + noteOf(view, k)).slice(3)}</div>
          {(ONLY_MARKETPLACE ? [] : MARKETS).map((m) =>
            visibleMarket(view, m) ? (
              <div key={m} className="detail">
                <b className={m === 'wb' ? 'wb' : 'oz'}>{LABELS[m]}</b>
                {'　'}
                {amount(total(view, k, m), u, emptyText(view, k, m))}
                {noteOf(view, k, m)}
                {change(view, k, m)}
              </div>
            ) : null,
          )}
        </article>
      ))}
    </div>
  );
}

function Compare({ view }: { view: View }) {
  return (
    <div className="compare">
      {MARKETS.map((m) =>
        visibleMarket(view, m) ? (
          <article key={m} className="card market">
            <div className="markethead">
              <span className={`logo ${m === 'wb' ? 'wb' : 'oz'}`}>{m === 'wb' ? <WbLogo /> : <OzonLogo />}</span>
            </div>
            {METRICS.map(([k, l, u]) => (
              <div key={k} className="row">
                <span className="caption">
                  {l}
                  <Hint text={hint(k)} />
                </span>
                <div>
                  <strong className="value">{amount(total(view, k, m), u, emptyText(view, k, m))}</strong>
                  <div className="detail">{(change(view, k, m) + noteOf(view, k, m)).slice(3)}</div>
                </div>
              </div>
            ))}
          </article>
        ) : null,
      )}
    </div>
  );
}

function ChartCard({ i, hero = false, note = '' }: { i: number; hero?: boolean; note?: string }): ReactNode {
  return (
    <article className={`card chartcard${hero ? ' hero' : ''}`}>
      <h2>
        {CHARTS[i]?.title}
        <Hint text={CHARTS[i]?.hint ?? ''} />
      </h2>
      <div className="plot" id={`plot${i}`} data-plot={i} />
      {note ? <div className="detail data-note">{note}</div> : null}
    </article>
  );
}

/** «неполные данные» in the middle of a plot without a value to draw. */
const partialTitle = (color: string): Record<string, unknown> => ({
  text: PARTIAL,
  left: 'center',
  top: '41%',
  textStyle: { color, fontSize: 12, fontWeight: 'normal' },
});

/** ECharts options of the plots, as in v3 draw(). */
function drawCharts(lib: ECharts, view: View, root: HTMLElement, select: (m: Market | '') => void): EChart[] {
  const css = getComputedStyle(document.documentElement);
  const color = (k: string): string => css.getPropertyValue(`--${k}`).trim();
  const palette = MARKETS.map((m) => color(m === 'wb' ? 'wb' : 'oz'));
  const days = view.data.days.slice(-view.period).map(date);
  const byMarket = MARKETS.map((m) => rows(view, m));
  const coarse = matchMedia('(pointer:coarse), (max-width:800px)').matches;
  const charts: EChart[] = [];
  for (let i = 0; i < 4; i++) {
    const el = root.querySelector<HTMLElement>(`[data-plot="${i}"]`);
    if (!el) continue;
    const chart = lib.init(el, null, { renderer: 'canvas' });
    charts.push(chart);
    const axisColors = { line: color('line'), muted: color('mut') };
    const axis = valueAxis(axisColors);
    const option: Record<string, unknown> = {
      animation: false,
      color: palette,
      textStyle: { color: color('ink'), fontFamily: 'system-ui' },
      legend: { bottom: 0, textStyle: { color: color('mut') }, itemWidth: 12, itemHeight: 7 },
      tooltip: {
        trigger: i === 3 ? 'item' : 'axis',
        triggerOn: coarse ? 'click' : 'mousemove|click',
        confine: true,
        className: 'chart-tip',
        borderRadius: 3,
        borderWidth: 1,
        extraCssText: 'box-shadow:none;white-space:normal;max-width:calc(100% - 2px);',
        backgroundColor: color('panel'),
        borderColor: color('line'),
        textStyle: { color: color('ink') },
      },
    };
    if (i === 3) {
      // No shares from a partial base.
      const known = shares(view);
      const share = known ?? MARKETS.map(() => 0);
      const all = share.reduce((a, b) => a + b, 0);
      if (!known) {
        option.title = partialTitle(color('mut'));
      }
      option.series = [
        {
          type: 'pie',
          radius: ['49%', '72%'],
          center: ['50%', '44%'],
          // Unknown shares are all 0: no ring at all, not an even split that looks like data.
          stillShowZeroSum: false,
          label: { show: false },
          data: MARKETS.map((m, j) => ({ name: LABELS[m], itemStyle: { opacity: visibleMarket(view, m) ? 1 : 0.28 }, value: share[j] })),
        },
      ];
      option.tooltip = {
        ...(option.tooltip as Record<string, unknown>),
        formatter: (p: { name: string; value: number; percent: number }) =>
          `<div class="tip-title">${p.name}</div><div class="tip-row"><i class="${p.name === 'WB' ? 'wb' : 'oz'}"></i><span>${amount(p.value, '₽')}</span><b>${fmt(p.percent, 1)}%</b></div>`,
      };
      option.legend = {
        ...(option.legend as Record<string, unknown>),
        formatter: (name: string) => {
          const j = name === 'WB' ? 0 : 1;
          return `${name}  ${known && all ? `${fmt(((share[j] ?? 0) / all) * 100, 1)}%` : '—'}`;
        },
      };
    } else {
      option.grid = { top: 12, right: i === 2 ? 12 : 8, bottom: i === 0 ? 64 : 32, left: 14, containLabel: true };
      option.xAxis = {
        type: 'category',
        data: days,
        axisLine: { lineStyle: { color: color('line') } },
        axisLabel: { color: color('mut'), hideOverlap: true },
        axisTick: { show: false },
      };
      option.yAxis = axis;
      if (i < 2) {
        const key = i ? 'orders' : 'orders_rub';
        const series = byMarket
          .map((r, j) => ({
            name: LABELS[MARKETS[j] ?? 'wb'],
            type: i ? 'bar' : 'line',
            stack: i ? 'orders' : undefined,
            showSymbol: view.period < 8,
            barMaxWidth: 28,
            data: r.map((x) => x[key]) as unknown[],
          }))
          .filter((_, j) => visibleMarket(view, MARKETS[j] ?? 'wb'));
        option.series = series;
        (option.legend as Record<string, unknown>).show = series.length > 1;
        option.color = palette.filter((_, j) => visibleMarket(view, MARKETS[j] ?? 'wb'));
        if (!i) {
          option.yAxis = revenueAxis(axisColors);
          // Orders, but not one price: the empty plot says why.
          if (total(view, 'orders_rub') === null && partialNote(view, 'orders_rub')) option.title = partialTitle(color('mut'));
          Object.assign(option, dayZoom(matchMedia('(pointer:coarse)').matches, color));
        }
      } else {
        option.color = [color('mut'), color('oz')];
        option.yAxis = [axis, { ...axis, axisLabel: { color: color('mut'), formatter: '{value}%' }, splitLine: { show: false } }];
        const expense = days.map((_, j) => daySum(view, view.data.days.length - days.length + j, 'ads_rub'));
        option.series = [
          { name: 'Расход', type: 'bar', barMaxWidth: 28, data: expense },
          // No point on a day without a full base.
          { name: 'ДРР', type: 'line', yAxisIndex: 1, data: drrSeries(view) },
        ];
      }
      const offset = view.data.days.length - view.period;
      const chartNo = i as 0 | 1 | 2;
      (option.tooltip as Record<string, unknown>).formatter = (params: { dataIndex: number }[]) => dailyTip(view, chartNo, offset + (params[0]?.dataIndex ?? 0));
      for (const s of option.series as Record<string, unknown>[]) {
        if (s.type !== 'line') continue;
        Object.assign(s, { showSymbol: true, showAllSymbol: true, symbol: 'circle', symbolSize: 4 });
        const data = s.data as unknown[];
        const end = data.length - 1;
        if (end >= 0) data[end] = { value: data[end], symbol: 'emptyCircle', symbolSize: 7 };
      }
    }
    // a tap leaves no highlighted or selected shape; the tooltip with
    // the day detail stays.
    for (const s of option.series as Record<string, unknown>[]) Object.assign(s, { emphasis: { disabled: true }, selectedMode: false });
    chart.setOption(option);
    if (i === 3) {
      chart.on('click', (e) => {
        if (e.seriesType === 'pie' && e.dataIndex !== undefined) {
          const m = MARKETS[e.dataIndex];
          if (m) select(view.market === m ? '' : m);
        }
      });
    } else {
      chart.getZr().on('click', (e) => {
        if (!chart.containPixel({ gridIndex: 0 }, [e.offsetX, e.offsetY])) chart.dispatchAction({ type: 'hideTip' });
      });
    }
  }
  return charts;
}

/** The days of a saved link: one more button of the period switch, with data of its own. */
export interface Linked {
  label: string;
  /** Number of the last days of `data` that are the window. */
  period: number;
  partial: boolean;
  data: SummaryData;
}
/** Value of the linked button; the others are numbers of days. */
const LINKED = 0;

export function SummaryV3({
  data: usual,
  updated,
  opening,
  linked,
}: {
  data: SummaryData;
  updated: string;
  opening: { period: number; market: Market | ''; compare: boolean; error: string | null };
  linked: Linked | null;
}) {
  const first = linked ? LINKED : opening.period;
  const [picked, setPicked] = useState(first);
  const [market, setMarket] = useState<Market | ''>(opening.market);
  const [variant, setVariant] = useState(1);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [themeTick, setThemeTick] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const { data, period, partial } = picked === LINKED && linked ? linked : { data: usual, period: picked, partial: false };
  // compare=false of a saved link belongs to its own period, not to the ones picked after it.
  const view: View = { data, period, market, partial, compare: opening.compare || picked !== first };
  const noReport = market === 'ozon' ? data.missingOzonReport : !market && data.missingCombinedReport;
  const periods: (readonly [number, string])[] = linked ? [...PERIODS, [LINKED, linked.label]] : [...PERIODS];

  useEffect(() => {
    if (echartsOf(window)) setReady(true);
    const onTheme = (): void => setThemeTick((n) => n + 1);
    window.addEventListener(THEME_EVENT, onTheme);
    return () => window.removeEventListener(THEME_EVENT, onTheme);
  }, []);

  const draw = useCallback(() => {
    const lib = echartsOf(window);
    if (!lib || !root.current) return [];
    return drawCharts(lib, { data, period, market, partial }, root.current, setMarket);
  }, [data, period, market, partial]);

  useEffect(() => {
    if (!ready) return;
    const charts = draw();
    const scrubs = charts.map(attachEChartScrub);
    const resize = (): void => charts.forEach((c) => c.resize());
    const hide = (e: MouseEvent): void => {
      for (const c of charts) if (!(e.target instanceof Node && c.getDom().contains(e.target))) c.dispatchAction({ type: 'hideTip' });
    };
    window.addEventListener('resize', resize);
    document.addEventListener('click', hide);
    return () => {
      window.removeEventListener('resize', resize);
      document.removeEventListener('click', hide);
      scrubs.forEach((detach) => detach());
      charts.forEach((c) => c.dispose());
    };
  }, [ready, draw, variant, themeTick]);

  return (
    <div className="v3-summary" ref={root}>
      <Script src={ECHARTS_SRC} strategy="afterInteractive" onReady={() => setReady(echartsOf(window) !== null)} onError={() => setFailed(true)} />
      <div className="heading">
        <h1>
          Сводка
          <Hint text={periodHint(view)} />
        </h1>
        <div className="heading-tools">
          <span className="stamp">{updated}</span>
          <LayoutMenu active={variant} onPick={setVariant} />
        </div>
      </div>
      <div className="toolbar">
        <Segments label="Период" values={periods.map(([d]) => d)} names={periods.map(([, n]) => n)} active={picked} onPick={setPicked} />
        {ONLY_MARKETPLACE ? null : <Segments<Market | ''> label="Маркетплейс" values={['', ...MARKETS]} names={['Все', ...MARKETS.map((m) => LABELS[m])]} active={market} onPick={setMarket} />}
      </div>
      {opening.error ? <p className="notice">{opening.error}</p> : null}
      {historyNote(view) ? <p className="small data-note">{historyNote(view)}</p> : null}
      {buyoutsNote(view) ? <p className="small data-note">{buyoutsNote(view)}</p> : null}
      {failed ? <p className="notice">Не удалось загрузить графики. Цифры в карточках – актуальные.</p> : null}
      <div className={`summary v${variant}`}>
        {variant === 1 ? <ChartCard i={0} hero /> : null}
        {variant === 3 ? <Compare view={view} /> : <MetricCards view={view} />}
        <div className={ONLY_MARKETPLACE ? 'charts no-share' : 'charts'}>
          {CHARTS.map((_, i) => i).slice(variant === 1 ? 1 : 0).map((i) => (
            i === 2 && noReport ? <MissingAdReport key={i} /> : <ChartCard key={i} i={i} note={i === 3 ? partialNote(view, 'orders_rub', '') : ''} />
          ))}
        </div>
      </div>
    </div>
  );
}
