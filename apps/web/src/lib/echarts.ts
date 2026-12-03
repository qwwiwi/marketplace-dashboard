// The part of the ECharts API the cabinet uses (the library is a global of the vendored file
// public/vendor/echarts-5.5.0, loaded with the CSP nonce) and the shared day zoom.
import type { ScrubChart } from './echart-scrub.ts';

export const ECHARTS_SRC = '/vendor/echarts-5.5.0/echarts.min.js';

interface ZrEvent {
  offsetX: number;
  offsetY: number;
}
export interface EChart extends ScrubChart {
  setOption(option: unknown): void;
  dispose(): void;
  resize(): void;
  on(event: 'click', cb: (e: { seriesType?: string; dataIndex?: number }) => void): void;
  getZr(): { on(event: 'click', cb: (e: ZrEvent) => void): void };
}
export interface ECharts {
  init(el: HTMLElement, theme: null, opts: { renderer: 'canvas' }): EChart;
}
export function echartsOf(win: unknown): ECharts | null {
  if (typeof win !== 'object' || win === null || !('echarts' in win)) return null;
  const e: unknown = (win as { echarts: unknown }).echarts;
  return typeof e === 'object' && e !== null && 'init' in e && typeof e.init === 'function' ? (e as ECharts) : null;
}

/**
 * Zoom of a plot with days (pinch / wheel inside, a thin slider
 * under the plot). On touch one finger reads the days: it does not move the zoom
 * window (pinch zooms, the slider moves) and never blocks the page's vertical scroll.
 */
export function dayZoom(finger: boolean, color: (name: string) => string): { dataZoom: unknown[]; media: unknown[] } {
  const touch = finger ? { moveOnMouseMove: false, preventDefaultMouseMove: false } : {};
  return {
    dataZoom: [{ type: 'inside', filterMode: 'none', ...touch }, { type: 'slider', filterMode: 'none' }],
    media: [
      // On touch the slider is the way to move a zoomed window: it stays on narrow screens.
      ...(finger ? [] : [{ query: { maxWidth: 460 }, option: { grid: { bottom: 32 }, dataZoom: [{}, { type: 'slider', show: false }] } }]),
      {
        option: {
          grid: { bottom: 48 },
          dataZoom: [
            {},
            {
              type: 'slider',
              show: true,
              height: 5,
              bottom: 25,
              showDetail: false,
              showDataShadow: false,
              brushSelect: false,
              borderColor: 'transparent',
              backgroundColor: color('soft'),
              fillerColor: color('oz'),
              handleSize: 10,
              handleStyle: { color: color('panel'), borderColor: color('oz') },
            },
          ],
        },
      },
    ],
  };
}
