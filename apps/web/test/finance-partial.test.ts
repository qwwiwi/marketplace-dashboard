// A finance field whose report is loaded for part of the period says so.
import { describe, expect, it } from 'vitest';

import { fin } from '../src/lib/format.ts';

describe('fin', () => {
  it('«неполные данные» for a partial report, «нет данных» without one, never 0 ₽', () => {
    expect(fin(null, true)).toBe('неполные данные');
    expect(fin(null)).toBe('нет данных');
    expect(fin(0, true)).toMatch(/^0\s₽$/u);
  });
});
