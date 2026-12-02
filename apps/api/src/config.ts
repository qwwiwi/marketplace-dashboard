// Environment of the api service and the key CLI. Passwords only from secret files; nothing of
// the configuration is logged.
import { readFileSync } from 'node:fs';

import { z } from 'zod';

import { EdgeSecret } from '@mpdash/queries/edge';

const Env = z
  .object({
    MPDASH_DB_HOST: z.string().default('db'),
    MPDASH_DB_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
    MPDASH_DB_NAME: z.string().default('postgres'),
    MPDASH_DB_USER: z.string().optional(),
    MPDASH_DB_PASSWORD_FILE: z.string().optional(),
    MPDASH_DB_POOL: z.coerce.number().int().min(1).max(8).default(4),
    MPDASH_API_SOCKET: z.string().optional(),
    MPDASH_API_HOST: z.string().default('127.0.0.1'),
    MPDASH_API_PORT: z.coerce.number().int().min(1).max(65535).default(18200),
    // Default: trust X-Forwarded-For only on the unix socket (reachable only through Caddy).
    MPDASH_API_TRUST_PROXY: z.enum(['0', '1']).optional(),
    // Shared host: every request must carry X-Mpdash-Edge with this value (added by Caddy).
    MPDASH_EDGE_SECRET: EdgeSecret,
    MPDASH_AUTH_JWKS_URL: z.string().url().optional(),
    /** `iss` of web sessions; its origin is the public address of the cabinet. Needed with MPDASH_AUTH_JWKS_URL. */
    MPDASH_AUTH_ISSUER: z.string().url().optional(),
    MPDASH_SESSION_COOKIE: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).default('sb-mpdash-auth-token'),
  })
  .refine((e) => !e.MPDASH_AUTH_JWKS_URL || e.MPDASH_AUTH_ISSUER, { path: ['MPDASH_AUTH_ISSUER'], message: 'required with MPDASH_AUTH_JWKS_URL' });
export type ApiEnv = z.infer<typeof Env>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): ApiEnv {
  return Env.parse(env);
}

export interface DbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  max: number;
}

/** DB settings for a role: the API reads as mpdash_read, the key CLI writes keys as mpdash_app. */
export function dbConfig(e: ApiEnv, role: 'mpdash_read' | 'mpdash_app'): DbConfig {
  const user = e.MPDASH_DB_USER ?? role;
  const file = e.MPDASH_DB_PASSWORD_FILE ?? `/run/secrets/db-${user}.password`;
  return {
    host: e.MPDASH_DB_HOST,
    port: e.MPDASH_DB_PORT,
    database: e.MPDASH_DB_NAME,
    user,
    password: readFileSync(file, 'utf8').trim(),
    max: e.MPDASH_DB_POOL,
  };
}
