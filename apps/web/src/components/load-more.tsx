'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useTransition } from 'react';

/** How far before the end of the list the next part is asked for. */
const AHEAD = '0px 0px 600px 0px';

/**
 * The end of a long list: the next part is added when the user scrolls near it (the address
 * changes in place, the scroll stays). The link does the same on a tap and without scripts.
 */
export function LoadMore({ href, shown, total }: { href: string | null; shown: number; total: number }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const link = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    const el = link.current;
    if (!el || !href) return;
    const main = el.closest('.shell-main');
    const root = main && getComputedStyle(main).overflowY === 'auto' ? main : null;
    const watch = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        watch.disconnect();
        start(() => router.replace(href, { scroll: false }));
      },
      { root, rootMargin: AHEAD },
    );
    watch.observe(el);
    // The user chose something else (a link, a form, a sorting): the screen is still the old one
    // while the answer is on its way, and a later `replace` would silently undo the choice.
    const chosen = (e: Event): void => {
      if (!(e.target instanceof Element) || el.contains(e.target)) return;
      if (e.type !== 'click' || e.target.closest('a[href]')) watch.disconnect();
    };
    const choices = ['click', 'submit', 'change'];
    for (const c of choices) document.addEventListener(c, chosen, true);
    return () => {
      watch.disconnect();
      for (const c of choices) document.removeEventListener(c, chosen, true);
    };
  }, [href, router]);

  return (
    <div className="more">
      <span>
        Показано {Math.min(shown, total)} из {total}
      </span>
      {href ? (
        <Link ref={link} className="btn secondary" href={href} replace scroll={false} prefetch={false} data-haptic="selection">
          {pending ? 'Загружаем…' : 'Показать ещё'}
        </Link>
      ) : shown < total ? (
        <span>Остальное – через поиск и фильтры.</span>
      ) : null}
    </div>
  );
}
