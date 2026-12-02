// Supabase server client per @supabase/ssr. The session lives only in the cookie: HttpOnly
// (the browser never runs supabase-js), Secure, SameSite=Lax (docs/architecture.md 4.1, F10).
import { createServerClient } from '@supabase/ssr';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { AuthConfig } from './env.ts';

export interface CookieJar {
  getAll: () => { name: string; value: string }[];
  /** May throw where cookies are read-only (server components); the proxy refreshes instead. */
  setAll: (cookies: { name: string; value: string; options: Record<string, unknown> }[]) => void;
}

export function sessionCookieOptions(c: AuthConfig) {
  return {
    name: c.cookieName,
    path: '/',
    sameSite: 'lax' as const,
    httpOnly: true,
    secure: c.secureCookies,
  };
}

export function supabaseServer(c: AuthConfig, jar: CookieJar): SupabaseClient {
  return createServerClient(c.supabaseUrl, c.supabaseKey, {
    cookieOptions: sessionCookieOptions(c),
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (list) => {
        try {
          jar.setAll(list.map(({ name, value, options }) => ({ name, value, options: { ...options } })));
        } catch {
          // Server components cannot set cookies; the proxy already refreshed the session.
        }
      },
    },
  });
}

/** Verified claims (signature by JWKS, expiry) or null. Refreshes an expired session. */
export async function verifiedClaims(client: SupabaseClient): Promise<unknown> {
  const { data, error } = await client.auth.getClaims();
  if (error || !data) return null;
  return data.claims;
}
