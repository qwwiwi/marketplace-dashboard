// Login by Telegram (docs/web/README.md, «Вход через Telegram»): Mini App initData or the
// bot's one-time link -> Telegram id -> app.allowed_user.telegram_id (seed-access.sh
// link-telegram) -> a normal GoTrue session of that cabinet user. The session is made by
// GoTrue itself: the admin API issues a magic-link token hash for the user's e-mail (no mail
// is sent) and the request's own cookie client verifies it, so the cookies are exactly those
// of the password login. The service-role key stays in this process; the browser sees only
// the session cookie. Every credential is accepted once (app.consume_login_nonce, 0019).
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Db } from '@mpdash/queries';
import { verifyLoginToken } from '@mpdash/queries/login-link';

import { type Role, safeNextPath } from './auth.ts';
import { LoginLimiter, WINDOW_MS } from './login-limit.ts';
import { validateInitData } from './tg-initdata.ts';

export type TgLoginFailure = 'invalid' | 'expired' | 'used' | 'not_allowed' | 'rate' | 'unavailable';
export type TgLoginResult = { ok: true; email: string } | { ok: false; reason: TgLoginFailure };

export interface TgLoginDeps {
  botToken: string;
  initDataMaxAgeSec: number;
  /** mpdash_app: EXECUTE on app.allowed_user_by_telegram (0009) and app.consume_login_nonce (0019). */
  db: Db;
  /** GoTrue admin client (service-role key), no session of its own. */
  admin: SupabaseClient;
  /** Cookie client of this request: the new session is written into its cookies. */
  client: SupabaseClient;
  now: () => Date;
}

/** Texts for the user; `not_allowed` is shown with the «Запросить доступ» hint. */
export const TG_LOGIN_TEXT: Record<TgLoginFailure, string> = {
  invalid: 'Telegram не подтвердил вход. Закройте кабинет и откройте его заново из бота.',
  expired: 'Данные входа устарели. Закройте кабинет и откройте его заново из бота.',
  used: 'Эти данные входа уже использованы. Закройте кабинет и откройте его заново из бота.',
  not_allowed: 'Этот Telegram-аккаунт не привязан к кабинету. Нажмите «Запросить доступ» в боте.',
  rate: 'Слишком много попыток входа. Попробуйте через 10 минут.',
  unavailable: 'Вход через Telegram сейчас недоступен. Войдите по почте и паролю.',
};

/** Texts of the one-time link page. */
export const LINK_TEXT: Record<TgLoginFailure, string> = {
  invalid: 'Ссылка недействительна. Запросите новую в боте: «Ссылка для входа в браузере».',
  expired: 'Ссылка устарела – она действует 10 минут. Запросите новую в боте: «Ссылка для входа в браузере».',
  used: 'Ссылка уже использована – она одноразовая. Запросите новую в боте: «Ссылка для входа в браузере».',
  not_allowed: 'Этот Telegram-аккаунт не привязан к кабинету. Нажмите «Запросить доступ» в боте.',
  rate: 'Слишком много попыток входа. Попробуйте через 10 минут.',
  unavailable: 'Вход по ссылке сейчас недоступен. Войдите по почте и паролю.',
};

export const TG_LOGIN_STATUS: Record<TgLoginFailure, number> = {
  invalid: 401,
  expired: 401,
  used: 409,
  not_allowed: 403,
  rate: 429,
  unavailable: 503,
};

export interface LinkedUser {
  email: string;
  role: Role;
  /** GoTrue user id stored with the allowed user (seed-access.sh allowed-user … UUID); null = not usable. */
  authUserId: string | null;
}

/** The allowed user linked to this Telegram id (mpdash_app reads app.allowed_user, 0007). */
export async function allowedUserByTelegram(db: Db, telegramId: number): Promise<LinkedUser | null> {
  const rows = await db<{ email: string; role: Role; auth_user_id: string | null }[]>`
    select email, role, auth_user_id from app.allowed_user where telegram_id = ${telegramId}::bigint limit 1`;
  const r = rows[0];
  return r ? { email: r.email, role: r.role, authUserId: r.auth_user_id } : null;
}

/** true exactly once per digest while it is not expired. */
export async function consumeOnce(db: Db, digest: Buffer, kind: 'initdata' | 'link', expiresAtSec: number): Promise<boolean> {
  const rows = await db<{ ok: boolean }[]>`
    select app.consume_login_nonce(${digest}, ${kind}, to_timestamp(${expiresAtSec})) as ok`;
  return rows[0]?.ok === true;
}

const AuthUser = z.object({ id: z.string(), email: z.string().optional() });

const Generated = z.object({
  user: z.object({ id: z.string().optional(), email: z.string().optional() }).nullable(),
  properties: z.object({ hashed_token: z.string().min(16), verification_type: z.string() }).nullable(),
});

const same = (a: string | undefined, b: string): boolean => a !== undefined && a.toLowerCase() === b.toLowerCase();

/**
 * A GoTrue session for this existing user, written into the request's cookies. The auth user
 * must exist under the stored id with the allowed e-mail before a link is asked for: the
 * magic link of GoTrue's admin API may create a user for an unknown address, this never does.
 */
export async function startSession(admin: SupabaseClient, client: SupabaseClient, user: { email: string; authUserId: string }): Promise<boolean> {
  const found = await admin.auth.admin.getUserById(user.authUserId);
  if (found.error) return false;
  const u = AuthUser.safeParse(found.data.user);
  if (!u.success || u.data.id !== user.authUserId || !same(u.data.email, user.email)) return false;
  const { data, error } = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email });
  if (error) return false;
  const g = Generated.safeParse(data);
  if (!g.success || !g.data.properties || g.data.properties.verification_type !== 'magiclink') return false;
  // Never sign in as anybody but the allowed user that was looked up.
  if (g.data.user?.id !== user.authUserId || !same(g.data.user.email, user.email)) return false;
  const v = await client.auth.verifyOtp({ token_hash: g.data.properties.hashed_token, type: 'magiclink' });
  return v.error === null && v.data.session !== null;
}

async function finish(deps: TgLoginDeps, telegramId: number, digest: Buffer, kind: 'initdata' | 'link', expiresAtSec: number): Promise<TgLoginResult> {
  const user = await allowedUserByTelegram(deps.db, telegramId);
  // Without the stored GoTrue id the session could not be pinned to one auth user.
  if (!user || !user.authUserId) return { ok: false, reason: 'not_allowed' };
  // Marked used before the session exists: two parallel requests cannot both pass.
  if (!(await consumeOnce(deps.db, digest, kind, expiresAtSec))) return { ok: false, reason: 'used' };
  const ok = await startSession(deps.admin, deps.client, { email: user.email, authUserId: user.authUserId });
  return ok ? { ok: true, email: user.email } : { ok: false, reason: 'unavailable' };
}

export async function loginWithInitData(deps: TgLoginDeps, raw: string): Promise<TgLoginResult> {
  const nowSec = Math.floor(deps.now().getTime() / 1000);
  const c = validateInitData(raw, deps.botToken, nowSec, deps.initDataMaxAgeSec);
  if (!c.ok) return { ok: false, reason: c.reason === 'expired' ? 'expired' : 'invalid' };
  return finish(deps, c.telegramId, c.digest, 'initdata', c.authDate + deps.initDataMaxAgeSec);
}

export async function loginWithLinkToken(deps: TgLoginDeps, token: string): Promise<TgLoginResult> {
  const nowSec = Math.floor(deps.now().getTime() / 1000);
  const c = verifyLoginToken(deps.botToken, token, nowSec);
  if (!c.ok) return { ok: false, reason: c.reason === 'expired' ? 'expired' : 'invalid' };
  return finish(deps, c.telegramId, c.digest, 'link', c.expiresAt);
}

/** Request body of POST /login/telegram (JSON). */
export const TelegramLoginBody = z.object({
  initData: z.string().min(1).max(4096),
  next: z.string().max(2000).optional(),
});

export type TgLoginReply =
  | { status: 200; body: { ok: true; next: string } }
  | { status: number; body: { ok: false; reason: TgLoginFailure; error: string } };

function failure(reason: TgLoginFailure): TgLoginReply {
  return { status: TG_LOGIN_STATUS[reason], body: { ok: false, reason, error: TG_LOGIN_TEXT[reason] } };
}

/**
 * POST /login/telegram after the transport checks of the route (edge secret, origin, JSON):
 * rate limit per client address – every attempt counts, not only failures – then the login.
 * `deps` is null when the deployment has no bot token / service key for the web service.
 */
export async function telegramLoginReply(
  body: unknown,
  client: string,
  limiter: LoginLimiter,
  deps: TgLoginDeps | null,
  /** The request carries the Strict nonce cookie of a /login page this browser opened (lib/tg-nonce.ts). */
  bound: boolean,
): Promise<TgLoginReply> {
  const now = Date.now();
  if (!limiter.allowed(client, now)) return failure('rate');
  limiter.fail(client, now);
  // Login CSRF: initData that did not come from our own, same-browser login page is refused.
  if (!bound) return failure('invalid');
  const p = TelegramLoginBody.safeParse(body);
  if (!p.success) return failure('invalid');
  if (!deps) return failure('unavailable');
  let r: TgLoginResult;
  try {
    r = await loginWithInitData(deps, p.data.initData);
  } catch {
    return failure('unavailable');
  }
  return r.ok ? { status: 200, body: { ok: true, next: safeNextPath(p.data.next) } } : failure(r.reason);
}

/** POST /login/link/confirm (form field `t`): where to send the browser (303). */
export async function linkLoginRedirect(token: unknown, client: string, limiter: LoginLimiter, deps: TgLoginDeps | null): Promise<string> {
  const now = Date.now();
  if (!limiter.allowed(client, now)) return '/login/link?e=rate';
  limiter.fail(client, now);
  if (typeof token !== 'string' || token.length > 200) return '/login/link?e=invalid';
  if (!deps) return '/login/link?e=unavailable';
  let r: TgLoginResult;
  try {
    r = await loginWithLinkToken(deps, token);
  } catch {
    return '/login/link?e=unavailable';
  }
  return r.ok ? '/' : `/login/link?e=${r.reason}`;
}

/** Attempts (not failures) per client address in 10 minutes, Mini App and link together. */
export const TG_ATTEMPTS = 20;
const holder = globalThis as typeof globalThis & { __mpdashTgLimiter?: LoginLimiter };
export function tgLoginLimiter(): LoginLimiter {
  holder.__mpdashTgLimiter ??= new LoginLimiter(TG_ATTEMPTS, WINDOW_MS);
  return holder.__mpdashTgLimiter;
}

/**
 * Same-origin check of a state-changing POST: Origin must name the host the request came to
 * (X-Forwarded-Host from Caddy, else Host) – the check Next.js does for server actions.
 */
export function sameOrigin(origin: string | null, forwardedHost: string | null, host: string | null): boolean {
  const want = (forwardedHost ?? host ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
  if (!origin || !want) return false;
  try {
    return new URL(origin).host.toLowerCase() === want;
  } catch {
    return false;
  }
}
