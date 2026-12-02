import { describe, expect, it } from 'vitest';

import { clientKey, LoginLimiter } from '../src/lib/login-limit.ts';

describe('login limiter', () => {
  it('blocks an address after 10 failures for 10 minutes, others are not affected', () => {
    const l = new LoginLimiter();
    const t0 = 1_000_000;
    for (let i = 0; i < 10; i += 1) {
      expect(l.allowed('203.0.113.7', t0 + i)).toBe(true);
      l.fail('203.0.113.7', t0 + i);
    }
    expect(l.allowed('203.0.113.7', t0 + 20)).toBe(false);
    expect(l.allowed('198.51.100.1', t0 + 20)).toBe(true);
    expect(l.allowed('203.0.113.7', t0 + 10 * 60_000 + 10)).toBe(true);
  });

  it('a successful login clears the counter', () => {
    const l = new LoginLimiter(2, 60_000);
    l.fail('a', 1);
    l.succeed('a');
    l.fail('a', 2);
    expect(l.allowed('a', 3)).toBe(true);
  });

  it('client key is the first X-Forwarded-For address', () => {
    expect(clientKey('203.0.113.7, 10.0.0.2')).toBe('203.0.113.7');
    expect(clientKey('2001:db8::1')).toBe('2001:db8::1');
    expect(clientKey(null)).toBe('unknown');
    expect(clientKey('<script>')).toBe('unknown');
  });
});
