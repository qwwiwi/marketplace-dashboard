// A finger led along a chart: the day under it is shown and
// every new day gives a light tick. A gesture that starts vertical is the page's scroll: the
// chart has `touch-action: pan-y`, so the browser takes it and cancels the pointer.

/** Movement before a gesture has a direction, px. */
export const SLOP = 6;

export type Gesture = 'pending' | 'scrub' | 'scroll';

/** What a drag of (dx, dy) from its start is. */
export function gestureOf(dx: number, dy: number): Gesture {
  if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return 'pending';
  return Math.abs(dx) > Math.abs(dy) ? 'scrub' : 'scroll';
}

export interface ScrubTarget {
  /** Whether a gesture that starts at this point is a scrub (not on a slider or a legend). */
  accepts?: (x: number, y: number) => boolean;
  /** Day under a point given from the left top of the element; null outside the plot. */
  indexAt: (x: number, y: number) => number | null;
  /** Shows the day (crosshair and readout). */
  show: (index: number) => void;
  /** Called once for every change of the shown day. */
  tick: () => void;
}

/**
 * Follows a finger or a pen over the element (a mouse keeps its hover). The last day stays
 * shown after the finger is lifted. Returns the function that removes the listeners.
 */
export function attachScrub(el: Element, target: ScrubTarget): () => void {
  let start: { id: number; x: number; y: number } | null = null;
  let gesture: Gesture = 'pending';
  let shown: number | null = null;

  const point = (e: PointerEvent): [number, number] => {
    const box = el.getBoundingClientRect();
    return [e.clientX - box.left, e.clientY - box.top];
  };
  const follow = (e: PointerEvent): void => {
    const index = target.indexAt(...point(e));
    if (index === null) return;
    target.show(index);
    if (index !== shown) target.tick();
    shown = index;
  };
  const down = (e: Event): void => {
    if (!(e instanceof PointerEvent) || e.pointerType === 'mouse') return;
    // A second finger is a pinch (zoom), not a scrub.
    const free = start === null && e.isPrimary && (target.accepts?.(...point(e)) ?? true);
    start = free ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
    gesture = 'pending';
  };
  const move = (e: Event): void => {
    if (!(e instanceof PointerEvent) || !start || e.pointerId !== start.id) return;
    if (gesture === 'pending') {
      gesture = gestureOf(e.clientX - start.x, e.clientY - start.y);
      // The finger may leave the chart: its moves keep coming here.
      if (gesture === 'scrub') el.setPointerCapture?.(e.pointerId);
    }
    if (gesture === 'scrub') follow(e);
  };
  const up = (e: Event): void => {
    if (!(e instanceof PointerEvent) || !start || e.pointerId !== start.id) return;
    start = null;
    if (e.type !== 'pointerup') return;
    // A tap shows its day; after a scrub the last day is shown again, because the library hides
    // its tooltip when the finger leaves.
    if (gesture === 'pending') {
      const index = target.indexAt(...point(e));
      if (index !== null) {
        target.show(index);
        shown = index;
      }
    } else if (gesture === 'scrub' && shown !== null) {
      const last = shown;
      requestAnimationFrame(() => target.show(last));
    }
  };
  // Capture: before a chart library handles (or swallows) the event.
  const events: [string, (e: Event) => void][] = [['pointerdown', down], ['pointermove', move], ['pointerup', up], ['pointercancel', up]];
  for (const [name, run] of events) el.addEventListener(name, run, true);
  return () => {
    for (const [name, run] of events) el.removeEventListener(name, run, true);
  };
}
