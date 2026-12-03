// Server environment: the address of this deployment has no default (every seller has an own domain).
import { describe, expect, it } from 'vitest';

import { loadAuthConfig, loadPublicUrls } from '../src/lib/env.ts';

const KEY = { MPDASH_SUPABASE_ANON_KEY: 'k'.repeat(40) } as unknown as NodeJS.ProcessEnv;

describe('auth config', () => {
  it('needs MPDASH_AUTH_ISSUER', () => {
    expect(() => loadAuthConfig(KEY)).toThrow(/MPDASH_AUTH_ISSUER/);
    expect(loadAuthConfig({ ...KEY, MPDASH_AUTH_ISSUER: 'https://shop.seller.test/auth/v1' }).issuer).toBe('https://shop.seller.test/auth/v1');
  });
});

describe('public addresses (device login, CLI, «Подключения и API»)', () => {
  const env = (e: Record<string, string>) => e as unknown as NodeJS.ProcessEnv;
  const mcp = 'https://mcp.seller.test/mcp';

  it('the cabinet is MPDASH_PUBLIC_URL, else the origin of MPDASH_AUTH_ISSUER', () => {
    const issuer = 'https://shop.seller.test/auth/v1';
    expect(loadPublicUrls(env({ MPDASH_AUTH_ISSUER: issuer, MPDASH_MCP_PUBLIC_URL: mcp }))).toEqual({ web: 'https://shop.seller.test', mcp });
    expect(loadPublicUrls(env({ MPDASH_PUBLIC_URL: 'http://127.0.0.1:3000/x', MPDASH_AUTH_ISSUER: issuer, MPDASH_MCP_PUBLIC_URL: mcp })).web).toBe('http://127.0.0.1:3000');
  });

  it('there is no default: a link to an address of somebody else is never shown', () => {
    expect(() => loadPublicUrls(env({ MPDASH_MCP_PUBLIC_URL: mcp }))).toThrow(/MPDASH_PUBLIC_URL/);
    expect(() => loadPublicUrls(env({ MPDASH_PUBLIC_URL: 'https://shop.seller.test' }))).toThrow(/MPDASH_MCP_PUBLIC_URL/);
  });
});
