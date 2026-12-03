// The value axis of the ECharts plots, drawn by the vendored library itself: no label of an
// axis repeats, however close the days are.
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { axisLabel, revenueAxis, valueAxis } from '../src/lib/summary-v3.ts';

interface SsrChart {
  setOption(option: unknown): void;
  renderToSVGString(): string;
  dispose(): void;
}
interface SsrECharts {
  init(el: null, theme: null, opts: { renderer: 'svg'; ssr: true; width: number; height: number }): SsrChart;
}

/** public/vendor/echarts-5.5.0 as a page loads it (a UMD script). */
function echarts(): SsrECharts {
  const source = readFileSync(new URL('../public/vendor/echarts-5.5.0/echarts.min.js', import.meta.url), 'utf8');
  const module = { exports: {} };
  new Function('module', 'exports', source)(module, module.exports);
  return module.exports as SsrECharts;
}

const COLORS = { line: '#ddd', muted: '#777' };

/** The labels of the y axis of a line plot of `values`, drawn `height` pixels high. */
function labels(yAxis: Record<string, unknown>, values: number[], height: number): string[] {
  const chart = echarts().init(null, null, { renderer: 'svg', ssr: true, width: 360, height });
  chart.setOption({ animation: false, xAxis: { type: 'category', data: values.map((_, i) => `d${i}`) }, yAxis, series: [{ type: 'line', data: values }] });
  const svg = chart.renderToSVGString();
  chart.dispose();
  return [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1] ?? '').filter((t) => !/^d\d+$/.test(t));
}

/** «1,45 тыс.» -> 1450. */
function valueOf(label: string): number {
  const n = Number(label.replace(/\s|&#160;|&nbsp;|тыс\.|млн/g, '').replace(',', '.'));
  return n * (label.includes('млн') ? 1e6 : label.includes('тыс.') ? 1e3 : 1);
}

// Days close to each other: thousands, millions, a few roubles apart, units, small fractions.
const CASES: [string, number[]][] = [
  ['around 1,4 thousand', [1352, 1380, 1420, 1460, 1497]],
  ['around 150 thousand', [150_010, 150_020, 150_060, 150_090]],
  ['around 1,4 million', [1_402_000, 1_410_000, 1_431_000, 1_448_000]],
  ['two roubles apart', [1500, 1501, 1502]],
  ['equal days', [1500, 1500, 1500]],
  ['a few units', [0.02, 0.05, 0.1]],
  ['wide', [0, 40_000, 400_000]],
];

describe('value axis of the plots', () => {
  describe.each([
    ['the revenue axis', revenueAxis(COLORS)],
    ['an axis from 0', valueAxis(COLORS)],
  ])('%s', (_name, axis) => {
    it.each(CASES)('%s: every label is its own value', (_case, values) => {
      for (const height of [180, 320]) {
        const got = labels(axis, values, height);
        expect(got.length, String(got)).toBeGreaterThan(1);
        expect(new Set(got).size, String(got)).toBe(got.length);
        // Not rounded to a neighbour: the labels are evenly spaced, as the grid lines are
        // (the first step of an axis that starts between them may be shorter).
        const steps = got.map(valueOf).map((v, i, all) => Number((v - (all[i - 1] ?? v)).toPrecision(6))).slice(2);
        expect(new Set(steps).size, String(got)).toBeLessThanOrEqual(1);
      }
    });
  });

  it('the revenue axis starts from a round number, not at 0, for days far from it', () => {
    const got = labels(revenueAxis(COLORS), [1352, 1380, 1420, 1460, 1497], 320).map(valueOf);
    expect(got[0]).toBeGreaterThan(1000);
    expect(got[0]).toBeLessThanOrEqual(1352);
    expect((got[0] ?? 1) % 10).toBe(0);
  });

  it('the revenue axis of a plot without one value never reads Infinity or NaN', () => {
    const chart = echarts().init(null, null, { renderer: 'svg', ssr: true, width: 360, height: 320 });
    chart.setOption({ animation: false, xAxis: { type: 'category', data: ['d0', 'd1'] }, yAxis: revenueAxis(COLORS), series: [{ type: 'line', data: [null, null] }] });
    expect(chart.renderToSVGString()).not.toMatch(/>[^<]*(Infinity|NaN|не число|∞)[^<]*</);
    chart.dispose();
  });

  it('round labels stay short', () => {
    expect([0, 500, 1500, 400_000, 1_500_000].map((v) => axisLabel(v).replace(/\s/g, ' '))).toEqual(['0', '500', '1,5 тыс.', '400 тыс.', '1,5 млн']);
  });
});
