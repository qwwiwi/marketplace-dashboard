// POST /login/link/confirm (form field t): uses the bot's one-time link (lib/tg-login.ts).
// The link itself (GET /login/link?t=…) only shows a button: a link scanner or a preview that
// opens the URL cannot use up the token, only this POST does.
import { type NextRequest, NextResponse } from 'next/server';

import { EDGE_HEADER, edgeAllowed } from '@mpdash/queries/edge';

import { edgeSecret } from '@/lib/env.ts';
import { limiterKey } from '@/lib/login-limit.ts';
import { linkLoginRedirect, sameOrigin, tgLoginLimiter } from '@/lib/tg-login.ts';
import { type PendingCookie, readCapped, requestClient, telegramDeps, withCookies } from '@/lib/tg-session.ts';

export const dynamic = 'force-dynamic';

const MAX_BODY = 1024;

export async function POST(request: NextRequest): Promise<NextResponse> {
  const h = request.headers;
  if (!edgeAllowed(edgeSecret(), h.get(EDGE_HEADER))) return new NextResponse(null, { status: 404 });
  if (!sameOrigin(h.get('origin'), h.get('x-forwarded-host'), h.get('host'))) return new NextResponse(null, { status: 403 });
  const text = await readCapped(request, MAX_BODY);
  const token = text === null ? null : new URLSearchParams(text).get('t');
  const pending: PendingCookie[] = [];
  const to = await linkLoginRedirect(token, limiterKey(h.get('x-forwarded-for')), tgLoginLimiter(), telegramDeps(requestClient(request, pending)));
  // Relative Location: the browser resolves it against the public host it is on.
  const res = new NextResponse(null, { status: 303, headers: { Location: to } });
  return withCookies(res, pending);
}
