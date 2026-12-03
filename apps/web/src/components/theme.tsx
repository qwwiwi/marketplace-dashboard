'use client';

// Light / dark theme: moon/sun switch,
// circular repaint from the button (View Transitions), choice remembered in localStorage.
// First visit: the system scheme; in the Mini App Telegram's colorScheme (mini-app.tsx).
import { useEffect, useState } from 'react';

import { paintTelegram, telegramWebApp } from '@/lib/telegram.ts';
import { isDark, storedTheme, storeTheme, THEME_EVENT, type ThemeChoice } from '@/lib/theme.ts';

const CHOICES: readonly (readonly [ThemeChoice, string])[] = [
  ['system', 'Системная'],
  ['light', 'Светлая'],
  ['dark', 'Тёмная'],
];

/** The three choices of «Настройки»: the switch of the header, plus «Системная». */
export function ThemeChooser() {
  // Null until mounted: the server does not know the choice of this browser.
  const [choice, setChoice] = useState<ThemeChoice | null>(null);
  useEffect(() => {
    const sync = (): void => setChoice(storedTheme() ?? 'system');
    sync();
    window.addEventListener(THEME_EVENT, sync);
    return () => window.removeEventListener(THEME_EVENT, sync);
  }, []);

  function pick(next: ThemeChoice): void {
    storeTheme(next);
    const dark = isDark(next, telegramWebApp(window)?.colorScheme, matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
    paintTelegram(window);
    window.dispatchEvent(new Event(THEME_EVENT));
    // After the event: without storage its listener would read «system».
    setChoice(next);
  }

  return (
    <div className="seg theme-choice" role="group" aria-label="Тема">
      {CHOICES.map(([value, label]) => (
        <button key={value} type="button" aria-pressed={choice === value} onClick={() => pick(value)} data-haptic="selection">
          {label}
        </button>
      ))}
    </div>
  );
}

export function ThemeToggle() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const sync = (): void => setDark(document.documentElement.classList.contains('dark'));
    sync();
    window.addEventListener(THEME_EVENT, sync);
    return () => window.removeEventListener(THEME_EVENT, sync);
  }, []);

  function toggle(e: React.MouseEvent<HTMLButtonElement>): void {
    const root = document.documentElement;
    const button = e.currentTarget;
    const apply = (): void => {
      const next = root.classList.toggle('dark');
      storeTheme(next ? 'dark' : 'light');
      setDark(next);
      paintTelegram(window);
      window.dispatchEvent(new Event(THEME_EVENT));
    };
    const vt = (document as Document & { startViewTransition?: (cb: () => void) => { ready: Promise<void> } }).startViewTransition;
    if (!vt || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      apply();
      return;
    }
    const rect = button.getBoundingClientRect();
    const x = e.detail ? e.clientX : rect.left + rect.width / 2;
    const y = e.detail ? e.clientY : rect.top + rect.height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    const transition = vt.call(document, apply);
    transition.ready.then(
      () =>
        root.animate(
          { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
          { duration: 600, easing: 'ease-in-out', pseudoElement: '::view-transition-new(root)' },
        ),
      () => {},
    );
  }

  return (
    <button type="button" className="theme" aria-label={dark ? 'Светлая тема' : 'Тёмная тема'} onClick={toggle} data-haptic="selection">
      <svg aria-hidden="true" viewBox="0 0 24 24">
        <defs>
          <mask id="moon-cut">
            <rect width="24" height="24" fill="white" />
            <circle className="cut" cx="25" cy="3" r="8" />
          </mask>
        </defs>
        <g mask="url(#moon-cut)">
          <circle className="disc" cx="12" cy="12" r="6" fill="currentColor" />
        </g>
        <path
          className="rays"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          d="M12 1v2 M12 21v2 M1 12h2 M21 12h2 M4 4l1.5 1.5 M18.5 18.5L20 20 M4 20l1.5-1.5 M18.5 5.5L20 4"
        />
      </svg>
    </button>
  );
}
