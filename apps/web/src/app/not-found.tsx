import Link from 'next/link';
import { connection } from 'next/server';

import { brand } from '@mpdash/queries/brand';

// Rendered per request (not prerendered), so its scripts get the CSP nonce of the proxy.
export default async function NotFound() {
  await connection();
  return (
    <main className="auth-wrap">
      <div className="auth-card">
        <div className="auth-logo">
          <img src="/brand/icon-112.png" width={56} height={56} alt="" />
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
