import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';

import { brand } from '@mpdash/queries/brand';
import { ONLY_MARKETPLACE } from '@mpdash/queries/marketplaces';

import { HapticsListener } from '@/components/haptics.tsx';
import { MiniApp } from '@/components/mini-app.tsx';
import { brandCss } from '@/lib/brand.ts';
import { THEME_INIT_SCRIPT } from '@/lib/theme.ts';

import './globals.css';

export const metadata: Metadata = {
  title: { default: brand.name, template: `%s – ${brand.name}` },
  description: brand.description,
  robots: { index: false, follow: false },
  icons: {
    icon: [
      { url: '/brand/icon-16.png', sizes: '16x16', type: 'image/png' },
      { url: '/brand/icon-32.png', sizes: '32x32', type: 'image/png' },
    ],
    apple: [{ url: '/brand/icon-180.png', sizes: '180x180', type: 'image/png' }],
  },
  manifest: '/manifest.webmanifest',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // No zoom on a tap or on focusing a field inside Telegram.
  maximumScale: 1,
  userScalable: false,
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#fafafa' },
    { media: '(prefers-color-scheme: dark)', color: '#171718' },
  ],
  // Needed for env(safe-area-inset-*) in globals.css.
  viewportFit: 'cover',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Set by proxy.ts for every page; the browser hides it from scripts, hence suppressHydrationWarning.
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    // data-marketplaces: the setting for the scripts of the page (marketplaces-setting.browser.ts).
    <html lang="ru" data-marketplaces={ONLY_MARKETPLACE ?? undefined} suppressHydrationWarning>
      <head>
        <style nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: brandCss(brand.colors) }} />
        {/* Must run before the first paint. */}
        <script nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        {children}
        <HapticsListener />
        <MiniApp />
      </body>
    </html>
  );
}
