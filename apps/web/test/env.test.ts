// Server environment: the address of this deployment has no default (every seller has an own domain).
import { describe, expect, it } from 'vitest';

import { loadAuthConfig } from '../src/lib/env.ts';

const KEY = { MPDASH_SUPABASE_ANON_KEY: 'k'.repeat(40) } as unknown as NodeJS.ProcessEnv;

describe('auth config', () => {
  it('needs MPDASH_AUTH_ISSUER', () => {
    expect(() => loadAuthConfig(KEY)).toThrow(/MPDASH_AUTH_ISSUER/);
    expect(loadAuthConfig({ ...KEY, MPDASH_AUTH_ISSUER: 'https://shop.seller.test/auth/v1' }).issuer).toBe('https://shop.seller.test/auth/v1');
  });
});
