// Login CSRF guard of the Mini App login (lib/tg-nonce.ts): which /login navigations get the
// same-browser nonce cookie, its shape and its cookie flags.
import { describe, expect, it } from 'vitest';

import { isTgNonce, newTgNonce, nonceDecision, tgNonceCookieOptions } from '../src/lib/tg-nonce.ts';

describe('nonceDecision', () => {
  it('a navigation from another site never gets the nonce; Telegram (none) and this origin do', () => {
    expect(nonceDecision('cross-site')).toBe('clear');
    expect(nonceDecision('same-site')).toBe('clear');
    expect(nonceDecision('none')).toBe('set');
    expect(nonceDecision('same-origin')).toBe('set');
    expect(nonceDecision(null)).toBe('set');
  });

  it('nonce: 128 random bits, hex; Strict + HttpOnly cookie under /login', () => {
    const a = newTgNonce();
    expect(isTgNonce(a)).toBe(true);
    expect(a).not.toBe(newTgNonce());
    expect(isTgNonce(undefined)).toBe(false);
    expect(isTgNonce('x'.repeat(32))).toBe(false);
    expect(tgNonceCookieOptions(true)).toEqual({ httpOnly: true, sameSite: 'strict', secure: true, path: '/login', maxAge: 600 });
  });
});
