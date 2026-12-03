// Keys of the device login (migration 0025, docs/api/cli-login.md) on the MCP server: a Bearer
// `mpd_…` key is checked in the database (app.verify_access_token, through mpdash_read's grant),
// anything else goes to the OAuth verifier of auth.ts unchanged. Only kind = 'device' is
// accepted: keys of the «Ключи API» screen stay REST-only, as that screen says. The issuer must
// still be an allowed user (checked by the function) bound to the GoTrue id the key was approved
// by (app.api_key.owner_user_id) and that id must be in the owner's MCP allowlist
// (MPDASH_MCP_ALLOWED_USERS) – the same two lists an OAuth token must pass.
import { KEY_FORMAT, verifyAccessToken, type Db } from '@mpdash/queries';

import type { TokenCheck, TokenVerifier } from './auth.ts';

export function withDeviceKeys(o: { db: Db; allowedUsers: readonly string[]; oauth: TokenVerifier }): TokenVerifier {
  const allowed = new Set(o.allowedUsers.map((u) => u.toLowerCase()));
  return async (token): Promise<TokenCheck> => {
    if (!KEY_FORMAT.test(token)) return o.oauth(token);
    const t = await verifyAccessToken(o.db, token);
    const seen = t ? { keyId: t.keyId, name: t.name } : undefined;
    if (!t || !t.valid) {
      return { ok: false, status: 401, error: 'invalid_token', description: 'the key is unknown, revoked or expired: run `mpdash login` again', seen };
    }
    if (t.kind !== 'device') {
      return { ok: false, status: 401, error: 'invalid_token', description: 'manual API keys work only for REST; connect MCP with `mpdash login`', seen };
    }
    // The key belongs to the GoTrue id that approved it (0025 owner_user_id), never to whoever
    // holds its e-mail now: the database resolves the holder by that id, checked here again.
    if (!t.userId || !t.email || !t.ownerUserId || t.userId.toLowerCase() !== t.ownerUserId.toLowerCase() || !allowed.has(t.userId.toLowerCase())) {
      return { ok: false, status: 403, error: 'access_denied', description: 'this account has no access to the MCP server', seen };
    }
    return { ok: true, principal: { userId: t.userId, email: t.email, clientId: `device:${t.keyId}`, keyId: t.keyId, name: t.name } };
  };
}
