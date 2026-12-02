// Throwaway Postgres 17 of the REST API tests (apps/api/test/global-setup.ts: migrations, roles,
// real grants), plus what the MCP server needs on top: a random password for its own login role
// mpdash_mcp (migration 0018), so the tests read with exactly the production privileges, and
// GoTrue's role supabase_auth_admin with the hook grants of 0017/0018.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import postgres from 'postgres';
import type { TestProject } from 'vitest/node';

import { setup as apiSetup, teardown as apiTeardown } from '../../api/test/global-setup.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    mcpPassword: string;
  }
}

export async function setup(project: TestProject): Promise<void> {
  await apiSetup(project);
  const pg = project.getProvidedContext().pg;
  if (pg.skip) {
    project.provide('mcpPassword', '');
    return;
  }
  const admin = postgres({ host: pg.host, port: pg.port, database: 'postgres', username: 'supabase_admin', max: 1, onnotice: () => {} });
  const mcpPassword = randomBytes(18).toString('base64url');
  await admin.unsafe(`alter role mpdash_mcp password '${mcpPassword}'`);
  // GoTrue's role, as in the Supabase stack, then the hook migrations again (idempotent): their
  // grants to supabase_auth_admin apply only when the role exists.
  await admin.unsafe(`create role supabase_auth_admin login noinherit`);
  const dir = join(import.meta.dirname, '..', '..', '..', 'db', 'migrations');
  for (const file of ['0017_mcp_access_token_hook.sql', '0018_mcp_role_clients.sql', '0021_mcp_resource.sql']) {
    const sql = readFileSync(join(dir, file), 'utf8');
    await admin.begin((tx) => tx.unsafe(sql));
  }
  // What up.sh writes from MPDASH_MCP_DOMAIN; the same string as RESOURCE in helpers.ts.
  await admin`insert into app.mcp_config (resource) values ('https://mpdash-mcp.example.com/mcp')`;
  await admin.end();
  project.provide('mcpPassword', mcpPassword);
}

export async function teardown(): Promise<void> {
  await apiTeardown();
}
