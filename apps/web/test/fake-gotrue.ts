// A small stand-in for GoTrue (Supabase Auth) for tests and the e2e run: ES256-signed JWTs
// with a JWKS, the password and refresh_token grants, /user, /logout and the OAuth 2.1 server
// consent API (GET /oauth/authorizations/{id}, POST …/consent), the admin magic link
// (POST /admin/generate_link, service-role key only) and POST /verify of its token hash.
// Only what supabase-js calls from the web app; it records consent decisions so tests can prove what reached "GoTrue".
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, type JWK, SignJWT } from 'jose';

export interface FakeUser {
  id: string;
  email: string;
  password: string;
}

export interface FakeAuthorization {
  id: string;
  client: { id: string; name: string; uri: string; logo_uri: string };
  redirect_uri: string;
  scope: string;
  state: string;
  /** Set to a user id to simulate a consent given earlier (GET returns redirect_url). */
  consentedBy?: string;
  /** Override the redirect GoTrue returns (to test unsafe URLs). */
  redirectOverride?: string;
}

export interface FakeGoTrue {
  url: string;
  issuer: string;
  anonKey: string;
  /** The only bearer the admin API accepts. */
  serviceKey: string;
  users: FakeUser[];
  /** E-mails the admin API was asked a magic link for (what reached "GoTrue"). */
  magicLinks: string[];
  authorizations: Map<string, FakeAuthorization>;
  decisions: { id: string; action: string; userEmail: string }[];
  /** Signs an access token like GoTrue; `over` changes claims (aud, iss, client_id, ...). */
  token: (u: FakeUser, over?: Record<string, unknown>, expiresInSec?: number) => Promise<string>;
  close: () => Promise<void>;
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const t = Buffer.concat(chunks).toString('utf8');
  if (!t) return {};
  try {
    return JSON.parse(t);
  } catch {
    return {};
  }
}

function send(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(status === 204 ? undefined : JSON.stringify(data));
}

function field(v: unknown, k: string): string | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const x = (v as Record<string, unknown>)[k];
  return typeof x === 'string' ? x : undefined;
}

export async function startFakeGoTrue(opts: { users: FakeUser[]; issuer?: string; port?: number }): Promise<FakeGoTrue> {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const kid = randomBytes(8).toString('hex');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' };
  const refresh = new Map<string, FakeUser>();
  const authorizations = new Map<string, FakeAuthorization>();
  const decisions: FakeGoTrue['decisions'] = [];
  const serviceKey = `fake-service-${randomBytes(12).toString('hex')}`;
  const magic = new Map<string, FakeUser>();
  const magicLinks: string[] = [];
  let issuer = opts.issuer ?? '';

  const token = async (u: FakeUser, over: Record<string, unknown> = {}, expiresInSec = 3600) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      aud: 'authenticated',
      sub: u.id,
      email: u.email,
      role: 'authenticated',
      is_anonymous: false,
      session_id: randomUUID(),
      aal: 'aal1',
      ...over,
    })
      .setProtectedHeader({ alg: 'ES256', kid, typ: 'JWT' })
      .setIssuedAt(now)
      .setExpirationTime(now + expiresInSec)
      .sign(privateKey);
  };

  const session = async (u: FakeUser) => {
    const rt = randomBytes(16).toString('hex');
    refresh.set(rt, u);
    return {
      access_token: await token(u),
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: rt,
      user: { id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, app_metadata: {}, user_metadata: {}, created_at: new Date(0).toISOString() },
    };
  };

  // The bearer's user: the fake trusts its own tokens by subject (signature is the app's job).
  const bearerUser = (req: IncomingMessage): FakeUser | null => {
    const h = req.headers.authorization ?? '';
    const t = h.startsWith('Bearer ') ? h.slice(7) : '';
    const part = t.split('.')[1];
    if (!part) return null;
    try {
      const sub = field(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')), 'sub');
      return opts.users.find((u) => u.id === sub) ?? null;
    } catch {
      return null;
    }
  };

  const redirectFor = (a: FakeAuthorization, action: 'approve' | 'deny'): string => {
    if (a.redirectOverride) return a.redirectOverride;
    const u = new URL(a.redirect_uri);
    if (action === 'approve') u.searchParams.set('code', randomBytes(12).toString('hex'));
    else u.searchParams.set('error', 'access_denied');
    u.searchParams.set('state', a.state);
    return u.toString();
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const p = url.pathname;
      if (req.method === 'GET' && p === '/auth/v1/.well-known/jwks.json') return send(res, 200, { keys: [jwk] });
      if (req.method === 'POST' && p === '/auth/v1/token') {
        const b = await body(req);
        const grant = url.searchParams.get('grant_type');
        if (grant === 'password') {
          const u = opts.users.find((x) => x.email === field(b, 'email') && x.password === field(b, 'password'));
          if (!u) return send(res, 400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
          return send(res, 200, await session(u));
        }
        if (grant === 'refresh_token') {
          const u = refresh.get(field(b, 'refresh_token') ?? '');
          if (!u) return send(res, 400, { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
          return send(res, 200, await session(u));
        }
        return send(res, 400, { code: 400, error_code: 'unsupported_grant_type', msg: 'unsupported' });
      }
      if (req.method === 'POST' && p === '/auth/v1/admin/generate_link') {
        if (req.headers.authorization !== `Bearer ${serviceKey}`) return send(res, 401, { code: 401, error_code: 'not_admin', msg: 'not admin' });
        const b = await body(req);
        if (field(b, 'type') !== 'magiclink') return send(res, 400, { code: 400, error_code: 'validation_failed', msg: 'type' });
        const email = (field(b, 'email') ?? '').toLowerCase();
        magicLinks.push(email);
        const u = opts.users.find((x) => x.email.toLowerCase() === email);
        // DISABLE_SIGNUP=true: no user is created for an unknown address.
        if (!u) return send(res, 422, { code: 422, error_code: 'signup_disabled', msg: 'Signups not allowed for this instance' });
        const hashed = randomBytes(28).toString('hex');
        magic.set(hashed, u);
        return send(res, 200, {
          id: u.id,
          aud: 'authenticated',
          role: 'authenticated',
          email: u.email,
          app_metadata: {},
          user_metadata: {},
          action_link: `http://fake/auth/v1/verify?token=${hashed}&type=magiclink`,
          email_otp: '123456',
          hashed_token: hashed,
          redirect_to: 'http://fake/',
          verification_type: 'magiclink',
        });
      }
      const adminUser = /^\/auth\/v1\/admin\/users\/([^/]+)$/.exec(p);
      if (req.method === 'GET' && adminUser) {
        if (req.headers.authorization !== `Bearer ${serviceKey}`) return send(res, 401, { code: 401, error_code: 'not_admin', msg: 'not admin' });
        const u = opts.users.find((x) => x.id === decodeURIComponent(adminUser[1] ?? ''));
        if (!u) return send(res, 404, { code: 404, error_code: 'user_not_found', msg: 'User not found' });
        return send(res, 200, { id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, app_metadata: {}, user_metadata: {} });
      }
      if (req.method === 'POST' && p === '/auth/v1/verify') {
        const b = await body(req);
        const hashed = field(b, 'token_hash') ?? '';
        const u = field(b, 'type') === 'magiclink' ? magic.get(hashed) : undefined;
        if (!u) return send(res, 403, { code: 403, error_code: 'otp_expired', msg: 'Email link is invalid or has expired' });
        magic.delete(hashed);
        return send(res, 200, await session(u));
      }
      if (req.method === 'GET' && p === '/auth/v1/user') {
        const u = bearerUser(req);
        if (!u) return send(res, 401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' });
        return send(res, 200, { id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, app_metadata: {}, user_metadata: {} });
      }
      if (req.method === 'POST' && p === '/auth/v1/logout') return send(res, 204, null);
      const m = /^\/auth\/v1\/oauth\/authorizations\/([^/]+)(\/consent)?$/.exec(p);
      if (m) {
        const u = bearerUser(req);
        if (!u) return send(res, 401, { code: 401, error_code: 'no_authorization', msg: 'no session' });
        const a = authorizations.get(decodeURIComponent(m[1] ?? ''));
        if (!a) return send(res, 404, { code: 404, error_code: 'oauth_authorization_not_found', msg: 'not found' });
        if (req.method === 'GET' && !m[2]) {
          if (a.consentedBy === u.id) return send(res, 200, { redirect_url: redirectFor(a, 'approve') });
          return send(res, 200, {
            authorization_id: a.id,
            redirect_uri: a.redirect_uri,
            client: a.client,
            user: { id: u.id, email: u.email },
            scope: a.scope,
          });
        }
        if (req.method === 'POST' && m[2]) {
          const action = field(await body(req), 'action');
          if (action !== 'approve' && action !== 'deny') return send(res, 400, { code: 400, error_code: 'validation_failed', msg: 'action' });
          decisions.push({ id: a.id, action, userEmail: u.email });
          authorizations.delete(a.id);
          return send(res, 200, { redirect_url: redirectFor(a, action) });
        }
      }
      return send(res, 404, { code: 404, msg: 'not found' });
    })().catch(() => send(res, 500, { code: 500, msg: 'fake failure' }));
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  issuer ||= `${url}/auth/v1`;
  return {
    url,
    issuer,
    // Shape of a Supabase public key; the fake does not check it.
    anonKey: `fake-anon-${randomBytes(12).toString('hex')}`,
    serviceKey,
    users: opts.users,
    magicLinks,
    authorizations,
    decisions,
    token,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function demoAuthorization(id: string, over: Partial<FakeAuthorization> = {}): FakeAuthorization {
  return {
    id,
    client: { id: randomUUID(), name: 'Claude Code', uri: 'https://claude.ai', logo_uri: '' },
    redirect_uri: 'http://localhost:53682/callback',
    scope: 'openid email',
    state: 'st-1',
    ...over,
  };
}
