// OAuth consent for MCP clients (docs/architecture.md 6.4, 6.5 step 4). GoTrue (OAuth 2.1
// server, beta) redirects the browser to /oauth/consent?authorization_id=…; the page reads the
// request through the GoTrue consent API on the server and the user approves or denies.
// Rule: only a user from app.allowed_user can approve; anyone else can only deny. The check
// runs again on submit, so a forged form cannot approve. Pure logic with injected GoTrue calls.
import { z } from 'zod';

import type { Viewer } from './auth.ts';

export const AuthorizationId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const ConsentDetails = z.object({
  authorization_id: z.string(),
  redirect_uri: z.string(),
  client: z.object({
    id: z.string(),
    name: z.string().nullable().optional(),
    uri: z.string().nullable().optional(),
    logo_uri: z.string().nullable().optional(),
  }),
  user: z.object({ id: z.string(), email: z.string().nullable().optional() }).optional(),
  scope: z.string().default(''),
});
export type ConsentDetails = z.infer<typeof ConsentDetails>;

const RedirectOnly = z.object({ redirect_url: z.string() });

export type DetailsResult =
  | { kind: 'details'; details: ConsentDetails }
  | { kind: 'redirect'; url: string }
  | { kind: 'error' };

export interface ConsentApi {
  details: (authorizationId: string) => Promise<unknown>;
  decide: (authorizationId: string, action: 'approve' | 'deny') => Promise<unknown>;
}

/** Parses the answer of GET /oauth/authorizations/{id}: details or (already consented) a redirect. */
export function parseDetails(data: unknown): DetailsResult {
  const d = ConsentDetails.safeParse(data);
  if (d.success) return { kind: 'details', details: d.data };
  const r = RedirectOnly.safeParse(data);
  if (r.success) {
    const url = safeClientRedirect(r.data.redirect_url);
    return url ? { kind: 'redirect', url } : { kind: 'error' };
  }
  return { kind: 'error' };
}

/**
 * A redirect back to an OAuth client: https anywhere, http only to loopback (Claude Code's
 * local callback). Anything else (javascript:, data:, relative) is refused.
 */
export function safeClientRedirect(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  if (u.protocol === 'https:') return u.toString();
  if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return u.toString();
  return null;
}

export type ConsentView =
  | { kind: 'login' }
  | { kind: 'invalid' }
  | { kind: 'error' }
  | { kind: 'ask'; details: ConsentDetails; canApprove: boolean; email: string }
  | { kind: 'forbidden'; email: string }
  | { kind: 'redirect'; url: string };

/** What the consent page shows for this viewer and authorization. */
export async function loadConsent(viewer: Viewer, rawId: unknown, api: ConsentApi): Promise<ConsentView> {
  const id = AuthorizationId.safeParse(rawId);
  if (!id.success) return { kind: 'invalid' };
  if (viewer.kind === 'anonymous') return { kind: 'login' };
  let data: unknown;
  try {
    data = await api.details(id.data);
  } catch {
    return { kind: 'error' };
  }
  const r = parseDetails(data);
  if (r.kind === 'error') return { kind: 'error' };
  if (r.kind === 'redirect') {
    // Already consented earlier: follow only for an allowed user. Others see the refusal and
    // can deny; MCP would answer 403 to their token anyway (docs/mcp/README.md).
    if (viewer.kind !== 'allowed') return { kind: 'forbidden', email: viewer.email };
    return { kind: 'redirect', url: r.url };
  }
  return { kind: 'ask', details: r.details, canApprove: viewer.kind === 'allowed', email: viewer.email };
}

export type ConsentOutcome =
  | { kind: 'redirect'; url: string }
  | { kind: 'refused' }
  | { kind: 'login' }
  | { kind: 'invalid' }
  | { kind: 'error' };

/** Handles the submitted decision. Approve needs an allowed user; deny is open to any session. */
export async function submitConsent(
  viewer: Viewer,
  rawId: unknown,
  rawAction: unknown,
  api: ConsentApi,
): Promise<ConsentOutcome> {
  const id = AuthorizationId.safeParse(rawId);
  const action = z.enum(['approve', 'deny']).safeParse(rawAction);
  if (!id.success || !action.success) return { kind: 'invalid' };
  if (viewer.kind === 'anonymous') return { kind: 'login' };
  if (action.data === 'approve' && viewer.kind !== 'allowed') return { kind: 'refused' };
  let data: unknown;
  try {
    data = await api.decide(id.data, action.data);
  } catch {
    return { kind: 'error' };
  }
  const r = RedirectOnly.safeParse(data);
  if (!r.success) return { kind: 'error' };
  const url = safeClientRedirect(r.data.redirect_url);
  return url ? { kind: 'redirect', url } : { kind: 'error' };
}

/** Scopes as a list with Russian descriptions; unknown scopes are shown as they are. */
export function describeScopes(scope: string): { scope: string; text: string }[] {
  const known: Record<string, string> = {
    openid: 'подтвердить, кто вы (идентификатор пользователя)',
    email: 'видеть адрес почты вашей учётной записи',
    profile: 'видеть имя профиля',
  };
  return scope
    .split(/\s+/)
    .filter((s) => s.length > 0)
    .slice(0, 20)
    .map((s) => ({ scope: s, text: known[s] ?? 'право, которое запросил клиент' }));
}
