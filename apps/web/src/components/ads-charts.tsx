'use client';

// The daily plots of «Реклама» and of a campaign: ECharts as on the summary – zoom, a day
// tooltip, the finger scrub with its ticks, «?» next to every title.
import Script from 'next/script';
import { useEffect, useRef, useState } from 'react';

import { type AdColors, type AdDay, adPlots, adSeries, adTip, dayLabels } from '@/lib/ads-dashboard.ts';
import { attachEChartScrub } from '@/lib/echart-scrub.ts';
import { dayZoom, type EChart, ECHARTS_SRC, echartsOf } from '@/lib/echarts.ts';
import { axisLabel } from '@/lib/summary-v3.ts';
import { THEME_EVENT } from '@/lib/theme.ts';

import { Hint } from './hint.tsx';

export function AdsCharts({ days, campaign = false }: { days: AdDay[]; campaign?: boolean }) {
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [themeTick, setThemeTick] = useState(0);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (echartsOf(window)) setReady(true);
    const onTheme = (): void => setThemeTick((n) => n + 1);
    window.addEventListener(THEME_EVENT, onTheme);
    return () => window.removeEventListener(THEME_EVENT, onTheme);
  }, []);

  useEffect(() => {
    const lib = echartsOf(window);
    const el = root.current;
    if (!ready || !lib || !el) return;
    const css = getComputedStyle(document.documentElement);
    const color = (k: string): string => css.getPropertyValue(`--${k}`).trim();
    const colors: AdColors = { wb: color('wb'), ozon: color('oz'), muted: color('mut'), ink: color('ink'), line: color('line') };
    const coarse = matchMedia('(pointer:coarse), (max-width:800px)').matches;
    const finger = matchMedia('(pointer:coarse)').matches;
    const charts: EChart[] = [];
    for (const plot of adPlots(campaign)) {
      const box = el.querySelector<HTMLElement>(`[data-ad-plot="${plot.id}"]`);
      if (!box) continue;
      const chart = lib.init(box, null, { renderer: 'canvas' });
      charts.push(chart);
      const s = adSeries(plot.id, days, colors, campaign);
      const yAxis = s.units.map((unit, i) => ({
        type: 'value',
        splitNumber: 3,
        splitLine: { show: i === 0, lineStyle: { color: colors.line } },
        axisLabel: { color: colors.muted, hideOverlap: true, formatter: unit === 'pct' ? '{value}%' : axisLabel },
      }));
      chart.setOption({
        animation: false,
        color: s.colors,
        textStyle: { color: colors.ink, fontFamily: 'system-ui' },
        legend: { show: s.series.length > 1, bottom: 0, textStyle: { color: colors.muted }, itemWidth: 12, itemHeight: 7 },
        tooltip: {
          trigger: 'axis',
          triggerOn: coarse ? 'click' : 'mousemove|click',
          confine: true,
          className: 'chart-tip',
          borderRadius: 3,
          borderWidth: 1,
          extraCssText: 'box-shadow:none;white-space:normal;max-width:calc(100% - 2px);',
          backgroundColor: color('panel'),
          borderColor: colors.line,
          textStyle: { color: colors.ink },
          formatter: (params: { dataIndex: number }[]) => {
            const d = days[params[0]?.dataIndex ?? 0];
            return d ? adTip(plot.id, d, campaign) : '';
          },
        },
        grid: { top: 12, right: 8, bottom: 48, left: 8, containLabel: true },
        xAxis: {
          type: 'category',
          data: dayLabels(days),
          axisLine: { lineStyle: { color: colors.line } },
          axisLabel: { color: colors.muted, hideOverlap: true },
          axisTick: { show: false },
        },
        yAxis,
        // A tap leaves no highlighted shape. A single day has no line: dots show it.
        series: s.series.map((x) => ({
          ...x,
          ...(x.type === 'line' ? { showSymbol: days.length < 32, symbol: 'circle', symbolSize: 4 } : {}),
          emphasis: { disabled: true },
          selectedMode: false,
        })),
        ...dayZoom(finger, color),
      });
      chart.getZr().on('click', (e) => {
        if (!chart.containPixel({ gridIndex: 0 }, [e.offsetX, e.offsetY])) chart.dispatchAction({ type: 'hideTip' });
      });
    }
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
  }, [ready, days, campaign, themeTick]);

  return (
    <div className="charts ads-charts" ref={root}>
      <Script src={ECHARTS_SRC} strategy="afterInteractive" onReady={() => setReady(echartsOf(window) !== null)} onError={() => setFailed(true)} />
      {failed ? <p className="notice">Не удалось загрузить графики. Цифры в карточках – актуальные.</p> : null}
      {adPlots(campaign).map((p) => (
        <article key={p.id} className="card chartcard">
          <h2>
            {p.title}
            <Hint text={p.hint} />
          </h2>
          <div className="plot" data-ad-plot={p.id} />
        </article>
      ))}
    </div>
  );
}
