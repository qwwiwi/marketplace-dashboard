// Server environment of the web app, validated with Zod. Nothing here reaches the browser:
// no NEXT_PUBLIC_ variables exist; the Supabase public key is used only on
// the server, the DB password only from a secret file.
import { readFileSync } from 'node:fs';

import { z } from 'zod';

import { EdgeSecret } from '@mpdash/queries/edge';

const Env = z.object({
  // GoTrue through the Supabase gateway inside the compose network. Login and the OAuth
  // consent API are called from the server, never from the browser.
  MPDASH_SUPABASE_URL: z.string().url().default('http://api-gw:8000'),
  // Public (anon / publishable) key of the stack: not a secret, but kept server-side anyway.
  MPDASH_SUPABASE_ANON_KEY: z.string().min(20).max(2000).optional(),
  MPDASH_SUPABASE_ANON_KEY_FILE: z.string().optional(),
  // `iss` of session tokens = API_EXTERNAL_URL of GoTrue (docs/architecture.md 6.5).
  MPDASH_AUTH_ISSUER: z.string().url().optional(),
  // Same name the REST API reads for /api/docs (apps/api/src/config.ts).
  MPDASH_SESSION_COOKIE: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).default('sb-mpdash-auth-token'),
  // Secure cookies and upgrade-insecure-requests; "1" only for local http tests.
  MPDASH_WEB_INSECURE_HTTP: z.enum(['0', '1']).default('0'),
  MPDASH_DB_HOST: z.string().default('db'),
  MPDASH_DB_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  MPDASH_DB_NAME: z.string().default('postgres'),
  MPDASH_DB_USER: z.string().default('mpdash_app'),
  MPDASH_DB_PASSWORD_FILE: z.string().optional(),
  // At most 7: mpdash_app may hold 10 connections, 2 of them go to the device login (lib/db.ts).
  MPDASH_DB_POOL: z.coerce.number().int().min(1).max(7).default(4),
  // Shared host: every request must carry X-Mpdash-Edge with this value (added by Caddy).
  MPDASH_EDGE_SECRET: EdgeSecret,
  // Login by Telegram (docs/web/README.md): the bot token checks Mini App initData and the
  // bot's one-time links; the service-role key lets the server ask GoTrue for a session of
  // the linked user. Both files are optional: without them only the e-mail login works.
  MPDASH_TELEGRAM_BOT_TOKEN_FILE: z.string().optional(),
  MPDASH_SUPABASE_SERVICE_KEY_FILE: z.string().optional(),
  // Oldest initData accepted (Telegram's auth_date), seconds.
  MPDASH_TG_INITDATA_MAX_AGE_SEC: z.coerce.number().int().min(60).max(86_400).default(3600),
  // Public origin of the cabinet: links of the device login (docs/api/cli-login.md), the CLI and
  // the agent prompt. Without it the origin of MPDASH_AUTH_ISSUER.
  MPDASH_PUBLIC_URL: z.string().url().optional(),
  // Public MCP endpoint shown on «Подключения и API» and given to the CLI.
  MPDASH_MCP_PUBLIC_URL: z.string().url().optional(),
});

export interface PublicUrls {
  /** Origin of the cabinet. */
  web: string;
  /** MCP endpoint. */
  mcp: string;
}

/** Public addresses of this deployment. No defaults: every installation has its own domains. */
export function loadPublicUrls(env: NodeJS.ProcessEnv = process.env): PublicUrls {
  const e = Env.parse(env);
  const web = e.MPDASH_PUBLIC_URL ?? e.MPDASH_AUTH_ISSUER;
  if (!web) throw new Error('MPDASH_PUBLIC_URL or MPDASH_AUTH_ISSUER is required');
  if (!e.MPDASH_MCP_PUBLIC_URL) throw new Error('MPDASH_MCP_PUBLIC_URL is required');
  return { web: new URL(web).origin, mcp: e.MPDASH_MCP_PUBLIC_URL };
}

let cachedPublic: PublicUrls | null = null;

/** Public addresses of this process, read once. */
export function publicUrls(): PublicUrls {
  cachedPublic ??= loadPublicUrls();
  return cachedPublic;
}

export interface AuthConfig {
  supabaseUrl: string;
  supabaseKey: string;
  issuer: string;
  cookieName: string;
  secureCookies: boolean;
}

export interface DbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  max: number;
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const e = Env.parse(env);
  const key =
    e.MPDASH_SUPABASE_ANON_KEY ?? (e.MPDASH_SUPABASE_ANON_KEY_FILE ? readFileSync(e.MPDASH_SUPABASE_ANON_KEY_FILE, 'utf8').trim() : '');
  if (!key) throw new Error('MPDASH_SUPABASE_ANON_KEY or MPDASH_SUPABASE_ANON_KEY_FILE is required');
  if (!e.MPDASH_AUTH_ISSUER) throw new Error('MPDASH_AUTH_ISSUER is required');
  return {
    supabaseUrl: e.MPDASH_SUPABASE_URL,
    supabaseKey: key,
    issuer: e.MPDASH_AUTH_ISSUER,
    cookieName: e.MPDASH_SESSION_COOKIE,
    secureCookies: e.MPDASH_WEB_INSECURE_HTTP === '0',
  };
}

/** DB settings: the web backend reads and writes as mpdash_app (docs/architecture.md 2.2, 4.1). */
export function loadDbConfig(env: NodeJS.ProcessEnv = process.env): DbConfig {
  const e = Env.parse(env);
  const pwFile = e.MPDASH_DB_PASSWORD_FILE ?? `/run/secrets/db-${e.MPDASH_DB_USER}.password`;
  return {
    host: e.MPDASH_DB_HOST,
    port: e.MPDASH_DB_PORT,
    database: e.MPDASH_DB_NAME,
    user: e.MPDASH_DB_USER,
    password: readFileSync(pwFile, 'utf8').trim(),
    max: e.MPDASH_DB_POOL,
  };
}

export interface TelegramLoginConfig {
  botToken: string;
  serviceKey: string;
  initDataMaxAgeSec: number;
}

const BOT_TOKEN = /^[0-9]{3,20}:[A-Za-z0-9_-]{30,100}$/;

/**
 * Telegram login settings, or null when the deployment does not provide both files (then the
 * Telegram paths answer «недоступно» and the e-mail form stays). A file that is set but
 * unreadable or malformed throws: a broken deployment must be noticed. Values never logged.
 */
export function loadTelegramLoginConfig(env: NodeJS.ProcessEnv = process.env): TelegramLoginConfig | null {
  const e = Env.parse(env);
  if (!e.MPDASH_TELEGRAM_BOT_TOKEN_FILE || !e.MPDASH_SUPABASE_SERVICE_KEY_FILE) return null;
  const read = (file: string, what: string): string => {
    try {
      return readFileSync(file, 'utf8').trim();
    } catch {
      throw new Error(`cannot read the ${what} file ${file}`);
    }
  };
  const botToken = read(e.MPDASH_TELEGRAM_BOT_TOKEN_FILE, 'bot token');
  if (!BOT_TOKEN.test(botToken)) throw new Error('the bot token has an unexpected format');
  const serviceKey = read(e.MPDASH_SUPABASE_SERVICE_KEY_FILE, 'service key');
  if (serviceKey.length < 20 || serviceKey.length > 2000) throw new Error('the service key has an unexpected length');
  return { botToken, serviceKey, initDataMaxAgeSec: e.MPDASH_TG_INITDATA_MAX_AGE_SEC };
}

let cachedTelegram: { config: TelegramLoginConfig | null } | null = null;

/** Telegram login settings of this process, read once. */
export function telegramLoginConfig(): TelegramLoginConfig | null {
  cachedTelegram ??= { config: loadTelegramLoginConfig() };
  return cachedTelegram.config;
}

let cachedAuth: AuthConfig | null = null;

/** Auth config of this process, read once. */
export function authConfig(): AuthConfig {
  cachedAuth ??= loadAuthConfig();
  return cachedAuth;
}

let cachedEdge: { secret: string | undefined } | null = null;

/** MPDASH_EDGE_SECRET of this process, read once; an invalid value throws on every request (fail closed). */
export function edgeSecret(): string | undefined {
  cachedEdge ??= { secret: Env.parse(process.env).MPDASH_EDGE_SECRET };
  return cachedEdge.secret;
}

/** true when the session cookie must carry Secure (everything but local http tests). */
export function secureCookies(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MPDASH_WEB_INSECURE_HTTP !== '1';
}
