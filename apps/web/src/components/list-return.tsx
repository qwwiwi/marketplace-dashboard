'use client';

// The way back from a card (the «Все товары» control, Telegram's
// BackButton on the screens under a list and on «Настройки» with its screens) and
// the place in the list on the way back.
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { type RefObject, useEffect, useRef, useState } from 'react';

import { backStep, markOf, markTabHistory } from '@/lib/history-marks.ts';
import { backHref, listOf, parentOf, readPlace, savePlace, upOf } from '@/lib/list-return.ts';
import { backButtonOf, TELEGRAM_READY_EVENT } from '@/lib/telegram.ts';

/** On phones the main column scrolls, on wide screens the window. */
function mainScrolls(main: HTMLElement): boolean {
  return getComputedStyle(main).overflowY === 'auto';
}

/**
 * Used by the shell on every screen: remembers the list when a card is opened from it, puts the
 * user back at the same place, starts every other screen at its top, and runs BackButton.
 */
export function useListReturn(path: string, mainRef: RefObject<HTMLElement | null>): void {
  const router = useRouter();
  const previous = useRef(path);

  // From the first screen on: BackButton needs to know what lies below the current entry.
  useEffect(() => markTabHistory(), []);

  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    const remember = (e: MouseEvent): void => {
      if (listOf(path) === null || !(e.target instanceof Element)) return;
      const to = e.target.closest('a[href]')?.getAttribute('href');
      if (!to || parentOf(to.split('?')[0] ?? '') === null) return;
      savePlace({
        href: `${location.pathname}${location.search}`,
        top: mainScrolls(main) ? main.scrollTop : window.scrollY,
        left: main.querySelector('.table-wrap')?.scrollLeft ?? 0,
      });
    };
    // Capture: before the router follows the link.
    main.addEventListener('click', remember, true);
    return () => main.removeEventListener('click', remember, true);
  }, [path, mainRef]);

  useEffect(() => {
    const main = mainRef.current;
    const from = previous.current;
    previous.current = path;
    if (!main) return;
    const place = readPlace();
    if (place && parentOf(from) !== null && place.href === `${location.pathname}${location.search}`) {
      savePlace(null);
      const restore = (): void => {
        if (mainScrolls(main)) main.scrollTop = place.top;
        else window.scrollTo(0, place.top);
        const table = main.querySelector('.table-wrap');
        if (table) table.scrollLeft = place.left;
      };
      // After the router's own scrolling of the new screen, and after its placeholder
      // (loading.tsx): that one is shorter than the list, the place is not there yet.
      let frame = 0;
      const settle = (): void => {
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => (main.querySelector('.skeleton-page') ? settle() : restore()));
        });
      };
      settle();
      return () => cancelAnimationFrame(frame);
    }
    // Another section: the remembered list is not the way back any more.
    if (place && parentOf(path) === null && listOf(place.href) !== path) savePlace(null);
    if (from !== path) main.scrollTop = 0;
  }, [path, mainRef]);

  useEffect(() => {
    const parent = upOf(path);
    const back = (): void => {
      const query = new URLSearchParams(location.search);
      query.delete('msg');
      const q = query.toString();
      const { go, replace } = backStep(markOf(history.state), `${parent ?? '/'}${q ? `?${q}` : ''}`);
      const take = replace === null ? null : () => router.replace(replace, { scroll: false });
      if (go === 0) {
        take?.();
        return;
      }
      // After the router has handled the step.
      if (take) window.addEventListener('popstate', () => setTimeout(take), { once: true });
      history.go(go);
    };
    const sync = (): void => {
      const button = backButtonOf(window);
      if (!button) return;
      button.offClick(back);
      if (parent === null) {
        button.hide();
        return;
      }
      button.onClick(back);
      button.show();
    };
    sync();
    // Telegram's script loads after the first screen.
    window.addEventListener(TELEGRAM_READY_EVENT, sync);
    return () => {
      window.removeEventListener(TELEGRAM_READY_EVENT, sync);
      // Hidden too: the shell may go away (not found, signed out); the next screen shows it again.
      backButtonOf(window)?.offClick(back);
      backButtonOf(window)?.hide();
    };
  }, [path, router]);
}

/** «← Все товары» at the top of a card: to the list as it was left. */
export function BackLink({ fallback, label }: { fallback: string; label: string }) {
  const path = usePathname();
  const [href, setHref] = useState(fallback);
  useEffect(() => setHref(backHref(path, readPlace(), fallback)), [path, fallback]);
  return (
    <Link className="back" href={href} prefetch={false} scroll={false} data-haptic="selection">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M19 12H5 M11 6l-6 6 6 6" />
      </svg>
      {label}
    </Link>
  );
}
