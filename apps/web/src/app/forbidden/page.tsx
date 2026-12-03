import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import { brand } from '@mpdash/queries/brand';

import { LogoMark } from '@/components/logo.tsx';
import { getViewer } from '@/lib/session.ts';

import { signOut } from '../login/actions.ts';

export const metadata: Metadata = { title: 'Нет доступа' };

export default async function ForbiddenPage() {
  const viewer = await getViewer();
  if (viewer.kind === 'anonymous') redirect('/login');
  if (viewer.kind === 'allowed') redirect('/');
  return (
    <main className="auth-wrap">
      <div className="auth-card">
        <div className="auth-logo">
          <LogoMark size={56} />
          <b>{brand.name}</b>
        </div>
        <h1>Нет доступа</h1>
        <p>
          Учётная запись <b>{viewer.email}</b> не входит в список пользователей кабинета. Доступ выдаёт владелец.
        </p>
        <p className="muted small">Вход через Telegram: нажмите «{brand.bot.buttonRequest}» в боте {brand.name}.</p>
        <form action={signOut}>
          <button type="submit" className="btn secondary">
            Выйти
          </button>
        </form>
      </div>
    </main>
  );
}
