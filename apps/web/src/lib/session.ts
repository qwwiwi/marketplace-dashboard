// Request-scoped auth helpers for pages and server actions (Next.js cookies()).
import 'server-only';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';

import { allowedUserByEmail, resolveViewer, type Viewer } from './auth.ts';
import { db } from './db.ts';
import { authConfig } from './env.ts';
import { currentAccount, supabaseServer, verifiedClaims } from './supabase.ts';

export async function supabaseForRequest() {
  const store = await cookies();
  return supabaseServer(authConfig(), {
    getAll: () => store.getAll().map((c) => ({ name: c.name, value: c.value })),
    setAll: (list) => {
      for (const c of list) store.set(c.name, c.value, c.options);
    },
  });
}

/** The viewer of this request (memoized per render). */
export const getViewer = cache(async (): Promise<Viewer> => {
  const client = await supabaseForRequest();
  return resolveViewer({
    getClaims: () => verifiedClaims(client),
    lookup: (email) => allowedUserByEmail(db(), email),
    currentAccount: () => currentAccount(client),
    issuer: authConfig().issuer,
    now: () => new Date(),
  });
});

/** Pages of the cabinet: allowed users only. */
export async function requireAllowed(): Promise<Extract<Viewer, { kind: 'allowed' }>> {
  const v = await getViewer();
  if (v.kind === 'anonymous') redirect('/login');
  if (v.kind === 'forbidden') redirect('/forbidden');
  return v;
}
