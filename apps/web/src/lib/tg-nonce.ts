// Binds POST /login/telegram to a login page this browser opened by itself (login CSRF).
// Telegram's script takes initData from the URL fragment, so a foreign site could send a
// visitor to /login#tgWebAppData=<the attacker's own initData> and log the visitor in as the
// attacker. The proxy therefore sets a SameSite=Strict cookie on GET /login only when the
// navigation did not come from another site (Fetch Metadata), and removes it when it did;
// the POST is accepted only with that cookie. Runs in the proxy: Web Crypto only.

export const TG_NONCE_COOKIE = 'mpdash-tgl';
const MAX_AGE_SEC = 600;

/**
 * `set` for a navigation the browser started itself (Telegram opening the Mini App: `none`) or
 * from this origin; `clear` for one from another site (`cross-site`, also `same-site`: other
 * hosts under the same domain are not trusted). No header (old WebViews): `set`.
 */
export function nonceDecision(secFetchSite: string | null): 'set' | 'clear' {
  return secFetchSite === null || secFetchSite === 'none' || secFetchSite === 'same-origin' ? 'set' : 'clear';
}

export function isTgNonce(value: string | undefined): boolean {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

export function newTgNonce(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Strict, HttpOnly, only under /login (the page and POST /login/telegram), 10 minutes. */
export function tgNonceCookieOptions(secure: boolean, maxAge = MAX_AGE_SEC) {
  return { httpOnly: true, sameSite: 'strict' as const, secure, path: '/login', maxAge };
}
