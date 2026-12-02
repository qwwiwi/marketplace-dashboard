// Request plumbing of the Telegram login routes (route handlers, not server actions: the
// handlers write the session cookies straight into their own response).
import 'server-only';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { type NextRequest, NextResponse } from 'next/server';

import { db } from './db.ts';
import { authConfig, telegramLoginConfig } from './env.ts';
import { type CookieJar, supabaseServer } from './supabase.ts';
import type { TgLoginDeps } from './tg-login.ts';

export interface PendingCookie {
  name: string;
  value: string;
  options: Record<string, unknown>;
}

/** Cookie client of this request; cookies it sets are collected for the response. */
export function requestClient(request: NextRequest, pending: PendingCookie[]): SupabaseClient {
  const jar: CookieJar = {
    getAll: () => request.cookies.getAll().map((c) => ({ name: c.name, value: c.value })),
    setAll: (list) => {
      for (const c of list) pending.push(c);
    },
  };
  return supabaseServer(authConfig(), jar);
}

export function withCookies(res: NextResponse, pending: PendingCookie[]): NextResponse {
  for (const c of pending) res.cookies.set(c.name, c.value, c.options);
  res.headers.set('Cache-Control', 'private, no-store');
  return res;
}

let admin: SupabaseClient | null = null;

/** Dependencies of the login, or null when Telegram login is not configured or broken. */
export function telegramDeps(client: SupabaseClient): TgLoginDeps | null {
  let t: ReturnType<typeof telegramLoginConfig>;
  try {
    t = telegramLoginConfig();
  } catch {
    // Broken deployment: the route answers 503, the e-mail login keeps working.
    return null;
  }
  if (!t) return null;
  admin ??= createClient(authConfig().supabaseUrl, t.serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return { botToken: t.botToken, initDataMaxAgeSec: t.initDataMaxAgeSec, db: db(), admin, client, now: () => new Date() };
}

/** The body as text, at most `max` bytes (null when longer or unreadable). */
export async function readCapped(request: NextRequest, max: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > max) return null;
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString('utf8');
}
