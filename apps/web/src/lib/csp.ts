// Content-Security-Policy in blocking mode: scripts only from this origin with
// the per-request nonce, no inline event handlers, no framing. The only third-party source is
// the Telegram Mini App script, named as an exact file; browsers that know 'strict-dynamic'
// ignore that entry and trust the script because the nonced code of this app inserts it. Card
// photos come from the marketplace CDNs: img-src allows their subdomains (lib/photo-hosts.ts).
// The policy of the first document stays while the router changes screens, so it does not
// depend on the data.
import { PHOTO_SOURCES } from './photo-hosts.ts';
import { TELEGRAM_SCRIPT_PATH } from './telegram.ts';

export function buildCsp(nonce: string, opts: { dev: boolean; upgradeInsecure: boolean }): string {
  const parts = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' ${TELEGRAM_SCRIPT_PATH}${opts.dev ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' 'nonce-${nonce}'`,
    `img-src 'self' data: ${PHOTO_SOURCES.join(' ')}`,
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
    "worker-src 'none'",
  ];
  if (opts.upgradeInsecure) parts.push('upgrade-insecure-requests');
  return parts.join('; ');
}

/** 128 random bits, base64. */
export function newNonce(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b));
}
