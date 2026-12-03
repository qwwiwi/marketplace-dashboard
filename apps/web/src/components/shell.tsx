'use client';

// Cabinet shell of design v3: header (logo, theme switch), side menu on wide screens, floating
// bottom menu on phones and in the Telegram Mini App. The last item of the bottom menu is
// «Настройки», a full screen that also leads to «Состояние» and «Ключи API».
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { type ReactNode, useRef } from 'react';

import { LinkPending } from './link-pending.tsx';
import { useListReturn } from './list-return.tsx';
import { LogoMark } from './logo.tsx';
import { ThemeToggle } from './theme.tsx';

interface Section {
  href: string;
  label: string;
  /** SVG path data, 24x24, stroked (v3 icons). */
  icon: string;
}

// The four icons of v3 (Сводка, Товары, Реклама, Остатки), then the same style for the rest.
export const MAIN_SECTIONS: readonly Section[] = [
  { href: '/', label: 'Сводка', icon: 'M3 3h7v8H3z M14 3h7v5h-7z M3 15h7v6H3z M14 12h7v9h-7z' },
  { href: '/products', label: 'Товары', icon: 'M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5 M12 12v10' },
  { href: '/ads', label: 'Реклама', icon: 'M3 10v5h4l11 4V5L7 10z M6 15l2 6h3l-2-5' },
  { href: '/stocks', label: 'Остатки', icon: 'M3 9l9-6 9 6v12H3z M7 21v-9h10v9 M7 16h10' },
];
/** Screens reached from «Настройки»; the side menu of a wide screen lists them too. */
const SUB_SECTIONS: readonly Section[] = [
  { href: '/status', label: 'Состояние', icon: 'M3 12h4l3-8 4 16 3-8h4' },
  { href: '/keys', label: 'Ключи API', icon: 'M14 10a4 4 0 1 0-3.5 3.97L10 14v3h3v3h3v-3l-2.5-2.5A4 4 0 0 0 14 10z M8 9h.01' },
  // CLI and AI agents by link and code, the API journal.
  { href: '/connections', label: 'Подключения и API', icon: 'M9 7V3 M15 7V3 M6 7h12v4a6 6 0 0 1-12 0z M12 17v4' },
];
// A gear in the stroked style of the v3 icons.
const SETTINGS: Section = {
  href: '/settings',
  label: 'Настройки',
  icon: 'M10.4 3h3.2l.5 2.4 1.8.8 2.1-1.4L19.2 6l-1.4 2.1.8 1.8 2.4.5v3.2l-2.4.5-.8 1.8 1.4 2.1-1.2 1.2-2.1-1.4-1.8.8-.5 2.4h-3.2l-.5-2.4-1.8-.8L6 19.2 4.8 18l1.4-2.1-.8-1.8-2.4-.5v-3.2l2.4-.5.8-1.8L4.8 6 6 4.8l2.1 1.4 1.8-.8z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
};
const EXIT_ICON = 'M15 4h4v16h-4 M10 8l-4 4 4 4 M6 12h10';

function isActive(path: string, href: string): boolean {
  return href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`);
}

function Icon({ d, className = 'icon' }: { d: string; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export function Shell({ email, signOut, name, demo, children }: { demo?: ReactNode; email: string; signOut: () => Promise<void>; name: string; children: ReactNode }) {
  const path = usePathname();
  const main = useRef<HTMLElement>(null);
  const inSettings = [SETTINGS, ...SUB_SECTIONS].some((s) => isActive(path, s.href));

  // Item of the floating menu under which the marker stands: a section, «Настройки», or none.
  const marker = inSettings ? MAIN_SECTIONS.length : MAIN_SECTIONS.findIndex((s) => isActive(path, s.href));

  // A new section starts at its top; the way back from a card returns to the same place of the
  // list. Also Telegram's BackButton on the screens under a list and under the menu.
  useListReturn(path, main);

  return (
    <div className="shell">
      <header className="shell-header">
        <Link href="/" className="brand" prefetch={false}>
          <LogoMark size={28} />
          <span>{name}</span>
          {demo}
        </Link>
        <ThemeToggle />
      </header>
      <aside className="shell-aside">
        <nav aria-label="Разделы">
          {[...MAIN_SECTIONS, ...SUB_SECTIONS, SETTINGS].map((s) => (
            <Link key={s.href} href={s.href} prefetch={false} aria-current={isActive(path, s.href) ? 'page' : undefined} data-haptic="selection">
              <Icon d={s.icon} />
              {s.label}
              <LinkPending />
            </Link>
          ))}
        </nav>
        <div className="aside-foot">
          <span className="who" title={email}>
            {email}
          </span>
          <form action={signOut}>
            <button type="submit" data-haptic="selection">
              <Icon d={EXIT_ICON} />
              Выйти
            </button>
          </form>
        </div>
      </aside>
      <main className="shell-main" ref={main}>
        {children}
      </main>
      {/* Every item of the bottom menu answers a tap with a strong vibration. */}
      <nav className="prk-tabbar" aria-label="Разделы">
        <div className="prk-tabbar-inner" data-active={marker}>
          <span className="prk-indicator" aria-hidden="true" />
          {[...MAIN_SECTIONS, SETTINGS].map((s) => (
            <Link
              key={s.href}
              href={s.href}
              prefetch={false}
              className="prk-tab"
              aria-current={(s === SETTINGS ? inSettings : isActive(path, s.href)) ? 'page' : undefined}
              data-haptic="heavy"
            >
              <span className="prk-tab-icon">
                <Icon d={s.icon} className="" />
              </span>
              <span className="prk-tab-label">{s.label}</span>
              <LinkPending />
            </Link>
          ))}
        </div>
      </nav>
    </div>
  );
}
