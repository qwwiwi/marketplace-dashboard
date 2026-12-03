// Worker configuration from the environment (Zod). Passwords and the WB key are read from
// files (Docker secrets, architecture 7.5); their values never pass through env or logs.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { WorkerError } from './errors.ts';

const here = dirname(fileURLToPath(import.meta.url));

const envSchema = z.object({
  MPDASH_DB_HOST: z.string().default('db'),
  MPDASH_DB_PORT: z.coerce.number().int().default(5432),
  MPDASH_DB_NAME: z.string().default('postgres'),
  MPDASH_DB_USER: z.string().default('mpdash_sync'),
  MPDASH_DB_PASSWORD_FILE: z.string().default('/run/secrets/db-mpdash_sync.password'),
  MPDASH_MIGRATE_DB_USER: z.string().default('supabase_admin'),
  MPDASH_MIGRATE_DB_PASSWORD_FILE: z.string().default('/run/secrets/db-supabase_admin.password'),
  MPDASH_MIGRATIONS_DIR: z.string().default(join(here, '..', '..', '..', 'db', 'migrations')),
  MPDASH_WB_KEY_FILE: z.string().default('/run/secrets/wildberries-api.key'),
  MPDASH_WB_ACCOUNT_NAME: z.string().default('Wildberries'),
  // Ozon secrets are env files (docs/deploy-shared.md, step 3: ozon-seller-api.env with OZON_CLIENT_ID, OZON_API_KEY).
  MPDASH_OZON_SELLER_ENV_FILE: z.string().default('/run/secrets/ozon-seller-api.env'),
  MPDASH_OZON_PERF_ENV_FILE: z.string().default('/run/secrets/ozon-performance-api.env'),
  // Variable names inside the Performance file.
  MPDASH_OZON_PERF_CLIENT_ID_VAR: z.string().default('OZON_PERF_CLIENT_ID'),
  MPDASH_OZON_PERF_CLIENT_SECRET_VAR: z.string().default('OZON_PERF_CLIENT_SECRET'),
  MPDASH_OZON_ACCOUNT_NAME: z.string().default('Ozon'),
  // Where Ozon data comes from: the worker's own requests (api) or a collector on the seller's
  // computer whose answers lie in MPDASH_OUTBOX_DIR (ingest; docs/ozon-ingest.md).
  MPDASH_OZON_SOURCE: z.enum(['api', 'ingest']).default('api'),
  MPDASH_OUTBOX_DIR: z.string().min(1).default('/outbox'),
  // Name of the Ozon cabinet in ingest mode, where its Client-Id is not known.
  MPDASH_OZON_ACCOUNT_KEY: z.string().min(1).max(64).default('ozon-main'),
  // Hosts of Ozon report file links that may be downloaded without credentials,
  // comma-separated. Empty until the first live run shows the host of /v1/report/info `file`.
  MPDASH_OZON_REPORT_FILE_HOSTS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((h) => h.trim().toLowerCase()).filter((h) => h !== ''))
    .pipe(z.array(z.string().regex(/^[a-z0-9.-]+$/))),
  MPDASH_SCHEDULE_FILE: z.string().default(join(here, '..', 'config', 'schedule.json')),
  MPDASH_JOB_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15 * 60_000),
});

export type WorkerConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) throw new WorkerError('internal');
  return parsed.data;
}

/**
 * Reads one variable of a KEY=VALUE secret file (optional quotes, # comments). A missing file
 * or variable is 'internal'; neither the value nor the file content is ever logged.
 */
export function readSecretVar(path: string, name: string): string {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new WorkerError('internal');
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || m[1] !== name) continue;
    const v = (m[2] ?? '').replace(/^(['"])(.*)\1$/, '$2');
    if (v) return v;
  }
  throw new WorkerError('internal');
}

/** Reads a secret file; a missing or empty file is 'internal' (the path is not logged either). */
export function readSecret(path: string): string {
  try {
    const v = readFileSync(path, 'utf8').trim();
    if (v) return v;
  } catch {
    // fall through
  }
  throw new WorkerError('internal');
}
