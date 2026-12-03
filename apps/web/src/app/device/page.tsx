// «Подключить устройство» (docs/api/cli-login.md): the verification_uri of the device login
// (RFC 8628). The link of the CLI carries ?code=…; the page only pre-fills it – the code is checked
// (and wrong codes counted) on «Продолжить», never on a GET, so a link cannot use up attempts.
import type { Metadata } from 'next';

import { normalizeUserCode } from '@mpdash/queries';
import { brand } from '@mpdash/queries/brand';

import { LogoMark } from '@/components/logo.tsx';
import { getViewer } from '@/lib/session.ts';

import { LoginForm } from '../login/login-form.tsx';
import { DeviceForm } from './device-form.tsx';

export const metadata: Metadata = { title: 'Подключить устройство' };

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <main className="auth-wrap">
      <div className="auth-card wide">
        <div className="auth-logo">
          <LogoMark size={56} />
          <div>
            <b>{brand.name}</b>
            <span className="muted small">Вход CLI и AI-агентов</span>
          </div>
        </div>
        {children}
      </div>
    </main>
  );
}

export default async function DevicePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const raw = Array.isArray(sp.code) ? sp.code[0] : sp.code;
  const code = normalizeUserCode(raw) ?? '';
  const viewer = await getViewer();
  if (viewer.kind === 'anonymous') {
    return (
      <Frame>
        <h1>Войдите, чтобы подключить устройство</h1>
        <p className="muted">Устройство или AI-агент просит доступ к аналитике. Сначала войдите в кабинет.</p>
        <LoginForm next={code ? `/device?code=${code}` : '/device'} />
      </Frame>
    );
  }
  if (viewer.kind === 'forbidden') {
    return (
      <Frame>
        <h1>Доступ запрещён</h1>
        <p className="notice error">Учётная запись {viewer.email} не входит в список пользователей кабинета и не может подключать устройства.</p>
      </Frame>
    );
  }
  return (
    <Frame>
      <DeviceForm initialCode={code} email={viewer.email} />
    </Frame>
  );
}
