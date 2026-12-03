'use client';

import Script from 'next/script';

import { initMiniApp, miniAppTheme, pageBackground, TELEGRAM_READY_EVENT, TELEGRAM_SCRIPT_SRC, telegramWebApp } from '@/lib/telegram.ts';
import { storedTheme, THEME_EVENT } from '@/lib/theme.ts';

/**
 * Telegram's script, loaded after hydration so that a slow or blocked telegram.org never holds
 * up the cabinet in a normal browser. Next.js adds the CSP nonce. Outside Telegram the script
 * only defines window.Telegram and nothing is called. Inside Telegram: html.tg-mini-app (the
 * bottom tab bar at any width), Telegram's colour scheme on the first start, chrome painted.
 */
export function MiniApp() {
  return (
    <Script
      src={TELEGRAM_SCRIPT_SRC}
      strategy="afterInteractive"
      onReady={() => {
        const app = telegramWebApp(window);
        if (!app) return;
        const root = document.documentElement;
        root.classList.add('tg-mini-app');
        const theme = miniAppTheme(app, storedTheme());
        if (theme) {
          root.classList.toggle('dark', theme === 'dark');
          window.dispatchEvent(new Event(THEME_EVENT));
        }
        initMiniApp(app, root.classList.contains('dark'), pageBackground());
        window.dispatchEvent(new Event(TELEGRAM_READY_EVENT));
      }}
    />
  );
}
