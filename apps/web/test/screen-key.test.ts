// Cache keys of the screens: an answer that depends on «today» must not
// outlive the Moscow midnight, or «Сегодня» after 00:00 would show yesterday for up to the TTL.
import { describe, expect, it } from 'vitest';

import { screenKey } from '../src/lib/screen-key.ts';

const period = { period: 'today', compare: true, marketplace: 'all' };

describe('screenKey', () => {
  it('same loader, arguments and Moscow day: same key', () => {
    const a = screenKey('summary', period, new Date('2026-11-27T09:00:00Z'));
    const b = screenKey('summary', period, new Date('2026-11-27T20:59:59Z'));
    expect(a).toBe(b);
  });

  it('crossing the Moscow midnight changes the key (21:00 UTC = 00:00 MSK)', () => {
    const before = screenKey('summary', period, new Date('2026-11-27T20:59:59Z'));
    const after = screenKey('summary', period, new Date('2026-11-27T21:00:00Z'));
    expect(after).not.toBe(before);
    expect(after).toContain('2026-11-28');
    expect(before).toContain('2026-11-27');
  });

  it('the UTC midnight is not the boundary (it is 03:00 in Moscow)', () => {
    const a = screenKey('daily', period, new Date('2026-11-27T23:59:00Z'));
    const b = screenKey('daily', period, new Date('2026-11-28T00:01:00Z'));
    expect(a).toBe(b);
  });

  it('different loaders or arguments: different keys', () => {
    const now = new Date('2026-11-27T09:00:00Z');
    expect(screenKey('summary', period, now)).not.toBe(screenKey('daily', period, now));
    expect(screenKey('summary', period, now)).not.toBe(screenKey('summary', { ...period, marketplace: 'wb' }, now));
  });
});
