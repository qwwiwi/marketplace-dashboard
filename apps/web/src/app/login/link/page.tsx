import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import { brand } from '@mpdash/queries/brand';
import { verifyLoginToken } from '@mpdash/queries/login-link';

import { LogoMark } from '@/components/logo.tsx';
import { telegramLoginConfig } from '@/lib/env.ts';
import { getViewer } from '@/lib/session.ts';
import { LINK_TEXT, type TgLoginFailure } from '@/lib/tg-login.ts';

// The URL holds the token: Referer carries only the origin, never the path and query.
// Not no-referrer: then browsers send `Origin: null` with the form POST and the same-origin
// check of /login/link/confirm refuses it.
export const metadata: Metadata = { title: 'Вход по ссылке', referrer: 'strict-origin' };

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

function isFailure(v: string | undefined): v is TgLoginFailure {
  return v !== undefined && Object.hasOwn(LINK_TEXT, v);
}

/** Checks signature and expiry only; the token is used up by the POST of the button. */
function precheck(token: string): TgLoginFailure | null {
  let cfg: ReturnType<typeof telegramLoginConfig>;
  try {
    cfg = telegramLoginConfig();
  } catch {
    return 'unavailable';
  }
  if (!cfg) return 'unavailable';
  const c = verifyLoginToken(cfg.botToken, token, Math.floor(Date.now() / 1000));
  if (c.ok) return null;
  return c.reason === 'expired' ? 'expired' : 'invalid';
}

export default async function LinkLoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const viewer = await getViewer();
  if (viewer.kind === 'allowed') redirect('/');
  const e = first(sp.e);
  const token = first(sp.t);
  const problem: TgLoginFailure | null = isFailure(e) ? e : token ? precheck(token) : 'invalid';
  return (
    <main className="auth-wrap">
      <div className="auth-card">
        <div className="auth-logo">
          <LogoMark size={56} />
          <div>
            <b>{brand.name}</b>
            <span className="muted small">{brand.description}</span>
          </div>
        </div>
        <h1>Вход по ссылке</h1>
        {problem || !token ? (
          <>
            <p className="notice error" role="alert">
              {LINK_TEXT[problem ?? 'invalid']}
            </p>
            <a className="btn secondary" href="/login">
              Войти по почте и паролю
            </a>
          </>
        ) : (
          <form method="post" action="/login/link/confirm" className="form">
            <input type="hidden" name="t" value={token} />
            <p>Ссылка из бота {brand.name}. Она одноразовая: после входа её нельзя открыть снова.</p>
            <button type="submit" className="btn">
              Войти в кабинет
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
