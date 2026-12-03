// CSP: the Telegram script is allowed exactly, nothing else is loosened.
import { describe, expect, it } from 'vitest';

import { buildCsp } from '../src/lib/csp.ts';

describe('CSP with the Telegram script', () => {
  const csp = buildCsp('n0nce', { dev: false, upgradeInsecure: true });

  it('script-src names exactly the script file, no whole origin, no unsafe-*', () => {
    const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src '));
    expect(scriptSrc).toBe("script-src 'self' 'nonce-n0nce' 'strict-dynamic' https://telegram.org/js/telegram-web-app.js");
    expect(csp).not.toContain('unsafe-');
  });

  it('every other directive stays as strict as before', () => {
    expect(csp.split('; ').filter((d) => !d.startsWith('script-src '))).toEqual([
      "default-src 'self'",
      "style-src 'self' 'nonce-n0nce'",
      "img-src 'self' data: https://*.wbbasket.ru https://*.ozone.ru",
      "font-src 'self'",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "manifest-src 'self'",
      "worker-src 'none'",
      'upgrade-insecure-requests',
    ]);
  });
});
