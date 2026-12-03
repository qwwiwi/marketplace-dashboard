// What a history entry of the tab knows about the entries below it, so that Telegram's «back»
// is a step of the browser's own history. The mark lives in history.state:
// it follows back, forward and a reload, which a list of paths kept in memory does not.
import { z } from 'zod';

const KEY = 'mpdashBack';

const Mark = z.object({
  /** Entries of the same screen (another period, a note after saving) right below this one. */
  same: z.number().int().nonnegative(),
  /** Another screen of this document lies below those. */
  prior: z.boolean(),
});
export type BackMark = z.infer<typeof Mark>;

const State = z.object({ [KEY]: Mark });

/** The mark of a history state; an unmarked entry is the first screen. */
export function markOf(state: unknown): BackMark {
  const p = State.safeParse(state);
  return p.success ? p.data[KEY] : { same: 0, prior: false };
}

/** The mark of the entry written over (`push` false) or on top of the current one. */
function nextMark(current: BackMark, sameScreen: boolean, push: boolean): BackMark {
  if (sameScreen) return push ? { same: current.same + 1, prior: current.prior } : current;
  return { same: 0, prior: push || current.prior || current.same > 0 };
}

export interface BackStep {
  /** Entries to go back (negative), 0 to stay. */
  go: number;
  /** The address that then takes the place of the entry, null to keep it. */
  replace: string | null;
}

/**
 * Leaves the current screen: back over all its entries to the screen before. A screen that was
 * the first one gives its (lowest) entry to `fallback`, so that no «back» returns to it.
 */
export function backStep(mark: BackMark, fallback: string): BackStep {
  return mark.prior ? { go: -(mark.same + 1), replace: null } : { go: -mark.same || 0, replace: fallback };
}

type Write = (data: unknown, unused: string, url?: string | URL | null) => void;

export interface TabHistory {
  readonly state: unknown;
  pushState: Write;
  replaceState: Write;
}

/** Marks every entry written from now on. `here` is the current address. */
export function markHistory(history: TabHistory, here: () => string): void {
  const marked = (write: Write, push: boolean): Write => (data, unused, url) => {
    const now = new URL(here());
    const to = url === undefined || url === null ? now : new URL(url, now);
    const mark = nextMark(markOf(history.state), to.pathname === now.pathname, push);
    write({ ...(typeof data === 'object' ? data : {}), [KEY]: mark }, unused, url);
  };
  history.pushState = marked(history.pushState.bind(history), true);
  history.replaceState = marked(history.replaceState.bind(history), false);
}

let marking = false;

/** Once per document; the router's own writes go through it too. */
export function markTabHistory(): void {
  if (marking) return;
  marking = true;
  markHistory(window.history, () => window.location.href);
}
