import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import { brand } from '@mpdash/queries/brand';
import { marketplaceShortNames } from '@mpdash/queries/marketplaces';

import { ResultHaptic } from '@/components/haptics.tsx';
import { LogoMark } from '@/components/logo.tsx';
import { describeScopes, loadConsent } from '@/lib/consent.ts';
import { getViewer, supabaseForRequest } from '@/lib/session.ts';

import { LoginForm } from '../../login/login-form.tsx';
import { gotrueConsentApi } from './api.ts';
import { ConsentForm } from './consent-form.tsx';

export const metadata: Metadata = { title: 'Доступ для приложения' };

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <main className="auth-wrap">
      <div className="auth-card wide">
        <div className="auth-logo">
          <LogoMark size={56} />
          <div>
            <b>{brand.name}</b>
            <span className="muted small">Доступ к данным через MCP</span>
          </div>
        </div>
        {children}
      </div>
    </main>
  );
}

export default async function ConsentPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const rawId = Array.isArray(sp.authorization_id) ? sp.authorization_id[0] : sp.authorization_id;
  const viewer = await getViewer();
  const client = await supabaseForRequest();
  const view = await loadConsent(viewer, rawId, gotrueConsentApi(client));

  switch (view.kind) {
    case 'redirect':
      // Consent given earlier (allowed user only): straight back to the client.
      return redirect(view.url);
    case 'invalid':
      return (
        <Frame>
          <h1>Неверная ссылка</h1>
          <p>В ссылке нет корректного запроса авторизации. Начните подключение в приложении заново.</p>
        </Frame>
      );
    case 'login':
      return (
        <Frame>
          <h1>Войдите, чтобы продолжить</h1>
          <p className="muted">Приложение запрашивает доступ к аналитике. Сначала войдите в кабинет.</p>
          <LoginForm next={`/oauth/consent?authorization_id=${encodeURIComponent(String(rawId))}`} />
        </Frame>
      );
    case 'error':
      return (
        <Frame>
          <h1>Запрос не найден</h1>
          <p>Запрос авторизации устарел или уже обработан. Начните подключение в приложении заново.</p>
        </Frame>
      );
    case 'forbidden':
      return (
        <Frame>
          <h1>Доступ запрещён</h1>
          <p className="notice error">
            Учётная запись {view.email} не входит в список пользователей кабинета и не может разрешать доступ приложениям.
          </p>
          <ConsentForm authorizationId={String(rawId)} canApprove={false} />
        </Frame>
      );
    case 'ask': {
      const d = view.details;
      const name = d.client.name?.trim() || 'Без названия';
      return (
        <Frame>
          {/* Reached right after signing in on this page. */}
          <ResultHaptic expects="login" kind="success" />
          <h1>Разрешить доступ приложению?</h1>
          <dl className="facts">
            <dt>Приложение</dt>
            <dd>
              <b>{name}</b>
            </dd>
            {d.client.uri ? (
              <>
                <dt>Сайт</dt>
                <dd className="url">{d.client.uri}</dd>
              </>
            ) : null}
            <dt>Адрес возврата</dt>
            <dd className="url">{d.redirect_uri}</dd>
            <dt>Учётная запись</dt>
            <dd>{view.email}</dd>
          </dl>
          <div>
            <p className="small muted">Приложение получит право:</p>
            <ul className="scopes">
              <li>{`читать аналитику продаж ${marketplaceShortNames(' и ')} через MCP (только чтение)`}</li>
              {describeScopes(d.scope).map((s) => (
                <li key={s.scope}>
                  {s.text} <span className="muted small">({s.scope})</span>
                </li>
              ))}
            </ul>
          </div>
          {view.canApprove ? (
            <p className="small muted">Разрешайте только приложениям, которые вы подключаете сами прямо сейчас.</p>
          ) : (
            <p className="notice error">
              Учётная запись {view.email} не входит в список пользователей кабинета. Разрешить доступ нельзя – только отказать.
            </p>
          )}
          <ConsentForm authorizationId={d.authorization_id} canApprove={view.canApprove} />
        </Frame>
      );
    }
  }
}
