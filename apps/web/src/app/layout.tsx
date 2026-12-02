import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';

import { brand } from '@mpdash/queries/brand';

import { HapticsListener } from '@/components/haptics.tsx';
import { MiniApp } from '@/components/mini-app.tsx';
import { brandCss } from '@/lib/brand.ts';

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
  themeColor: brand.colors.accent,
  // Needed for env(safe-area-inset-*) in globals.css.
  viewportFit: 'cover',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Set by proxy.ts for every page; the browser hides it from scripts, hence suppressHydrationWarning.
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    <html lang="ru">
      <head>
        <style nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: brandCss(brand.colors) }} />
      </head>
      <body>
        {children}
        <HapticsListener />
        <MiniApp background={brand.colors.background} />
      </body>
    </html>
  );
}
