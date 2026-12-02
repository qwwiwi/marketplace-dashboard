// The real processes: the key CLI as mpdash_app, and the api service on a unix socket as mpdash_read
// (deploy model: no TCP port), driven over HTTP.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { closeDb, seed, type TestDb, testDb } from './helpers.ts';

const root = join(import.meta.dirname, '..');
let db: TestDb;
let tmp = '';

function env(role: 'mpdash_read' | 'mpdash_app', extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const pg = inject('pg');
  const file = join(tmp, `${role}.password`);
  writeFileSync(file, role === 'mpdash_read' ? pg.readPassword : pg.appPassword, { mode: 0o600 });
  return { PATH: process.env.PATH, MPDASH_DB_HOST: '127.0.0.1', MPDASH_DB_PORT: String(pg.port), MPDASH_DB_PASSWORD_FILE: file, ...extra };
}

function cli(args: string[]): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, ['src/cli.ts', ...args], { cwd: root, env: env('mpdash_app'), encoding: 'utf8', timeout: 30_000 });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

function viaSocket(socketPath: string, path: string, key?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'x-forwarded-for': '203.0.113.5' } }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString('utf8')));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  tmp = mkdtempSync(join(tmpdir(), 'rc'));
  await seed(db.admin);
});
afterAll(async () => {
  if (db) await closeDb(db);
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(inject('pg').skip)('key CLI and api service', () => {
  it('create prints the key once, list shows only the prefix, the service accepts it until revoke', async () => {
    const created = cli(['create', '--name', 'agent', '--email', 'owner@test.invalid', '--days', '30']);
    expect(created.status, created.err).toBe(0);
    const key = /key \(shown once[^)]*\): (mpd_[0-9A-Za-z]{43})/.exec(created.out)?.[1] ?? '';
    const id = /^id: ([0-9a-f-]{36})$/m.exec(created.out)?.[1] ?? '';
    expect(key).not.toBe('');
    const listed = cli(['list']);
    expect(listed.status).toBe(0);
    expect(listed.out).toContain(key.slice(0, 8));
    expect(listed.out).not.toContain(key.slice(8));

    const socket = join(tmp, 'api.sock');
    const proc = spawn(process.execPath, ['src/main.ts'], { cwd: root, env: env('mpdash_read', { MPDASH_API_SOCKET: socket }), stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    proc.stdout.on('data', (c: Buffer) => (logs += c.toString('utf8')));
    proc.stderr.on('data', (c: Buffer) => (logs += c.toString('utf8')));
    try {
      for (let i = 0; i < 100 && !logs.includes('api.listen'); i += 1) await new Promise((r) => setTimeout(r, 100));
      expect(logs).toContain('"listen":"unix"');
      expect((await viaSocket(socket, '/api/v1/sync/status')).status).toBe(401);
      const ok = await viaSocket(socket, '/api/v1/sync/status', key);
      expect(ok.status, ok.body).toBe(200);
      expect(JSON.parse(ok.body)).toMatchObject({ currency: 'RUB', period: null });

      const revoked = cli(['revoke', id]);
      expect(revoked.out).toContain(`revoked ${id}`);
      expect((await viaSocket(socket, '/api/v1/sync/status', key)).status).toBe(401);
      expect(logs).not.toContain(key);
    } finally {
      proc.kill('SIGTERM');
    }
  });

  it('create refuses more than 90 days and users outside app.allowed_user, printing no key', () => {
    const long = cli(['create', '--name', 'x', '--email', 'owner@test.invalid', '--days', '91']);
    expect(long.status).toBe(2);
    expect(long.out).not.toContain('mpd_');
    const stranger = cli(['create', '--name', 'x', '--email', 'stranger@test.invalid', '--days', '10']);
    expect(stranger.status).toBe(2);
    expect(stranger.err).toContain('not an allowed user');
    expect(stranger.out).not.toContain('mpd_');
  });
});
