// Operator CLI for REST API keys until the «Ключи API» screen (M4) exists. Runs as mpdash_app,
// the role with the column grants on app.api_key (0007). The full key is printed once to the
// terminal of the operator who asked for it and is never stored or logged.
//
//   node src/cli.ts create --name <name> --email <allowed user> --days <1..90>
//   node src/cli.ts list
//   node src/cli.ts revoke <key id>
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { connect, issueApiKey, listApiKeys, MAX_KEY_DAYS, revokeApiKey } from '@mpdash/queries';

import { dbConfig, loadEnv } from './config.ts';

const USAGE = `usage:
  node src/cli.ts create --name <name> --email <allowed user> --days <1..${MAX_KEY_DAYS}>
  node src/cli.ts list
  node src/cli.ts revoke <key id>`;

function fail(msg: string): never {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { name: { type: 'string' }, email: { type: 'string' }, days: { type: 'string' } },
});
const cmd = positionals[0];
if (cmd !== 'create' && cmd !== 'list' && cmd !== 'revoke') fail(USAGE);

const sql = connect({ ...dbConfig(loadEnv(), 'mpdash_app'), max: 1, applicationName: 'mpdash-api-keys' });
try {
  if (cmd === 'create') {
    const days = Number(values.days ?? '');
    const input = { name: values.name ?? '', createdBy: values.email ?? '', days };
    const ok = z.object({ name: z.string().min(1), createdBy: z.string().email(), days: z.number().int().min(1).max(MAX_KEY_DAYS) }).safeParse(input);
    if (!ok.success) fail(`invalid arguments: --name, --email of an allowed user, --days 1..${MAX_KEY_DAYS}\n${USAGE}`);
    let issued: Awaited<ReturnType<typeof issueApiKey>>;
    try {
      issued = await issueApiKey(sql, ok.data);
    } catch (e) {
      const code: unknown = e instanceof Error && 'code' in e ? e.code : undefined;
      fail(code === '23503' ? 'not an allowed user (app.allowed_user)' : 'could not issue the key');
    }
    process.stdout.write(
      `id: ${issued.id}\nprefix: ${issued.prefix}\nexpires_at: ${issued.expiresAt.toISOString()}\n` +
        `key (shown once, store it in a secret store): ${issued.key}\n`,
    );
  } else if (cmd === 'list') {
    for (const k of await listApiKeys(sql)) {
      process.stdout.write(
        `${k.id}  ${k.prefix}…  ${k.status.padEnd(7)}  expires ${k.expiresAt.toISOString()}  ` +
          `last used ${k.lastUsedAt ? k.lastUsedAt.toISOString() : '-'}  ${k.createdBy}  ${k.name}\n`,
      );
    }
  } else {
    const id = positionals[1] ?? '';
    if (!z.string().uuid().safeParse(id).success) fail(USAGE);
    const done = await revokeApiKey(sql, id);
    process.stdout.write(done ? `revoked ${id}\n` : `no active key ${id}\n`);
    if (!done) process.exitCode = 1;
  }
} finally {
  await sql.end({ timeout: 5 });
}
