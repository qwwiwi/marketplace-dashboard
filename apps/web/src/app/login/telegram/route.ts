// POST /login/telegram {initData, next}: login inside the Mini App (lib/tg-login.ts).
import { type NextRequest, NextResponse } from 'next/server';

import { EDGE_HEADER, edgeAllowed } from '@mpdash/queries/edge';

import { authConfig, edgeSecret } from '@/lib/env.ts';
import { limiterKey } from '@/lib/login-limit.ts';
import { sameOrigin, telegramLoginReply, tgLoginLimiter } from '@/lib/tg-login.ts';
import { isTgNonce, TG_NONCE_COOKIE, tgNonceCookieOptions } from '@/lib/tg-nonce.ts';
import { type PendingCookie, readCapped, requestClient, telegramDeps, withCookies } from '@/lib/tg-session.ts';

export const dynamic = 'force-dynamic';

const MAX_BODY = 8192;

export async function POST(request: NextRequest): Promise<NextResponse> {
  const h = request.headers;
  // The proxy skips prefetch-marked requests: repeat its edge check before trusting X-Forwarded-For.
  if (!edgeAllowed(edgeSecret(), h.get(EDGE_HEADER))) return new NextResponse(null, { status: 404 });
  // Same origin and JSON only: a cross-site page can neither post here nor read the answer.
  if (!sameOrigin(h.get('origin'), h.get('x-forwarded-host'), h.get('host'))) return new NextResponse(null, { status: 403 });
  if (!(h.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return new NextResponse(null, { status: 415 });
  const text = await readCapped(request, MAX_BODY);
  if (text === null) return new NextResponse(null, { status: 413 });
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const pending: PendingCookie[] = [];
  const bound = isTgNonce(request.cookies.get(TG_NONCE_COOKIE)?.value);
  const reply = await telegramLoginReply(body, limiterKey(h.get('x-forwarded-for')), tgLoginLimiter(), telegramDeps(requestClient(request, pending)), bound);
  const res = withCookies(NextResponse.json(reply.body, { status: reply.status }), pending);
  // The nonce is spent by a successful login.
  if (reply.status === 200) res.cookies.set(TG_NONCE_COOKIE, '', tgNonceCookieOptions(authConfig().secureCookies, 0));
  return res;
}
