import Link from 'next/link';
import { type ReactNode, Suspense } from 'react';

import { brand } from '@mpdash/queries/brand';

import { Freshness } from '@/components/freshness.tsx';
import { ResultHaptic } from '@/components/haptics.tsx';
import { Nav } from '@/components/nav.tsx';
import { requireAllowed } from '@/lib/session.ts';

import { signOut } from '../login/actions.ts';

export default async function CabinetLayout({ children }: { children: ReactNode }) {
  const viewer = await requireAllowed();
  return (
    <>
      <header className="header">
        <div className="header-in">
          <Link href="/" className="brand" prefetch={false}>
            <img src="/brand/icon-64.png" width={32} height={32} alt="" />
            <span>{brand.name}</span>
          </Link>
          <div className="user">
            <span className="user-email" title={viewer.email}>
              {viewer.email}
            </span>
            <form action={signOut}>
              <button type="submit" className="btn secondary">
                Выйти
              </button>
            </form>
          </div>
        </div>
        <Nav />
      </header>
      <ResultHaptic expects="login" kind="success" />
      <main className="main">
        {/* Streamed: the header and the page skeleton do not wait for the sync status. */}
        <Suspense fallback={<div className="fresh skeleton-line" aria-hidden="true" />}>
          <Freshness />
        </Suspense>
        {children}
      </main>
    </>
  );
}
