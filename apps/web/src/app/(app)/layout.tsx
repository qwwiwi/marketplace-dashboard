import { type ReactNode, Suspense } from 'react';

import { brand } from '@mpdash/queries/brand';

import { DemoBadge } from '@/components/demo-badge.tsx';
import { Freshness } from '@/components/freshness.tsx';
import { ResultHaptic } from '@/components/haptics.tsx';
import { Shell } from '@/components/shell.tsx';
import { requireAllowed } from '@/lib/session.ts';

import { signOut } from '../login/actions.ts';

export default async function CabinetLayout({ children }: { children: ReactNode }) {
  const viewer = await requireAllowed();
  // Streamed too: the «Демо» label of the header never delays the shell.
  const demo = (
    <Suspense fallback={null}>
      <DemoBadge />
    </Suspense>
  );
  return (
    <Shell demo={demo} email={viewer.email} signOut={signOut} name={brand.name}>
      <ResultHaptic expects="login" kind="success" />
      {/* Streamed: the shell and the page skeleton do not wait for the sync status. */}
      <Suspense fallback={<div className="fresh skeleton-line" aria-hidden="true" />}>
        <Freshness />
      </Suspense>
      {children}
    </Shell>
  );
}
