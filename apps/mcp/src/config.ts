// Environment of the mcp service (docs/mcp/README.md). Passwords only from secret files;
// nothing of the configuration is logged.
import { readFileSync } from 'node:fs';

import { z } from 'zod';

import type { Sql } from '@mpdash/queries';
import { EdgeSecret } from '@mpdash/queries/edge';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Comma-separated user ids (JWT `sub`, UUID); at least one entry. No e-mails: an e-mail can move to another account. */
const AllowedUsers = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim()).filter((x) => x.length > 0))
  .pipe(
    z
      .array(z.string().refine((x) => UUID.test(x), { message: 'user id (UUID, JWT sub) expected' }))
      .min(1, { message: 'at least one allowed user' })
      .max(20),
  );

/**
 * true when the `aud` that GoTrue's hook writes into OAuth tokens (app.mcp_config, migration 0021)
 * is the resource of this server; any other value makes the server reject every token.
 */
export async function resourceMatches(db: Sql, resource: string): Promise<boolean> {
  const [row] = await db<{ resource: string | null }[]>`select app.mcp_resource() as resource`;
  return row?.resource === resource;
}

const Origins = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim()).filter((x) => x.length > 0))
  .pipe(z.array(z.string().regex(/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/, { message: 'origin like https://host[:port]' })).max(20));

const Env = z.object({
  MPDASH_DB_HOST: z.string().default('db'),
  MPDASH_DB_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  MPDASH_DB_NAME: z.string().default('postgres'),
  MPDASH_DB_USER: z.string().default('mpdash_mcp'),
  MPDASH_DB_PASSWORD_FILE: z.string().optional(),
  // mpdash_mcp may hold 5 connections (migration 0018): this pool (also the size of the request
  // gate) plus the journal's own one (Journal.open).
  MPDASH_DB_POOL: z.coerce.number().int().min(1).max(4).default(4),
  MPDASH_MCP_SOCKET: z.string().optional(),
  MPDASH_MCP_HOST: z.string().default('127.0.0.1'),
  MPDASH_MCP_PORT: z.coerce.number().int().min(1).max(65535).default(18201),
  // Default: trust X-Forwarded-For only on the unix socket (reachable only through Caddy).
  MPDASH_MCP_TRUST_PROXY: z.enum(['0', '1']).optional(),
  // Shared host: every request must carry X-Mpdash-Edge with this value (added by Caddy).
  MPDASH_EDGE_SECRET: EdgeSecret,
  /** Canonical URI of this MCP server = PRM `resource` = required token audience. */
  MPDASH_MCP_RESOURCE: z.string().url(),
  /** Comma-separated Origin values a browser client may send; empty – every request with an Origin gets 403. */
  MPDASH_MCP_ALLOWED_ORIGINS: Origins.default([]),
  MPDASH_MCP_DOCS_URL: z.string().url(),
  /** Issuer of the tokens = authorization server in PRM (GoTrue API_EXTERNAL_URL). */
  MPDASH_AUTH_ISSUER: z.string().url(),
  /** JWKS of GoTrue inside the compose network, e.g. http://auth:9999/.well-known/jwks.json. */
  MPDASH_AUTH_JWKS_URL: z.string().url(),
  MPDASH_MCP_ALLOWED_USERS: AllowedUsers,
  /** Secret file with the key of the journal pseudonyms (HMAC of `sub`), at least 32 characters. */
  MPDASH_MCP_LOG_KEY_FILE: z.string().default('/run/secrets/mcp-log.key'),
});
export type McpEnv = z.infer<typeof Env>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): McpEnv {
  return Env.parse(env);
}

/** Journal key: without it (or with a short one) the service does not start. */
export function readLogKey(file: string): string {
  const key = readFileSync(file, 'utf8').trim();
  if (key.length < 32) throw new Error('MPDASH_MCP_LOG_KEY_FILE: key shorter than 32 characters');
  return key;
}

export interface DbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  max: number;
}

/** mpdash_mcp (0018): the reads of mpdash_read, no write at all. */
export function dbConfig(e: McpEnv): DbConfig {
  const file = e.MPDASH_DB_PASSWORD_FILE ?? `/run/secrets/db-${e.MPDASH_DB_USER}.password`;
  return {
    host: e.MPDASH_DB_HOST,
    port: e.MPDASH_DB_PORT,
    database: e.MPDASH_DB_NAME,
    user: e.MPDASH_DB_USER,
    password: readFileSync(file, 'utf8').trim(),
    max: e.MPDASH_DB_POOL,
  };
}
