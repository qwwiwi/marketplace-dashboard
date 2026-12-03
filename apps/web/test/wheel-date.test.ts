// The calendar of the date wheel of «Товары» (e2e/products-filters.ts checks it in a browser).
import { describe, expect, it } from 'vitest';

import { clampDay } from '../src/lib/wheel-date.ts';

describe('the date wheel', () => {
  const today = '2026-11-29';

  it('takes the last day of a shorter month', () => {
    expect(clampDay({ y: 2026, m: 2, d: 31 }, today)).toBe('2026-02-28');
    expect(clampDay({ y: 2024, m: 2, d: 30 }, today)).toBe('2024-02-29');
  });

  it('never goes past today or before 2000', () => {
    expect(clampDay({ y: 2026, m: 12, d: 5 }, today)).toBe('2026-11-05');
    expect(clampDay({ y: 2026, m: 11, d: 30 }, today)).toBe(today);
    expect(clampDay({ y: 2027, m: 1, d: 1 }, today)).toBe('2026-01-01');
    expect(clampDay({ y: 1999, m: 5, d: 5 }, today)).toBe('2000-05-05');
  });
});
