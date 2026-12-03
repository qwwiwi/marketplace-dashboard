// The finger scrub of lib/scrub.ts on an ECharts plot with days on its x axis.
import { scrubTick } from './haptics.ts';
import { attachScrub } from './scrub.ts';

/** The part of an ECharts instance the scrub needs. */
export interface ScrubChart {
  getDom(): HTMLElement;
  getOption(): unknown;
  convertFromPixel(finder: unknown, value: number): unknown;
  convertToPixel(finder: unknown, value: number): unknown;
  containPixel(finder: unknown, value: [number, number]): boolean;
  dispatchAction(action: unknown): void;
}

interface DayAxis {
  /** First and last day in view (the zoom window). */
  from: number;
  to: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

const first = (v: unknown): Record<string, unknown> | null => (Array.isArray(v) && isRecord(v[0]) ? v[0] : null);

/** The days of a plot, narrowed to the zoom window; null for a plot without a day axis (pie). */
export function dayAxis(option: unknown): DayAxis | null {
  if (!isRecord(option)) return null;
  const days = first(option.xAxis)?.data;
  if (!Array.isArray(days) || days.length === 0) return null;
  const zoom = first(option.dataZoom);
  const bound = (v: unknown, other: number): number => (typeof v === 'number' ? Math.min(Math.max(v, 0), days.length - 1) : other);
  return { from: bound(zoom?.startValue, 0), to: bound(zoom?.endValue, days.length - 1) };
}

/** Attaches the scrub to a drawn chart; a chart without days is left alone. */
export function attachEChartScrub(chart: ScrubChart): () => void {
  if (!dayAxis(chart.getOption())) return () => {};
  let axis: DayAxis | null = null;
  let height = 0;
  return attachScrub(chart.getDom(), {
    // Level with the plot only: under it are the zoom slider and the legend.
    accepts: (_x, y) => {
      const days = dayAxis(chart.getOption());
      const middle = days ? chart.convertToPixel({ xAxisIndex: 0 }, Math.round((days.from + days.to) / 2)) : null;
      return typeof middle === 'number' && chart.containPixel({ gridIndex: 0 }, [middle, y]);
    },
    indexAt: (x) => {
      // Read at each touch: the zoom window may have moved.
      axis = dayAxis(chart.getOption());
      height = chart.getDom().clientHeight;
      const i = chart.convertFromPixel({ xAxisIndex: 0 }, x);
      return axis && typeof i === 'number' && Number.isFinite(i) ? Math.min(Math.max(Math.round(i), axis.from), axis.to) : null;
    },
    show: (index) => {
      const x = chart.convertToPixel({ xAxisIndex: 0 }, index);
      // By pixel, inside the grid: also for a day without a value.
      if (typeof x === 'number') chart.dispatchAction({ type: 'showTip', x, y: Math.round(height * 0.35) });
    },
    tick: scrubTick,
  });
}
