// The way back from a card to its list: which list the user left
// and where in it. Kept in sessionStorage of the tab; what is read back is checked, and only a
// path of a list of this cabinet is ever followed.
import { z } from 'zod';

const KEY = 'mpdash-list';
const LISTS = ['/products', '/ads', '/stocks'] as const;

const ListPlace = z.object({
  /** Path and query of the list. */
  href: z.string().max(2000).refine((h) => listOf(h) !== null),
  /** Vertical scroll of the page and horizontal scroll of its table. */
  top: z.number().finite().nonnegative(),
  left: z.number().finite().nonnegative(),
});
export type ListPlace = z.infer<typeof ListPlace>;

/** The list a relative href points to, else null. */
export function listOf(href: string): (typeof LISTS)[number] | null {
  const path = href.split('?')[0];
  return LISTS.find((l) => l === path) ?? null;
}

/** The list above a screen under it (product card, campaign), null on a top-level screen. */
export function parentOf(path: string): '/products' | '/ads' | null {
  if (/^\/products\/[^/]+$/.test(path)) return '/products';
  if (/^\/ads\/[^/]+\/[^/]+$/.test(path)) return '/ads';
  return null;
}

export function parsePlace(raw: string | null): ListPlace | null {
  if (raw === null) return null;
  try {
    const p = ListPlace.safeParse(JSON.parse(raw));
    return p.success ? p.data : null;
  } catch {
    return null;
  }
}

/** Where «back» of a card leads: the left list when it is the card's own, else the fallback. */
export function backHref(path: string, place: ListPlace | null, fallback: string): string {
  return place && listOf(place.href) === parentOf(path) ? place.href : fallback;
}

export function readPlace(): ListPlace | null {
  try {
    return parsePlace(sessionStorage.getItem(KEY));
  } catch {
    return null;
  }
}

export function savePlace(place: ListPlace | null): void {
  try {
    if (place) sessionStorage.setItem(KEY, JSON.stringify(place));
    else sessionStorage.removeItem(KEY);
  } catch {
    // No storage (private mode): «back» leads to the start of the list.
  }
}

/**
 * Where Telegram's BackButton leads up from a screen: the list above a card, «Настройки» above
 * its screens (status, API keys), the summary above «Настройки». Null on the other
 * screens of the menu: the button is hidden there.
 */
export function upOf(path: string): '/products' | '/ads' | '/settings' | '/' | null {
  if (path === '/settings') return '/';
  if (path === '/status' || path === '/keys') return '/settings';
  return parentOf(path);
}
