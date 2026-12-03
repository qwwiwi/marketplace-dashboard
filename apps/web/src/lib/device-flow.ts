// OAuth endpoints of the device login (RFC 8628, docs/api/cli-login.md): POST /oauth/device/code,
// POST /oauth/token (device_code grant), POST /oauth/revoke (RFC 7009). Called by the CLI and AI
// agents, never by a browser page: no cookies are read, no CORS headers are sent. Pure handlers
// with injected dependencies (route.ts files wire them; tests call them with a real database).
// Bodies: application/x-www-form-urlencoded (RFC 6749) or JSON, at most 4 KB.
//
// Every handler first checks the edge secret (the proxy matcher skips prefetch-marked requests),
// then its in-memory limits by address bucket (IPv4, IPv6 /64 – addressBucket()), and only then reads the body or touches the database. Separate quotas: starts
// (per bucket and per wider network), invalid grants of /oauth/token, failed revocations of
// /oauth/revoke – a client that guessed device codes can still revoke its own key.
//
// The database: the routes pass a pool of their own (lib/db.ts deviceDb, 2 connections), so the
// OAuth endpoints can never take the cabinet's pool, and every handler enters an in-memory gate
// (DEVICE_DB_SLOTS calls at once) before its first query – past it, 503 at once instead of a
// growing queue. The SQL functions wait for a lock at most 1 s (0025), then 503 «busy» too.
//
// /oauth/revoke: a key that is really revoked never counts toward
// the shared per-/64 quota of failed revocations. When that quota is used up (a neighbour of
// the /64 sent made-up tokens), a well-formed token still gets one revocation attempt on a
// small quota of its exact address (revokeExact): a valid key is revoked and gives the slot back.
import {
  addressBucket,
  addressWide,
  cleanClientName,
  DEVICE_CLIENT_ID,
  DEVICE_GRANT,
  DEVICE_SCOPE,
  pollDeviceToken,
  revokeKeyByValue,
  type Sql,
  startDeviceAuth,
} from '@mpdash/queries';
import { EDGE_HEADER, edgeAllowed } from '@mpdash/queries/edge';

import { clientKey, LoginLimiter } from './login-limit.ts';

export const MAX_BODY = 4096;
/** Unknown device codes per address bucket before 429 (10 minutes). */
export const MAX_BAD_GRANTS = 30;
/** Revocations of unknown or already revoked tokens per address bucket before 429 (10 minutes). */
export const MAX_BAD_REVOKES = 30;
/** POST /oauth/device/code per address bucket / per wider network (IPv4 /24, IPv6 /48) in 10 minutes. */
export const MAX_STARTS_BUCKET = 10;
export const MAX_STARTS_WIDE = 30;
/** Revocation attempts per exact address once its /64 used up MAX_BAD_REVOKES (10 minutes). */
export const MAX_REVOKES_EXACT = 10;
/** OAuth handler calls that may use the database at once (pool of 2 + a short queue). */
export const DEVICE_DB_SLOTS = 6;

/** Counter of calls in flight: `enter` false – full, the caller answers 503 at once. */
export class Gate {
  private n = 0;
  constructor(readonly max: number) {}
  enter(): boolean {
    if (this.n >= this.max) return false;
    this.n += 1;
    return true;
  }
  leave(): void {
    this.n = Math.max(0, this.n - 1);
  }
  get inFlight(): number {
    return this.n;
  }
}

/** In-memory limiters of the OAuth endpoints, one set per server process. */
export interface DeviceLimiters {
  /** Invalid grants of /oauth/token. */
  grants: LoginLimiter;
  /** Failed revocations of /oauth/revoke (own quota). */
  revokes: LoginLimiter;
  /** Revocation attempts by exact address once the /64 quota is used up. */
  revokeExact: LoginLimiter;
  /** Database calls of the OAuth handlers in flight. */
  db: Gate;
  /** Every start of /oauth/device/code, by bucket and by wider network (before the database). */
  starts: LoginLimiter;
  startsWide: LoginLimiter;
}

export function newDeviceLimiters(): DeviceLimiters {
  return {
    grants: new LoginLimiter(MAX_BAD_GRANTS),
    revokes: new LoginLimiter(MAX_BAD_REVOKES),
    revokeExact: new LoginLimiter(MAX_REVOKES_EXACT),
    db: new Gate(DEVICE_DB_SLOTS),
    starts: new LoginLimiter(MAX_STARTS_BUCKET),
    startsWide: new LoginLimiter(MAX_STARTS_WIDE),
  };
}

export interface DeviceFlowDeps {
  db: Sql;
  /** Public origin of the cabinet, e.g. https://mpdash.example.com (MPDASH_PUBLIC_URL). */
  publicUrl: string;
  /** Public MCP endpoint (MPDASH_MCP_PUBLIC_URL): the CLI takes it from the token answer, never from its user. */
  mcpUrl: string;
  /** MPDASH_EDGE_SECRET: a request without it gets an empty 404 before anything else; undefined – no check. */
  edgeSecret: string | undefined;
  /** In memory, in front of the database (which limits starts and polls itself too). */
  limiters: DeviceLimiters;
  now?: () => number;
}

/** Empty 404 for a request that did not come through Caddy (same answer as the proxy's). */
function offEdge(req: Request, deps: DeviceFlowDeps): Response | null {
  return edgeAllowed(deps.edgeSecret, req.headers.get(EDGE_HEADER)) ? null : new Response(null, { status: 404 });
}

type Params = Map<string, string>;

function json(status: number, body: Record<string, unknown>, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', pragma: 'no-cache', ...extra },
  });
}

function oauthError(status: number, error: string, description: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
  return json(status, { error, error_description: description, ...extra }, headers);
}

/** Request parameters; null – malformed, too big or a repeated parameter (RFC 6749 3.1). */
export async function readParams(req: Request): Promise<Params | null> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY) return null;
  // Read at most MAX_BODY bytes: a chunked body without Content-Length is cut, not buffered whole.
  let text = '';
  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } catch {
      return null;
    }
    text = Buffer.concat(chunks).toString('utf8');
  }
  const type = (req.headers.get('content-type') ?? '').toLowerCase();
  const out: Params = new Map();
  if (type.startsWith('application/json')) {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
    for (const [k, v] of Object.entries(body)) {
      if (typeof v === 'string') out.set(k, v);
      else if (v !== null && v !== undefined) return null;
    }
    return out;
  }
  if (type.startsWith('application/x-www-form-urlencoded') || type === '') {
    for (const [k, v] of new URLSearchParams(text)) {
      if (out.has(k)) return null;
      out.set(k, v);
    }
    return out;
  }
  return null;
}

/** Exact client address: shown and journaled, never a limiter key. */
const ipOf = (req: Request): string => clientKey(req.headers.get('x-forwarded-for'));
/** Limiter key: the bucket of the address (IPv4, IPv6 /64). */
const bucketOf = (ip: string): string => (ip === 'unknown' ? ip : addressBucket(ip));

const tooManyStarts = (): Response =>
  oauthError(429, 'slow_down', 'too many logins from this address, retry in 10 minutes', {}, { 'retry-after': '600' });

/** 503: the login queue or the database of the device login is busy; the cabinet itself is not. */
const busy = (): Response => oauthError(503, 'temporarily_unavailable', 'the login service is busy, retry in a minute', {}, { 'retry-after': '60' });

/** Runs `fn` inside the database gate; null – the gate is full (answer busy()). */
async function gated<T>(deps: DeviceFlowDeps, fn: () => Promise<T>): Promise<T | null> {
  if (!deps.limiters.db.enter()) return null;
  try {
    return await fn();
  } finally {
    deps.limiters.db.leave();
  }
}

/** POST /oauth/device/code */
export async function deviceCodeEndpoint(req: Request, deps: DeviceFlowDeps): Promise<Response> {
  const off = offEdge(req, deps);
  if (off) return off;
  const now = (deps.now ?? Date.now)();
  const ip = ipOf(req);
  const bucket = `start:${bucketOf(ip)}`;
  const wide = `wide:${ip === 'unknown' ? ip : addressWide(ip)}`;
  // Both windows are checked before either counts: a refused start uses up neither.
  if (!deps.limiters.starts.allowed(bucket, now) || !deps.limiters.startsWide.allowed(wide, now)) return tooManyStarts();
  deps.limiters.starts.fail(bucket, now);
  deps.limiters.startsWide.fail(wide, now);
  const p = await readParams(req);
  if (!p) return oauthError(400, 'invalid_request', 'form-encoded or JSON body up to 4 KB, each parameter once');
  const clientId = p.get('client_id');
  if (clientId !== DEVICE_CLIENT_ID) return oauthError(400, 'invalid_client', `client_id must be ${DEVICE_CLIENT_ID}`);
  const scope = p.get('scope')?.trim() || DEVICE_SCOPE;
  if (scope !== DEVICE_SCOPE) return oauthError(400, 'invalid_scope', 'the only scope is "read" (read-only access)');
  const r = await gated(deps, () => startDeviceAuth(deps.db, { clientId, clientName: cleanClientName(p.get('client_name')), scope, ip }));
  // A full queue (per bucket, per wider network or overall), a lock not free within 1 s, a full
  // gate: 503 «повторите через минуту», and the in-memory start slots go back – retrying every
  // minute must not end in 429 for 10 minutes (the database counts nothing for a refused start).
  const giveBack = (): Response => {
    deps.limiters.starts.release(bucket, now);
    deps.limiters.startsWide.release(wide, now);
    return busy();
  };
  if (r === null) return giveBack();
  if (!r.ok) {
    if (r.error === 'slow_down') return tooManyStarts();
    if (r.error === 'busy') return giveBack();
    return oauthError(400, r.error, r.error === 'invalid_scope' ? 'the only scope is "read"' : 'unknown client');
  }
  const verification = new URL('/device', deps.publicUrl).toString();
  return json(200, {
    device_code: r.deviceCode,
    user_code: r.userCode,
    verification_uri: verification,
    verification_uri_complete: `${verification}?code=${r.userCode}`,
    expires_in: r.expiresIn,
    interval: r.interval,
  });
}

const DESCRIPTIONS = {
  authorization_pending: 'waiting for the user to approve the code',
  slow_down: 'polling too fast: wait the new interval',
  expired_token: 'the code expired: start the login again',
  access_denied: 'the user denied the request',
  invalid_grant: 'unknown or already used device_code',
} as const;

/** POST /oauth/token, grant_type urn:ietf:params:oauth:grant-type:device_code */
export async function tokenEndpoint(req: Request, deps: DeviceFlowDeps): Promise<Response> {
  const off = offEdge(req, deps);
  if (off) return off;
  const now = (deps.now ?? Date.now)();
  const ip = ipOf(req);
  const key = `grant:${bucketOf(ip)}`;
  // The slot is taken before the first await and given back unless the grant was invalid, so
  // parallel guesses cannot pass the limit together. A database error keeps it (fails closed).
  if (!deps.limiters.grants.take(key, now)) {
    return oauthError(429, 'slow_down', 'too many invalid grants from this address, retry later', {}, { 'retry-after': '600' });
  }
  const bad = (error: string, description: string): Response => {
    deps.limiters.grants.release(key, now);
    return oauthError(400, error, description);
  };
  const p = await readParams(req);
  if (!p) return bad('invalid_request', 'form-encoded or JSON body up to 4 KB, each parameter once');
  if (p.get('grant_type') !== DEVICE_GRANT) return bad('unsupported_grant_type', `only ${DEVICE_GRANT}`);
  if (p.get('client_id') !== DEVICE_CLIENT_ID) return bad('invalid_client', `client_id must be ${DEVICE_CLIENT_ID}`);
  const deviceCode = p.get('device_code');
  if (!deviceCode) return bad('invalid_request', 'device_code is required');
  const r = await gated(deps, () => pollDeviceToken(deps.db, deviceCode, ip));
  if (r === null || (!r.ok && r.error === 'busy')) {
    deps.limiters.grants.release(key, now);
    return busy();
  }
  if (r.ok || r.error !== 'invalid_grant') deps.limiters.grants.release(key, now);
  if (r.ok) {
    return json(200, {
      access_token: r.accessToken,
      token_type: 'Bearer',
      expires_in: Math.max(0, Math.floor((r.expiresAt.getTime() - now) / 1000)),
      scope: r.scope,
      // Extension field: where `mpdash mcp serve` sends the key.
      mcp_url: deps.mcpUrl,
    });
  }
  return oauthError(400, r.error, DESCRIPTIONS[r.error], r.interval ? { interval: r.interval } : {});
}

/** POST /oauth/revoke (RFC 7009): always 200 for a well-formed request, also for an unknown token. */
export async function revokeEndpoint(req: Request, deps: DeviceFlowDeps): Promise<Response> {
  const off = offEdge(req, deps);
  if (off) return off;
  const now = (deps.now ?? Date.now)();
  const ip = ipOf(req);
  const key = `revoke:${bucketOf(ip)}`;
  const exact = `revoke-exact:${ip}`;
  // Same as the grants: the slot first, given back when a key was really revoked. When the /64
  // quota is used up, the request takes a slot of its exact address instead: a
  // neighbour's made-up tokens cannot stop a valid key from being revoked.
  const quota = deps.limiters.revokes.take(key, now) ? { lim: deps.limiters.revokes, id: key } : deps.limiters.revokeExact.take(exact, now) ? { lim: deps.limiters.revokeExact, id: exact } : null;
  if (!quota) return oauthError(429, 'slow_down', 'too many requests from this address, retry later', {}, { 'retry-after': '600' });
  const p = await readParams(req);
  if (!p) {
    quota.lim.release(quota.id, now);
    return oauthError(400, 'invalid_request', 'form-encoded or JSON body up to 4 KB, each parameter once');
  }
  const token = p.get('token');
  if (!token) {
    quota.lim.release(quota.id, now);
    return oauthError(400, 'invalid_request', 'token is required');
  }
  if (!/^mpd_[0-9A-Za-z]{43}$/.test(token)) return json(200, {});
  const revoked = await gated(deps, () => revokeKeyByValue(deps.db, token, ip));
  if (revoked === null || revoked === 'busy') {
    quota.lim.release(quota.id, now);
    return busy();
  }
  if (revoked === true) quota.lim.release(quota.id, now);
  return json(200, {});
}

const holder = globalThis as typeof globalThis & { __mpdashDeviceLimiters?: DeviceLimiters };
/** One set of limiters per server process. */
export function deviceLimiters(): DeviceLimiters {
  holder.__mpdashDeviceLimiters ??= newDeviceLimiters();
  return holder.__mpdashDeviceLimiters;
}
