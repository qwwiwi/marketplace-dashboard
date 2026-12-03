import Link from 'next/link';
import { connection } from 'next/server';

import { brand } from '@mpdash/queries/brand';

import { LogoMark } from '@/components/logo.tsx';

// Rendered per request (not prerendered), so its scripts get the CSP nonce of the proxy.
export default async function NotFound() {
  await connection();
  return (
    <main className="auth-wrap">
      <div className="auth-card">
        <div className="auth-logo">
          <LogoMark size={56} />
          <b>{brand.name}</b>
        </div>
        <h1>Страница не найдена</h1>
        <p className="muted">Такой страницы нет или ссылка устарела.</p>
        <Link href="/" className="btn secondary" prefetch={false}>
          На сводку
        </Link>
      </div>
    </main>
  );
}
