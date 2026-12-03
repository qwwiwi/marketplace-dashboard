// Where the window of a «?» explanation goes: next to its button,
// opened toward the side where there is room – to the right, else to the left; below, else above
// – and never closer than 12px to an edge of the screen.

/** Free space kept to every edge, px. */
export const EDGE = 12;
const GAP = 6;
/** How far the window reaches past the button's side, so it reads as growing out of it. */
const OVERHANG = 8;

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Placement {
  left: number;
  top: number;
  /** Height the window may take; a longer text scrolls inside. */
  maxHeight: number;
}

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(v, max));

/** `view.bottom`: the lowest usable line (the top of the floating menu on a phone). */
export function placePopover(anchor: Box, size: { width: number; height: number }, view: { width: number; bottom: number }): Placement {
  const rightwards = anchor.left - OVERHANG;
  const leftwards = anchor.left + anchor.width + OVERHANG - size.width;
  const maxLeft = view.width - size.width - EDGE;
  // To the right when it fits, else to the left; when neither does, to the side with more room.
  const roomRight = view.width - EDGE - rightwards;
  const roomLeft = anchor.left + anchor.width + OVERHANG - EDGE;
  const toRight = rightwards <= maxLeft || (leftwards < EDGE && roomRight >= roomLeft);
  const left = clamp(toRight ? rightwards : leftwards, EDGE, maxLeft);

  const below = view.bottom - (anchor.top + anchor.height) - GAP - EDGE;
  const above = anchor.top - GAP - EDGE;
  // Below when it fits or there is more room there, else up.
  const down = size.height <= below || (size.height > above && below >= above);
  const maxHeight = Math.max(0, down ? below : above);
  const height = Math.min(size.height, maxHeight);
  const top = down ? anchor.top + anchor.height + GAP : anchor.top - GAP - height;
  return { left, top: clamp(top, EDGE, view.bottom - height - EDGE), maxHeight };
}
