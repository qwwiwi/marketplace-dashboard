'use client';

// The finger scrub of the server-drawn SVG charts (product card, campaign): a crosshair on the
// day under the finger and its numbers above the plot. The texts come ready from the server.
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { scrubTick } from '@/lib/haptics.ts';
import { attachScrub } from '@/lib/scrub.ts';

export interface ScrubDay {
  /** Horizontal place of the day in viewBox units. */
  x: number;
  /** «27.11.2026 · Заказы: 1 000 ₽». */
  text: string;
}

/** The day whose place is nearest to a viewBox coordinate. */
export function nearestDay(days: readonly ScrubDay[], x: number): number | null {
  let best: number | null = null;
  let gap = Number.POSITIVE_INFINITY;
  days.forEach((d, i) => {
    const g = Math.abs(d.x - x);
    if (g < gap) {
      best = i;
      gap = g;
    }
  });
  return best;
}

export function ChartScrub({ days, width, children }: { days: ScrubDay[]; width: number; children: ReactNode }) {
  const plot = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<number | null>(null);

  useEffect(() => {
    const el = plot.current;
    if (!el) return;
    setShown(null);
    return attachScrub(el, {
      indexAt: (px) => (el.clientWidth > 0 ? nearestDay(days, (px / el.clientWidth) * width) : null),
      show: setShown,
      tick: scrubTick,
    });
  }, [days, width]);

  const day = shown === null ? null : (days[shown] ?? null);
  useEffect(() => {
    const mark = plot.current?.querySelector('.scrub-mark');
    if (!mark) return;
    mark.classList.toggle('on', day !== null);
    if (day) {
      mark.setAttribute('x1', String(day.x));
      mark.setAttribute('x2', String(day.x));
    }
  }, [day]);

  return (
    <>
      <p className="scrub-readout" aria-live="polite">
        {day?.text ?? ''}
      </p>
      <div className="scrub-plot" ref={plot}>
        {children}
      </div>
    </>
  );
}
