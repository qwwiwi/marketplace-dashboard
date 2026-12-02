// Auth gate of the web app (docs/architecture.md 4.1): the Supabase session is checked on the
// server (claims verified by the JWKS of our GoTrue through auth.getClaims()), then the e-mail
// must be in app.allowed_user. Pure logic with injected dependencies, so the same code runs in
// pages, server actions and tests.
import { z } from 'zod';

import type { Db } from '@mpdash/queries';

export type Role = 'owner' | 'seller';

export type Viewer =
  | { kind: 'anonymous' }
  | { kind: 'forbidden'; email: string }
  | { kind: 'allowed'; email: string; role: Role };

const Audience = z.union([z.string(), z.array(z.string())]);

/** Claims of a web session token. OAuth tokens (client_id, aud of MCP) are not web sessions. */
const SessionClaims = z.object({
  iss: z.string(),
  aud: Audience,
  sub: z.string().min(1),
  exp: z.number(),
  role: z.string(),
  email: z.string().min(3).max(320).optional(),
  is_anonymous: z.boolean().optional(),
  client_id: z.string().optional(),
});

export type ClaimsCheck = { ok: true; email: string; sub: string } | { ok: false; reason: string };

/**
 * Checks claims that getClaims() already verified by signature and expiry: the issuer of our
 * GoTrue, audience `authenticated`, role authenticated, not anonymous, not an OAuth client
 * token, an e-mail present. `nowSec` is checked again so a cached token cannot outlive exp.
 */
export function checkSessionClaims(claims: unknown, issuer: string, nowSec: number): ClaimsCheck {
  const p = SessionClaims.safeParse(claims);
  if (!p.success) return { ok: false, reason: 'malformed' };
  const c = p.data;
  if (c.iss !== issuer) return { ok: false, reason: 'issuer' };
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes('authenticated')) return { ok: false, reason: 'audience' };
  if (c.role !== 'authenticated') return { ok: false, reason: 'role' };
  if (c.is_anonymous === true) return { ok: false, reason: 'anonymous' };
  if (c.client_id !== undefined) return { ok: false, reason: 'oauth_token' };
  if (c.exp <= nowSec) return { ok: false, reason: 'expired' };
  if (!c.email) return { ok: false, reason: 'no_email' };
  return { ok: true, email: c.email, sub: c.sub };
}

/** Allowed user by e-mail, case-insensitive (mpdash_app reads app.allowed_user, 0007). */
export async function allowedUserByEmail(db: Db, email: string): Promise<{ email: string; role: Role } | null> {
  const rows = await db<{ email: string; role: Role }[]>`
    select email, role from app.allowed_user where lower(email) = lower(${email}) limit 1`;
  const r = rows[0];
  return r ? { email: r.email, role: r.role } : null;
}

export interface ViewerDeps {
  /** Verified claims of the current session or null (no session, bad signature, expired). */
  getClaims: () => Promise<unknown>;
  lookup: (email: string) => Promise<{ email: string; role: Role } | null>;
  issuer: string;
  now: () => Date;
}

export async function resolveViewer(deps: ViewerDeps): Promise<Viewer> {
  let claims: unknown;
  try {
    claims = await deps.getClaims();
  } catch {
    return { kind: 'anonymous' };
  }
  if (claims === null || claims === undefined) return { kind: 'anonymous' };
  const c = checkSessionClaims(claims, deps.issuer, Math.floor(deps.now().getTime() / 1000));
  if (!c.ok) return { kind: 'anonymous' };
  const u = await deps.lookup(c.email);
  if (!u) return { kind: 'forbidden', email: c.email };
  return { kind: 'allowed', email: u.email, role: u.role };
}

/**
 * Where to go after login: only a local path of this site. Rejects absolute URLs,
 * protocol-relative `//host`, backslashes and control characters (open redirect).
 */
export function safeNextPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2000) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return '/';
  try {
    const u = new URL(raw, 'http://local.invalid');
    if (u.origin !== 'http://local.invalid') return '/';
    // Check the normalised path too: "/.//host" or "/a/..//host" become "//host".
    if (u.pathname.startsWith('//') || u.pathname.startsWith('/\\')) return '/';
    return `${u.pathname}${u.search}`;
  } catch {
    return '/';
  }
}
