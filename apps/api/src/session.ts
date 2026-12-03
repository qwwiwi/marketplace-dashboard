// Web session for /api/docs and /api/v1/openapi.json (docs/architecture.md 4.1, 5.1): the
// Supabase Auth session cookie of the web app on the same domain. The access token is checked
// by the JWKS of our GoTrue (issuer, audience `authenticated`, expiry), then the e-mail must be
// an allowed user (app.allowed_user_by_email, mpdash_read) and the token's subject the account that
// has this e-mail in GoTrue now: the signing keys outlive a database (deploy/shared/leave-demo.sh), and
// mpdash_read cannot read app.allowed_user.auth_user_id. The API never refreshes a session:
// an expired token is a 401 until the web app refreshes the cookie.
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { z } from 'zod';

import type { Db } from '@mpdash/queries';

export interface SessionUser {
  email: string;
}

export type SessionVerifier = (cookieHeader: string | undefined) => Promise<SessionUser | null>;

export interface SessionOptions {
  /** JWKS of GoTrue, e.g. http://auth:9999/.well-known/jwks.json inside the compose network. */
  jwks: JWTVerifyGetKey;
  issuer: string;
  /** @supabase/ssr cookie: sb-<first label of the Supabase URL host>-auth-token. */
  cookieName: string;
  db: Db;
  /** The account a token belongs to, as GoTrue has it now; null – it is gone or GoTrue does not answer. */
  account: (token: string) => Promise<Account | null>;
}

const Account = z.object({ id: z.string(), email: z.string() });
type Account = z.infer<typeof Account>;

export function remoteJwks(url: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(url), { timeoutDuration: 3000, cooldownDuration: 30_000 });
}

/** GET /user of the GoTrue that serves this JWKS URL (…/.well-known/jwks.json). */
export function remoteAccount(jwksUrl: string): SessionOptions['account'] {
  const url = new URL('../user', jwksUrl);
  return async (token) => {
    try {
      const r = await fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(3000) });
      const a = Account.safeParse(await r.json());
      return r.ok && a.success ? a.data : null;
    } catch {
      return null;
    }
  };
}

function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return out;
}

/** The cookie value: whole, or split by @supabase/ssr into `<name>.0`, `<name>.1`, ... */
export function sessionCookieValue(header: string | undefined, name: string): string | null {
  const c = parseCookies(header);
  const whole = c.get(name);
  if (whole) return whole;
  let joined = '';
  for (let i = 0; i < 16; i += 1) {
    const chunk = c.get(`${name}.${i}`);
    if (chunk === undefined) break;
    joined += chunk;
  }
  return joined || null;
}

const SessionJson = z.object({ access_token: z.string().min(1).max(8192) });

/** Access token from the cookie value: `base64-<base64url JSON>` (current) or URI-encoded JSON. */
export function accessTokenOf(value: string): string | null {
  let text: string;
  try {
    text = value.startsWith('base64-')
      ? Buffer.from(value.slice('base64-'.length), 'base64url').toString('utf8')
      : decodeURIComponent(value);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const s = SessionJson.safeParse(parsed);
  return s.success ? s.data.access_token : null;
}

export function createSessionVerifier(o: SessionOptions): SessionVerifier {
  return async (cookieHeader) => {
    const value = sessionCookieValue(cookieHeader, o.cookieName);
    if (!value) return null;
    const token = accessTokenOf(value);
    if (!token) return null;
    let email: unknown;
    let sub: string | undefined;
    try {
      const { payload } = await jwtVerify(token, o.jwks, {
        issuer: o.issuer,
        audience: 'authenticated',
        algorithms: ['ES256', 'RS256'],
        // jose checks exp only when present; GoTrue always sets exp and sub.
        requiredClaims: ['exp', 'sub'],
      });
      // Only a signed-in user, never an anonymous session.
      if (payload.role !== 'authenticated' || payload.is_anonymous === true) return null;
      email = payload.email;
      sub = payload.sub;
    } catch {
      return null;
    }
    if (typeof email !== 'string' || email.length === 0 || email.length > 320) return null;
    const rows = await o.db<{ user_email: string }[]>`select user_email from app.allowed_user_by_email(${email})`;
    const r = rows[0];
    if (!r) return null;
    const a = await o.account(token);
    return a !== null && a.id === sub && a.email.toLowerCase() === email.toLowerCase() ? { email: r.user_email } : null;
  };
}
