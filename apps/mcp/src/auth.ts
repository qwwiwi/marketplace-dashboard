// OAuth 2.1 resource server side of the MCP server (docs/architecture.md 6.2, 6.5).
// Supabase Auth (GoTrue) is the authorization server; this module only checks its access
// tokens: signature by the GoTrue JWKS (asymmetric keys only), `iss`, `aud` = our resource URI
// (set by the Custom Access Token Hook of migration 0017 for OAuth clients), `exp`, a
// `client_id` listed in app.mcp_client (0018; a token of an MCP client, not a web session or
// another OAuth client), then the user: in the
// owner's allowlist from the environment AND in app.allowed_user. The token is never passed
// on: the database is read with the service's own role mpdash_mcp (0018).
import { createRemoteJWKSet, errors, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { z } from 'zod';

import type { Db } from '@mpdash/queries';
import { marketplaceShortNames } from '@mpdash/queries/marketplaces';

export const SCOPES = ['openid', 'email'] as const;

export interface McpPrincipal {
  userId: string;
  email: string;
  clientId: string;
  /** Key of the device login (device.ts); absent for an OAuth token. */
  keyId?: string;
  /** Device name of that key (the journal shows it). */
  name?: string;
}

/** A refused key that exists in the database: the journal records the refusal under its name. */
export interface SeenKey {
  keyId: string;
  name: string;
}

export type TokenCheck =
  | { ok: true; principal: McpPrincipal }
  | { ok: false; status: 401; error: 'invalid_token'; description: string; seen?: SeenKey }
  | { ok: false; status: 403; error: 'access_denied'; description: string; seen?: SeenKey }
  | { ok: false; status: 503; error: 'temporarily_unavailable'; description: string };

export type TokenVerifier = (token: string) => Promise<TokenCheck>;

export interface VerifierOptions {
  jwks: JWTVerifyGetKey;
  issuer: string;
  /** Required `aud` (exact match): the canonical URI of this MCP server. */
  audience: string;
  /** User ids (`sub`) of the owner's allowlist (MPDASH_MCP_ALLOWED_USERS); e-mails are not accepted. */
  allowedUsers: readonly string[];
  /** mpdash_mcp: app.is_mcp_client, app.mcp_allowed_user (0018). */
  db: Db;
}

/** GoTrue's key set could not be used (unreachable, HTTP error, not JSON, no keys): 503, never 401. */
export class KeysUnavailable extends Error {}

export function remoteJwks(url: string): JWTVerifyGetKey {
  const set = createRemoteJWKSet(new URL(url), { timeoutDuration: 3000, cooldownDuration: 30_000 });
  return async (header, token) => {
    try {
      return await set(header, token);
    } catch (e) {
      // Only a lookup in a usable, non-empty key set is the token's fault (unknown or ambiguous
      // kid -> 401). jose reports HTTP 5xx and bad JSON as a bare JOSEError and an empty set as
      // JWKSNoMatchingKey; both mean the authorization server is broken, so the token is kept.
      const usable = (set.jwks()?.keys.length ?? 0) > 0;
      if (usable && (e instanceof errors.JWKSNoMatchingKey || e instanceof errors.JWKSMultipleMatchingKeys)) throw e;
      throw new KeysUnavailable('authorization server keys unavailable', { cause: e });
    }
  };
}

const Claims = z.object({
  sub: z.string().uuid(),
  email: z.string().min(3).max(320),
  client_id: z.string().min(1).max(200),
  role: z.literal('authenticated'),
  is_anonymous: z.boolean().optional(),
});

const invalid = (description: string): TokenCheck => ({ ok: false, status: 401, error: 'invalid_token', description });
const denied = (description: string): TokenCheck => ({ ok: false, status: 403, error: 'access_denied', description });

export function createTokenVerifier(o: VerifierOptions): TokenVerifier {
  const allowed = new Set(o.allowedUsers.map((u) => u.toLowerCase()));
  return async (token) => {
    let payload: unknown;
    try {
      ({ payload } = await jwtVerify(token, o.jwks, {
        issuer: o.issuer,
        audience: o.audience,
        algorithms: ['ES256', 'RS256'],
        requiredClaims: ['exp', 'sub'],
      }));
    } catch (e) {
      // GoTrue's JWKS unreachable or broken: the token may be fine, the client must keep it.
      if (
        e instanceof KeysUnavailable ||
        e instanceof errors.JWKSTimeout ||
        e instanceof errors.JWKSInvalid ||
        !(e instanceof errors.JOSEError)
      ) {
        return { ok: false, status: 503, error: 'temporarily_unavailable', description: 'authorization server keys unavailable, retry later' };
      }
      // Bad signature, other issuer or audience (a web session has aud=authenticated),
      // expired, HS256, unknown key: one answer, no details.
      return invalid('the access token is invalid, expired or not issued for this server');
    }
    const c = Claims.safeParse(payload);
    if (!c.success || c.data.is_anonymous === true) {
      return invalid('the access token was not issued to an OAuth client of this server');
    }
    const { sub, email, client_id: clientId } = c.data;
    if (!allowed.has(sub.toLowerCase())) {
      return denied('this account has no access to the MCP server');
    }
    // One round trip: the OAuth client must be an MCP client (app.mcp_client, F1 – the same
    // list the hook of 0018 uses) and the user an allowed user bound to this sub.
    const [row] = await o.db<{ client_ok: boolean; user_email: string | null }[]>`
      select app.is_mcp_client(${clientId}) as client_ok,
             (select user_email from app.mcp_allowed_user(${sub}::uuid, ${email}) limit 1) as user_email`;
    if (!row?.client_ok) return invalid('the access token was not issued to an OAuth client of this server');
    if (row.user_email === null) return denied('this account has no access to the MCP server');
    return { ok: true, principal: { userId: sub, email: row.user_email, clientId } };
  };
}

/** Bearer token from the Authorization header (scheme case-insensitive, RFC 9110 11.1). */
export function bearerOf(header: string | undefined): string | null {
  if (header === undefined) return null;
  return /^Bearer +([A-Za-z0-9._~+/-]{1,8192}=*)$/i.exec(header)?.[1] ?? null;
}

/** RFC 9728 well-known URL of the PRM for a resource (path inserted after /.well-known/...). */
export function prmUrl(resource: string): string {
  const u = new URL(resource);
  const path = u.pathname === '/' ? '' : u.pathname;
  return `${u.origin}/.well-known/oauth-protected-resource${path}`;
}

export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: string[];
  resource_name: string;
  resource_documentation: string;
}

export function protectedResourceMetadata(o: { resource: string; issuer: string; docs: string }): ProtectedResourceMetadata {
  return {
    resource: o.resource,
    authorization_servers: [o.issuer],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: `Marketplace analytics (${marketplaceShortNames(' + ')}), read-only`,
    resource_documentation: o.docs,
  };
}

/** WWW-Authenticate of a 401 (RFC 6750 3, RFC 9728 5.1). */
export function challenge(resource: string, error?: { error: string; description: string }): string {
  const parts = [`resource_metadata="${prmUrl(resource)}"`, `scope="${SCOPES.join(' ')}"`];
  if (error) parts.push(`error="${error.error}"`, `error_description="${error.description}"`);
  return `Bearer ${parts.join(', ')}`;
}
