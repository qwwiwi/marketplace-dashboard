// OAuth consent for MCP (docs/architecture.md 6.5 step 4): the viewer comes from a real session
// cookie and app.allowed_user (mpdash_app), the consent calls go through supabase-js to the
// stand-in GoTrue. An allowed user can approve; anyone else sees only «Отказать», and a forged
// approve never reaches GoTrue.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { allowedUserByEmail, resolveViewer, type Viewer } from '../src/lib/auth.ts';
import { loadConsent, parseDetails, safeClientRedirect, submitConsent } from '../src/lib/consent.ts';
import type { AuthConfig } from '../src/lib/env.ts';
import { currentAccount, supabaseServer, verifiedClaims } from '../src/lib/supabase.ts';
import { gotrueConsentApi } from '../src/app/oauth/consent/api.ts';
import { demoAuthorization, type FakeGoTrue, type FakeUser, startFakeGoTrue } from './fake-gotrue.ts';
import { closeDb, Jar, OWNER, OWNER_ID, seed, STRANGER, type TestDb, testDb } from './helpers.ts';

const owner: FakeUser = { id: OWNER_ID, email: OWNER, password: 'owner-pass-1' };
const stranger: FakeUser = { id: '00000000-0000-4000-8000-0000000000a3', email: STRANGER, password: 'stranger-pass-1' };

let db: TestDb;
let gt: FakeGoTrue;
let cfg: AuthConfig;

beforeAll(async () => {
  db = testDb();
  if (!db.skip) await seed(db.admin);
  gt = await startFakeGoTrue({ users: [owner, stranger] });
  cfg = { supabaseUrl: gt.url, supabaseKey: gt.anonKey, issuer: gt.issuer, cookieName: 'sb-mpdash-auth-token', secureCookies: true };
});
afterAll(async () => {
  await gt?.close();
  if (db) await closeDb(db);
});
beforeEach(() => {
  gt.decisions.length = 0;
  gt.authorizations.clear();
});

/** A signed-in request: its viewer and the consent API bound to its session. */
async function as(u: FakeUser | null) {
  const jar = new Jar();
  const client = supabaseServer(cfg, jar);
  if (u) {
    const { error } = await client.auth.signInWithPassword({ email: u.email, password: u.password });
    expect(error).toBeNull();
  }
  const viewer: Viewer = await resolveViewer({
    getClaims: () => verifiedClaims(client),
    lookup: (email) => allowedUserByEmail(db.app, email),
    currentAccount: () => currentAccount(client),
    issuer: cfg.issuer,
    now: () => new Date(),
  });
  return { viewer, api: gotrueConsentApi(client) };
}

describe('consent: allowed user', () => {
  it('sees the client and can approve; the code goes back to the client redirect', async (t) => {
    if (db.skip) t.skip();
    gt.authorizations.set('auth-1', demoAuthorization('auth-1'));
    const { viewer, api } = await as(owner);
    expect(viewer.kind).toBe('allowed');
    const view = await loadConsent(viewer, 'auth-1', api);
    expect(view).toMatchObject({ kind: 'ask', canApprove: true, email: OWNER, details: { client: { name: 'Claude Code' }, redirect_uri: 'http://localhost:53682/callback', scope: 'openid email' } });
    const out = await submitConsent(viewer, 'auth-1', 'approve', api);
    expect(out.kind).toBe('redirect');
    const url = out.kind === 'redirect' ? new URL(out.url) : null;
    expect(url?.origin).toBe('http://localhost:53682');
    expect(url?.searchParams.get('code')).toMatch(/^[0-9a-f]{24}$/);
    expect(url?.searchParams.get('state')).toBe('st-1');
    expect(gt.decisions).toEqual([{ id: 'auth-1', action: 'approve', userEmail: OWNER }]);
  });

  it('can deny', async (t) => {
    if (db.skip) t.skip();
    gt.authorizations.set('auth-2', demoAuthorization('auth-2'));
    const { viewer, api } = await as(owner);
    const out = await submitConsent(viewer, 'auth-2', 'deny', api);
    expect(out.kind === 'redirect' && new URL(out.url).searchParams.get('error')).toBe('access_denied');
    expect(gt.decisions).toEqual([{ id: 'auth-2', action: 'deny', userEmail: OWNER }]);
  });

  it('a consent given earlier goes straight back to the client', async (t) => {
    if (db.skip) t.skip();
    gt.authorizations.set('auth-3', demoAuthorization('auth-3', { consentedBy: owner.id }));
    const { viewer, api } = await as(owner);
    const view = await loadConsent(viewer, 'auth-3', api);
    expect(view.kind).toBe('redirect');
  });
});

describe('consent: user outside app.allowed_user', () => {
  it('sees the request but cannot approve', async (t) => {
    if (db.skip) t.skip();
    gt.authorizations.set('auth-4', demoAuthorization('auth-4'));
    const { viewer, api } = await as(stranger);
    expect(viewer).toEqual({ kind: 'forbidden', email: STRANGER });
    const view = await loadConsent(viewer, 'auth-4', api);
    expect(view).toMatchObject({ kind: 'ask', canApprove: false, email: STRANGER });
  });

  it('a forged approve is refused and never reaches GoTrue', async (t) => {
    if (db.skip) t.skip();
    gt.authorizations.set('auth-5', demoAuthorization('auth-5'));
    const { viewer, api } = await as(stranger);
    expect(await submitConsent(viewer, 'auth-5', 'approve', api)).toEqual({ kind: 'refused' });
    expect(gt.decisions).toEqual([]);
    expect(gt.authorizations.has('auth-5')).toBe(true);
  });

  it('can deny, so the client gets access_denied', async (t) => {
    if (db.skip) t.skip();
    gt.authorizations.set('auth-6', demoAuthorization('auth-6'));
    const { viewer, api } = await as(stranger);
    const out = await submitConsent(viewer, 'auth-6', 'deny', api);
    expect(out.kind === 'redirect' && new URL(out.url).searchParams.get('error')).toBe('access_denied');
    expect(gt.decisions).toEqual([{ id: 'auth-6', action: 'deny', userEmail: STRANGER }]);
  });

  it('an earlier consent is not followed for them', async (t) => {
    if (db.skip) t.skip();
    gt.authorizations.set('auth-7', demoAuthorization('auth-7', { consentedBy: stranger.id }));
    const { viewer, api } = await as(stranger);
    expect(await loadConsent(viewer, 'auth-7', api)).toEqual({ kind: 'forbidden', email: STRANGER });
  });
});

describe('consent: other cases', () => {
  it('without a session asks to log in and cannot decide', async () => {
    gt.authorizations.set('auth-8', demoAuthorization('auth-8'));
    const { viewer, api } = await as(null);
    expect(viewer.kind).toBe('anonymous');
    expect(await loadConsent(viewer, 'auth-8', api)).toEqual({ kind: 'login' });
    expect(await submitConsent(viewer, 'auth-8', 'approve', api)).toEqual({ kind: 'login' });
    expect(gt.decisions).toEqual([]);
  });

  it('rejects malformed ids and actions before calling GoTrue', async (t) => {
    if (db.skip) t.skip();
    const { viewer, api } = await as(owner);
    for (const bad of [undefined, '', '../../admin/users', 'a b', 'x'.repeat(129)]) {
      expect(await loadConsent(viewer, bad, api)).toEqual({ kind: 'invalid' });
    }
    expect(await submitConsent(viewer, 'auth-9', 'grant', api)).toEqual({ kind: 'invalid' });
    expect(gt.decisions).toEqual([]);
  });

  it('an unknown or used authorization is an error', async (t) => {
    if (db.skip) t.skip();
    const { viewer, api } = await as(owner);
    expect(await loadConsent(viewer, 'missing', api)).toEqual({ kind: 'error' });
    expect(await submitConsent(viewer, 'missing', 'approve', api)).toEqual({ kind: 'error' });
  });

  it('an unsafe redirect from the server is not followed', async (t) => {
    if (db.skip) t.skip();
    gt.authorizations.set('auth-10', demoAuthorization('auth-10', { redirectOverride: 'javascript:alert(1)' }));
    const { viewer, api } = await as(owner);
    expect(await submitConsent(viewer, 'auth-10', 'approve', api)).toEqual({ kind: 'error' });
  });

  it('client redirect rules', () => {
    expect(safeClientRedirect('https://claude.ai/api/mcp/auth_callback?code=1')).toBe('https://claude.ai/api/mcp/auth_callback?code=1');
    expect(safeClientRedirect('http://localhost:5555/callback?code=1')).toBe('http://localhost:5555/callback?code=1');
    expect(safeClientRedirect('http://127.0.0.1:5555/cb')).toBe('http://127.0.0.1:5555/cb');
    expect(safeClientRedirect('http://evil.example/cb')).toBeNull();
    expect(safeClientRedirect('javascript:alert(1)')).toBeNull();
    expect(safeClientRedirect('https://user:pw@evil.example/')).toBeNull();
    expect(safeClientRedirect('/relative')).toBeNull();
    expect(parseDetails({ nonsense: true })).toEqual({ kind: 'error' });
  });
});
