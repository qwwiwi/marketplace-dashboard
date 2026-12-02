'use client';

import Script from 'next/script';

import { initMiniApp, TELEGRAM_SCRIPT_SRC, telegramWebApp } from '@/lib/telegram.ts';

/**
 * Telegram's script, loaded after hydration so that a slow or blocked telegram.org never holds
 * up the cabinet in a normal browser. Next.js adds the CSP nonce. Outside Telegram the script
 * only defines window.Telegram and nothing is called.
 */
export function MiniApp({ background }: { background: string }) {
  return (
    <Script
      src={TELEGRAM_SCRIPT_SRC}
      strategy="afterInteractive"
      onReady={() => {
        const app = telegramWebApp(window);
        if (app) initMiniApp(app, background);
      }}
    />
  );
}
