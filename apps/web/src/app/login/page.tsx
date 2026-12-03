import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import { brand } from '@mpdash/queries/brand';

import { LogoMark } from '@/components/logo.tsx';
import { safeNextPath } from '@/lib/auth.ts';
import { telegramLoginConfig } from '@/lib/env.ts';
import { getViewer } from '@/lib/session.ts';

import { LoginForm } from './login-form.tsx';
import { TelegramLogin } from './telegram-login.tsx';

/** Telegram login is offered only when the deployment configured it (lib/env.ts). */
function telegramEnabled(): boolean {
  try {
    return telegramLoginConfig() !== null;
  } catch {
    return false;
  }
}

export const metadata: Metadata = { title: 'Вход' };

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const next = safeNextPath(Array.isArray(sp.next) ? sp.next[0] : sp.next);
  const viewer = await getViewer();
  if (viewer.kind === 'allowed') redirect(next);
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
        <h1>Вход</h1>
        {viewer.kind === 'forbidden' ? (
          <p className="notice">
            Учётная запись {viewer.email} не имеет доступа к кабинету. Войдите под другой почтой.
          </p>
        ) : null}
        <TelegramLogin next={next} enabled={telegramEnabled()}>
          <LoginForm next={next} />
        </TelegramLogin>
        <p className="muted small">Регистрация закрыта. Доступ выдаёт владелец.</p>
      </div>
    </main>
  );
}
