// Runs before every page: a fresh CSP nonce, the session refresh of @supabase/ssr (server
// components cannot write cookies), and a cheap redirect to /login when there is no session
// cookie at all. The full check (signature, issuer, app.allowed_user) is in every page.
import { type NextRequest, NextResponse } from 'next/server';

import { EDGE_HEADER, edgeAllowed } from '@mpdash/queries/edge';

import { buildCsp, newNonce } from './lib/csp.ts';
import { authConfig, edgeSecret } from './lib/env.ts';
import { supabaseServer } from './lib/supabase.ts';
import { newTgNonce, nonceDecision, TG_NONCE_COOKIE, tgNonceCookieOptions } from './lib/tg-nonce.ts';

// /oauth/device, /oauth/token, /oauth/revoke: the device login endpoints of the CLI (no session).
// /cli: the downloadable mpdash CLI (public file, still behind the edge check of this proxy).
const PUBLIC_PREFIXES = ['/login', '/oauth/consent', '/oauth/device', '/oauth/token', '/oauth/revoke', '/cli', '/forbidden'];

function isPublic(path: string): boolean {
  return PUBLIC_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

export async function proxy(request: NextRequest): Promise<NextResponse> {
  // First of all: a request that did not come through Caddy gets an empty 404.
  if (!edgeAllowed(edgeSecret(), request.headers.get(EDGE_HEADER))) return new NextResponse(null, { status: 404 });
  const cfg = authConfig();
  const nonce = newNonce();
  const csp = buildCsp(nonce, { dev: process.env.NODE_ENV === 'development', upgradeInsecure: cfg.secureCookies });
  const path = request.nextUrl.pathname;
  const hasSession = request.cookies.getAll().some((c) => c.name === cfg.cookieName || c.name.startsWith(`${cfg.cookieName}.`));

  if (!hasSession && !isPublic(path)) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.search = '';
    if (path !== '/') url.searchParams.set('next', `${path}${request.nextUrl.search}`);
    const res = NextResponse.redirect(url, 303);
    res.headers.set('Content-Security-Policy', csp);
    return res;
  }

  const pending: { name: string; value: string; options: Record<string, unknown> }[] = [];
  if (hasSession) {
    const client = supabaseServer(cfg, {
      getAll: () => request.cookies.getAll().map((c) => ({ name: c.name, value: c.value })),
      setAll: (list) => {
        for (const c of list) {
          request.cookies.set(c.name, c.value);
          pending.push(c);
        }
      },
    });
    // Verifies and, if the access token expired, refreshes the session (new cookies).
    try {
      await client.auth.getClaims();
    } catch {
      // A broken session is handled as anonymous by the page.
    }
  }

  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', csp);
  const res = NextResponse.next({ request: { headers } });
  for (const c of pending) res.cookies.set(c.name, c.value, c.options);
  // Login by Telegram is accepted only from a /login page this browser opened itself (lib/tg-nonce.ts).
  if (path === '/login' && request.method === 'GET') {
    if (nonceDecision(request.headers.get('sec-fetch-site')) === 'set') {
      res.cookies.set(TG_NONCE_COOKIE, newTgNonce(), tgNonceCookieOptions(cfg.secureCookies));
    } else {
      res.cookies.set(TG_NONCE_COOKIE, '', tgNonceCookieOptions(cfg.secureCookies, 0));
    }
  }
  res.headers.set('Content-Security-Policy', csp);
  res.headers.set('Cache-Control', 'private, no-store');
  return res;
}

export const config = {
  matcher: [
    {
      source: '/((?!_next/static|_next/image|brand/|vendor/|favicon.ico|manifest.webmanifest).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
