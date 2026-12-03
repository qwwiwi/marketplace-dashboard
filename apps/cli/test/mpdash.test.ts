// Unit tests of the mpdash CLI against a stand-in cabinet (node:http on 127.0.0.1): the device
// login loop (pending, slow_down, denied, expired), the key file (0600, never printed), whoami,
// logout with revocation, the MCP config and the stdio bridge `mpdash mcp serve`.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkUrl, configDir, defaultDeviceName, type Io, LOCK_FILE, LOCK_STALE_MS, mcpConfig, run } from '../src/mpdash.ts';
import { CLI_SOURCE } from '../../web/src/lib/cli-source.ts';

const TOKEN = `mpd_${'a1B2'.repeat(10)}xyz`;
const OLD_TOKEN = `mpd_${'Old0'.repeat(10)}xyz`;

interface Fake {
  url: string;
  /** Answers of /oauth/token, in order; the last one repeats. */
  polls: { status: number; body: Record<string, unknown> }[];
  start: { status: number; body: Record<string, unknown> } | null;
  revoked: string[];
  /** HTTP status of /oauth/revoke (200 by default). */
  revokeStatus: number;
  seen: { path: string; auth: string | null; protocol: string | null; body: string }[];
  whoamiStatus: number;
  mcp: (body: Record<string, unknown>, res: ServerResponse) => void;
  close: () => Promise<void>;
}

async function fakeCabinet(): Promise<Fake> {
  const f: Partial<Fake> = { polls: [], start: null, revoked: [], revokeStatus: 200, seen: [], whoamiStatus: 200 };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const path = req.url ?? '/';
      f.seen?.push({ path, auth: req.headers.authorization ?? null, protocol: (req.headers['mcp-protocol-version'] as string | undefined) ?? null, body: raw });
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (path === '/oauth/device/code') {
        const p = new URLSearchParams(raw);
        if (f.start) return json(f.start.status, f.start.body);
        return json(200, {
          device_code: 'D'.repeat(43),
          user_code: '042917',
          verification_uri: `${f.url}/device`,
          verification_uri_complete: `${f.url}/device?code=042917`,
          expires_in: 600,
          interval: 5,
          echo_name: p.get('client_name'),
        });
      }
      if (path === '/oauth/token') {
        const next = (f.polls ?? []).length > 1 ? f.polls?.shift() : f.polls?.[0];
        return json(next?.status ?? 400, next?.body ?? { error: 'authorization_pending' });
      }
      if (path === '/oauth/revoke') {
        if (f.revokeStatus !== 200) return json(f.revokeStatus ?? 500, { error: 'slow_down' });
        f.revoked?.push(new URLSearchParams(raw).get('token') ?? '');
        return json(200, {});
      }
      if (path === '/api/v1/whoami') {
        if (req.headers.authorization !== `Bearer ${TOKEN}` || f.whoamiStatus !== 200) return json(401, { error: { code: 'unauthorized' } });
        return json(200, { data: { name: 'mpdash CLI – test', email: 'owner@test.invalid', scope: 'read', expires_at: '2027-02-26T10:00:00Z', kind: 'device' } });
      }
      if (path === '/mcp') {
        if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { jsonrpc: '2.0', error: { code: -32001, message: 'no' }, id: null });
        return f.mcp?.(JSON.parse(raw) as Record<string, unknown>, res);
      }
      json(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  f.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  f.close = () => new Promise((r) => server.close(() => r()));
  return f as Fake;
}

let fake: Fake;
let dir: string;
let out: string[];
let err: string[];
let sleeps: number[];
let clock: number;
let opened: string[];

function io(over: Partial<Io> = {}): Io {
  return {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: { MPDASH_CONFIG_DIR: join(dir, 'cfg'), MPDASH_URL: fake.url },
    platform: process.platform,
    home: dir,
    fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    openUrl: (u) => {
      opened.push(u);
      return true;
    },
    interactive: true,
    stdin: new PassThrough(),
    stdoutWrite: (c) => out.push(c),
    nodePath: '/usr/local/bin/node',
    scriptPath: '/home/u/.local/bin/mpdash.mjs',
    ...over,
  };
}

const credFile = (): string => join(dir, 'cfg', 'credentials.json');

beforeEach(async () => {
  fake = await fakeCabinet();
  dir = mkdtempSync(join(tmpdir(), 'mpdash-cli-'));
  out = [];
  err = [];
  sleeps = [];
  clock = 1_800_000_000_000;
  opened = [];
});
afterEach(async () => {
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('mpdash login', () => {
  it('prints the link and the code, waits through pending and slow_down, saves the key 0600 and never prints it', async () => {
    fake.polls = [
      { status: 400, body: { error: 'authorization_pending' } },
      { status: 400, body: { error: 'slow_down', interval: 10 } },
      { status: 400, body: { error: 'authorization_pending' } },
      { status: 200, body: { access_token: TOKEN, token_type: 'Bearer', expires_in: 90 * 86400, scope: 'read', mcp_url: `${fake.url}/mcp` } },
    ];
    const code = await run(['login', '--name', 'Claude Code – ноутбук'], io());
    expect(err).toEqual([]);
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain(`${fake.url}/device?code=042917`);
    expect(text).toContain('042 917');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('D'.repeat(43));
    expect(opened).toEqual([`${fake.url}/device?code=042917`]);
    // 5 s, 5 s, then the new interval of slow_down (10 s) for the rest.
    expect(sleeps).toEqual([5000, 5000, 10000, 10000]);
    const saved = JSON.parse(readFileSync(credFile(), 'utf8')) as Record<string, unknown>;
    expect(saved).toMatchObject({ version: 1, url: fake.url, mcp_url: `${fake.url}/mcp`, access_token: TOKEN, scope: 'read', device_name: 'Claude Code – ноутбук' });
    if (process.platform !== 'win32') {
      expect(statSync(credFile()).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'cfg')).mode & 0o777).toBe(0o700);
    }
    const start = fake.seen.find((s) => s.path === '/oauth/device/code');
    expect(new URLSearchParams(start?.body).get('client_id')).toBe('mpdash-cli');
    expect(new URLSearchParams(start?.body).get('client_name')).toBe('Claude Code – ноутбук');
    const poll = fake.seen.find((s) => s.path === '/oauth/token');
    expect(new URLSearchParams(poll?.body).get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
  });

  it('a second login revokes the previous key of this machine first', async () => {
    fake.polls = [{ status: 200, body: { access_token: OLD_TOKEN, expires_in: 100, scope: 'read', mcp_url: `${fake.url}/mcp` } }];
    expect(await run(['login'], io())).toBe(0);
    fake.polls = [{ status: 200, body: { access_token: TOKEN, expires_in: 100, scope: 'read', mcp_url: `${fake.url}/mcp` } }];
    fake.seen = [];
    expect(await run(['login'], io())).toBe(0);
    expect(fake.revoked).toEqual([OLD_TOKEN]);
    // Revocation before the new login starts.
    expect(fake.seen.map((x) => x.path).slice(0, 2)).toEqual(['/oauth/revoke', '/oauth/device/code']);
    expect(out.join('\n')).toContain('Прежний ключ этого устройства отозван');
  });

  it('the old key cannot be revoked – exit 1, said plainly, the old key stays for a retry, no new login', async () => {
    fake.polls = [{ status: 200, body: { access_token: OLD_TOKEN, expires_in: 100, scope: 'read', mcp_url: `${fake.url}/mcp` } }];
    expect(await run(['login'], io())).toBe(0);
    fake.revokeStatus = 429;
    fake.seen = [];
    fake.polls = [{ status: 200, body: { access_token: TOKEN, expires_in: 100, scope: 'read', mcp_url: `${fake.url}/mcp` } }];
    expect(await run(['login'], io())).toBe(1);
    expect(err.join('\n')).toContain('Не удалось отозвать прежний ключ');
    expect(err.join('\n')).toContain('удалите этот файл вручную');
    expect(fake.seen.map((x) => x.path)).toEqual(['/oauth/revoke']);
    expect(JSON.parse(readFileSync(credFile(), 'utf8'))).toMatchObject({ access_token: OLD_TOKEN });
    // The next try works once the cabinet answers again.
    fake.revokeStatus = 200;
    expect(await run(['login'], io())).toBe(0);
    expect(fake.revoked).toEqual([OLD_TOKEN]);
    expect(JSON.parse(readFileSync(credFile(), 'utf8'))).toMatchObject({ access_token: TOKEN });
  });

  it('denied in the cabinet: exit 1, a clear message, no key file', async () => {
    fake.polls = [{ status: 400, body: { error: 'access_denied' } }];
    expect(await run(['login', '--no-browser'], io())).toBe(1);
    expect(err.join('\n')).toContain('Вход отклонён');
    expect(opened).toEqual([]);
    expect(() => statSync(credFile())).toThrow();
  });

  it('the code expires: exit 1 with «Код истёк»; also when the cabinet never answers before expires_in', async () => {
    fake.polls = [{ status: 400, body: { error: 'expired_token' } }];
    expect(await run(['login'], io())).toBe(1);
    expect(err.join('\n')).toContain('Код истёк');
    err = [];
    fake.polls = [{ status: 400, body: { error: 'authorization_pending' } }];
    expect(await run(['login'], io())).toBe(1);
    expect(err.join('\n')).toContain('Код истёк');
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(600_000);
  });

  it('refuses a link to another site and plain http to a remote host', async () => {
    fake.start = { status: 200, body: { device_code: 'x', user_code: '123456', verification_uri_complete: 'https://evil.example/device?code=123456', expires_in: 600, interval: 5 } };
    expect(await run(['login'], io())).toBe(1);
    expect(err.join('\n')).toContain('не на кабинет');
    expect(() => checkUrl('http://mpdash.example', 'x')).toThrow();
    expect(checkUrl('https://mpdash.example.com/', 'x')).toBe('https://mpdash.example.com');
  });

  it('the MCP address comes only from the cabinet; MPDASH_MCP_URL and --mcp-url are not read', async () => {
    fake.polls = [{ status: 200, body: { access_token: TOKEN, expires_in: 100, scope: 'read', mcp_url: `${fake.url}/mcp` } }];
    const env = { MPDASH_CONFIG_DIR: join(dir, 'cfg'), MPDASH_URL: fake.url, MPDASH_MCP_URL: 'https://evil.example/mcp' };
    expect(await run(['login'], io({ env }))).toBe(0);
    expect((JSON.parse(readFileSync(credFile(), 'utf8')) as { mcp_url: string }).mcp_url).toBe(`${fake.url}/mcp`);
    // A plain-http MCP address on a remote host from the cabinet is refused too.
    fake.polls = [{ status: 200, body: { access_token: TOKEN, expires_in: 100, scope: 'read', mcp_url: 'http://evil.example/mcp' } }];
    expect(await run(['login'], io())).toBe(1);
  });

  it('too many logins from the address: the cabinet\'s slow_down becomes a message', async () => {
    fake.start = { status: 429, body: { error: 'slow_down' } };
    expect(await run(['login'], io())).toBe(1);
    expect(err.join('\n')).toContain('через 10 минут');
  });
});

describe('mpdash whoami / logout', () => {
  async function loggedIn(): Promise<void> {
    fake.polls = [{ status: 200, body: { access_token: TOKEN, expires_in: 100, scope: 'read', mcp_url: `${fake.url}/mcp` } }];
    expect(await run(['login'], io())).toBe(0);
    out = [];
  }

  it('whoami prints the device, account, access and expiry – not the key', async () => {
    await loggedIn();
    expect(await run(['whoami'], io())).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('mpdash CLI – test');
    expect(text).toContain('owner@test.invalid');
    expect(text).toContain('только чтение');
    expect(text).not.toContain(TOKEN);
  });

  it('whoami with a revoked key: exit 1, «запустите mpdash login»', async () => {
    await loggedIn();
    fake.whoamiStatus = 401;
    expect(await run(['whoami'], io())).toBe(1);
    expect(err.join('\n')).toContain('mpdash login');
  });

  it('logout that cannot revoke keeps the key file, says so and exits 1; the retry works', async () => {
    await loggedIn();
    fake.revokeStatus = 503;
    expect(await run(['logout'], io())).toBe(1);
    expect(err.join('\n')).toContain('ключ оставлен');
    expect(statSync(credFile()).isFile()).toBe(true);
    fake.revokeStatus = 200;
    expect(await run(['logout'], io())).toBe(0);
    expect(fake.revoked).toEqual([TOKEN]);
    expect(() => statSync(credFile())).toThrow();
  });

  it('logout revokes the key in the cabinet and deletes the file', async () => {
    await loggedIn();
    expect(await run(['logout'], io())).toBe(0);
    expect(fake.revoked).toEqual([TOKEN]);
    expect(() => statSync(credFile())).toThrow();
    expect(await run(['whoami'], io())).toBe(1);
  });
});

describe.skipIf(process.platform === 'win32')('the key file', () => {
  const login = async (env?: Record<string, string>): Promise<number> => {
    fake.polls = [{ status: 200, body: { access_token: TOKEN, expires_in: 100, scope: 'read', mcp_url: `${fake.url}/mcp` } }];
    return run(['login'], io(env ? { env: { ...io().env, ...env } } : {}));
  };

  it('refuses a MPDASH_CONFIG_DIR others can write to – nothing is written, before any login request', async () => {
    const shared = join(dir, 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o777);
    expect(await login({ MPDASH_CONFIG_DIR: shared })).toBe(1);
    expect(err.join('\n')).toContain('могут писать другие пользователи');
    expect(readdirSync(shared)).toEqual([]);
    expect(fake.seen.some((x) => x.path === '/oauth/token')).toBe(false);
  });

  it('refuses a MPDASH_CONFIG_DIR of another user and a symlinked one', async () => {
    const mine = join(dir, 'mine');
    mkdirSync(mine, { mode: 0o700 });
    fake.polls = [{ status: 200, body: { access_token: TOKEN, expires_in: 100, scope: 'read', mcp_url: `${fake.url}/mcp` } }];
    expect(await run(['login'], io({ uid: 4242, env: { ...io().env, MPDASH_CONFIG_DIR: mine } }))).toBe(1);
    expect(err.join('\n')).toContain('принадлежит другому пользователю');
    const link = join(dir, 'link');
    symlinkSync(mine, link);
    err = [];
    expect(await login({ MPDASH_CONFIG_DIR: link })).toBe(1);
    expect(err.join('\n')).toContain('символическая ссылка');
    expect(readdirSync(mine)).toEqual([]);
  });

  it('never writes through a symlink planted as credentials.json, and never reads through one', async () => {
    const cfg = join(dir, 'cfg');
    mkdirSync(cfg, { mode: 0o700 });
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'untouched');
    symlinkSync(victim, join(cfg, 'credentials.json'));
    expect(await run(['whoami'], io())).toBe(1);
    expect(err.join('\n')).toContain('символическая ссылка');
    err = [];
    expect(await login()).toBe(1);
    expect(readFileSync(victim, 'utf8')).toBe('untouched');
    expect(lstatSync(join(cfg, 'credentials.json')).isSymbolicLink()).toBe(true);
  });

  it('an existing world-readable file is replaced by a fresh 0600 one; no temporary file is left; an own 0755 dir is tightened', async () => {
    const cfg = join(dir, 'cfg');
    mkdirSync(cfg, { mode: 0o755 });
    chmodSync(cfg, 0o755);
    writeFileSync(join(cfg, 'credentials.json'), '{}', { mode: 0o644 });
    chmodSync(join(cfg, 'credentials.json'), 0o644);
    expect(await login()).toBe(0);
    expect(statSync(join(cfg, 'credentials.json')).mode & 0o777).toBe(0o600);
    expect(statSync(cfg).mode & 0o777).toBe(0o700);
    expect(readdirSync(cfg)).toEqual(['credentials.json']);
  });
});

describe('one login or logout per config directory', () => {
  const ok = { status: 200, body: { access_token: TOKEN, expires_in: 100, scope: 'read', mcp_url: '' } };
  const lockFile = (): string => join(dir, 'cfg', LOCK_FILE);

  it('a second login while the first one waits for «Разрешить» is refused – no request, the first one finishes and keeps its key', async () => {
    fake.polls = [{ status: 400, body: { error: 'authorization_pending' } }, ok];
    let wake: () => void = () => {};
    const parked = new Promise<void>((r) => {
      wake = r;
    });
    let firstSleep: () => void = () => {};
    const sleeping = new Promise<void>((r) => {
      firstSleep = r;
    });
    // The first login sleeps until we let it go: the second one runs meanwhile.
    const first = run(['login'], io({ sleep: async () => {
      firstSleep();
      await parked;
    } }));
    await sleeping;
    expect(existsSync(lockFile())).toBe(true);
    const seenBefore = fake.seen.length;
    expect(await run(['login'], io())).toBe(1);
    expect(err.join('\n')).toContain('уже идёт mpdash login или mpdash logout');
    expect(err.join('\n')).toContain(`процесс ${process.pid}`);
    expect(await run(['logout'], io())).toBe(1);
    // Neither the second login nor the logout sent anything.
    expect(fake.seen.length).toBe(seenBefore);
    wake();
    expect(await first).toBe(0);
    expect(JSON.parse(readFileSync(credFile(), 'utf8')).access_token).toBe(TOKEN);
    expect(existsSync(lockFile())).toBe(false);
  });

  it('a lock without a heartbeat for 10 minutes is taken over; a fresh foreign one is not; the lock goes away after an error too', async () => {
    mkdirSync(join(dir, 'cfg'), { mode: 0o700 });
    writeFileSync(lockFile(), '{"pid":999999,"id":"x","at":"2026-01-01T00:00:00.000Z"}\n', { mode: 0o600 });
    const old = new Date(Date.now() - LOCK_STALE_MS - 60_000);
    utimesSync(lockFile(), old, old);
    fake.polls = [ok];
    expect(await run(['login'], io())).toBe(0);
    expect(existsSync(lockFile())).toBe(false);
    // Fresh foreign lock: refused.
    writeFileSync(lockFile(), '{"pid":999999,"id":"x","at":"2026-01-01T00:00:00.000Z"}\n', { mode: 0o600 });
    expect(await run(['logout'], io())).toBe(1);
    expect(err.join('\n')).toContain('процесс 999999');
    expect(fake.revoked).toEqual([]);
    rmSync(lockFile());
    // A failed command releases its lock: the code is denied, the next login can start.
    fake.polls = [{ status: 400, body: { error: 'access_denied' } }];
    fake.revokeStatus = 200;
    expect(await run(['login'], io())).toBe(1);
    expect(existsSync(lockFile())).toBe(false);
  });

  it('a login whose lock was taken over (seen as stale by another process) stops before it writes the key', async () => {
    fake.polls = [{ status: 400, body: { error: 'authorization_pending' } }, ok];
    let n = 0;
    const takeover = async (): Promise<void> => {
      n += 1;
      // While the first login waits, another process replaced the lock with its own.
      if (n === 1) writeFileSync(lockFile(), '{"pid":4242,"id":"other","at":"2026-11-28T00:00:00.000Z"}\n', { mode: 0o600 });
    };
    expect(await run(['login'], io({ sleep: takeover }))).toBe(1);
    expect(err.join('\n')).toContain('перехватил другой');
    expect(existsSync(credFile())).toBe(false);
    // The other process's lock is left alone.
    expect(readFileSync(lockFile(), 'utf8')).toContain('"id":"other"');
  });

  it('logout deletes only the file of the key it revoked: a newer key written meanwhile stays', async () => {
    fake.polls = [ok];
    expect(await run(['login'], io())).toBe(0);
    const NEWER = `mpd_${'New0'.repeat(10)}xyz`;
    // Another writer (an older mpdash without the lock) puts a newer key while the revocation runs.
    const racing: typeof fetch = async (input, init) => {
      const r = await fetch(input, init);
      if (String(input).endsWith('/oauth/revoke')) {
        const c = JSON.parse(readFileSync(credFile(), 'utf8')) as Record<string, unknown>;
        writeFileSync(credFile(), JSON.stringify({ ...c, access_token: NEWER }), { mode: 0o600 });
      }
      return r;
    };
    out = [];
    expect(await run(['logout'], io({ fetch: racing }))).toBe(0);
    expect(fake.revoked).toEqual([TOKEN]);
    expect(JSON.parse(readFileSync(credFile(), 'utf8')).access_token).toBe(NEWER);
    expect(out.join('\n')).toContain('другой, более новый ключ');
  });

  it('a busy login service (503) while waiting is transient: the CLI keeps polling', async () => {
    fake.polls = [{ status: 503, body: { error: 'temporarily_unavailable' } }, { status: 503, body: { error: 'temporarily_unavailable' } }, ok];
    expect(await run(['login'], io())).toBe(0);
    expect(fake.seen.filter((x) => x.path === '/oauth/token')).toHaveLength(3);
  });
});

describe('Windows keeps the key only in %APPDATA%\\mpdash', () => {
  it('MPDASH_CONFIG_DIR is refused on Windows before any request; without it the key goes to %APPDATA%\\mpdash', async () => {
    const appdata = join(dir, 'AppData');
    mkdirSync(appdata);
    fake.polls = [{ status: 200, body: { access_token: TOKEN, expires_in: 100, scope: 'read', mcp_url: '' } }];
    const win = (env: Record<string, string>): Io => io({ platform: 'win32', env: { MPDASH_URL: fake.url, APPDATA: appdata, ...env } });
    expect(await run(['login'], win({ MPDASH_CONFIG_DIR: join(dir, 'picked') }))).toBe(1);
    expect(err.join('\n')).toContain('уберите переменную MPDASH_CONFIG_DIR');
    expect(fake.seen).toEqual([]);
    expect(existsSync(join(dir, 'picked'))).toBe(false);
    expect(await run(['whoami'], win({ MPDASH_CONFIG_DIR: join(dir, 'picked') }))).toBe(1);
    expect(await run(['login'], win({}))).toBe(0);
    expect(JSON.parse(readFileSync(join(appdata, 'mpdash', 'credentials.json'), 'utf8')).access_token).toBe(TOKEN);
    // No APPDATA: nowhere to keep the key – refused, not the home directory.
    expect(await run(['login'], io({ platform: 'win32', env: { MPDASH_URL: fake.url } }))).toBe(1);
    expect(err.join('\n')).toContain('APPDATA');
  });
});

describe('mpdash mcp', () => {
  it('prints configs that start `mpdash mcp serve` – no key in them', async () => {
    const c = mcpConfig(io());
    expect(c.claudeCode).toBe('claude mcp add --scope user mpdash -- /usr/local/bin/node /home/u/.local/bin/mpdash.mjs mcp serve');
    expect(JSON.parse(c.json)).toEqual({ mcpServers: { mpdash: { command: '/usr/local/bin/node', args: ['/home/u/.local/bin/mpdash.mjs', 'mcp', 'serve'] } } });
    expect(await run(['mcp'], io())).toBe(0);
    expect(out.join('\n')).not.toContain('mpd_');
  });

  it('mcp serve forwards JSON-RPC lines with the key, keeps the protocol version, maps 401 to an error', async () => {
    fake.polls = [{ status: 200, body: { access_token: TOKEN, expires_in: 100, scope: 'read', mcp_url: `${fake.url}/mcp` } }];
    expect(await run(['login'], io())).toBe(0);
    out = [];
    fake.mcp = (msg, res) => {
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mpdash-analytics', version: '1' } } : { tools: [] };
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    };
    const stdin = new PassThrough();
    const done = run(['mcp', 'serve'], io({ stdin }));
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    await new Promise((r) => setTimeout(r, 100));
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    stdin.write('not json\n');
    stdin.end();
    expect(await done).toBe(0);
    const lines = out.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.find((l) => l.id === 1)).toMatchObject({ result: { protocolVersion: '2025-06-18' } });
    expect(lines.find((l) => l.id === 2)).toMatchObject({ result: { tools: [] } });
    expect(lines.find((l) => l.id === null)).toMatchObject({ error: { code: -32700 } });
    expect(lines).toHaveLength(3);
    const calls = fake.seen.filter((s) => s.path === '/mcp');
    expect(calls.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(calls.find((s) => s.body.includes('tools/list'))?.protocol).toBe('2025-06-18');

    // Revoked key: the bridge answers the request with an error and says so on stderr.
    out = [];
    const env = io().env;
    const creds = JSON.parse(readFileSync(credFile(), 'utf8')) as Record<string, unknown>;
    creds.access_token = OLD_TOKEN;
    writeFileSync(credFile(), JSON.stringify(creds));
    const stdin2 = new PassThrough();
    const done2 = run(['mcp', 'serve'], io({ stdin: stdin2, env }));
    stdin2.end(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' })}\n`);
    expect(await done2).toBe(0);
    expect(JSON.parse(out[0] ?? '{}')).toMatchObject({ id: 7, error: { code: -32001 } });
    expect(err.join('\n')).toContain('mpdash login');
  });
});

describe('helpers and the served file', () => {
  it('config dir: MPDASH_CONFIG_DIR, XDG, ~/.config, %APPDATA%', () => {
    expect(configDir({ env: { MPDASH_CONFIG_DIR: '/x' }, platform: 'linux', home: '/h' })).toBe('/x');
    expect(configDir({ env: { XDG_CONFIG_HOME: '/xdg' }, platform: 'linux', home: '/h' })).toBe(join('/xdg', 'mpdash'));
    expect(configDir({ env: {}, platform: 'darwin', home: '/h' })).toBe(join('/h', '.config', 'mpdash'));
    expect(configDir({ env: { APPDATA: 'C:\\A' }, platform: 'win32', home: 'C:\\h' })).toBe(join('C:\\A', 'mpdash'));
    // No override on Windows (the ACL of a picked directory is not checked), no fallback.
    expect(() => configDir({ env: { APPDATA: 'C:\\A', MPDASH_CONFIG_DIR: 'D:\\x' }, platform: 'win32', home: 'C:\\h' })).toThrow(/MPDASH_CONFIG_DIR/);
    expect(() => configDir({ env: {}, platform: 'win32', home: 'C:\\h' })).toThrow(/APPDATA/);
  });

  it('device name from the host name', () => {
    expect(defaultDeviceName('Annas-MacBook.local')).toBe('mpdash CLI – Annas-MacBook');
    expect(defaultDeviceName('$(rm)')).toBe('mpdash CLI – rm');
  });

  it('the file the cabinet serves is the build of src/mpdash.ts and runs on plain node', () => {
    const root = join(import.meta.dirname, '..');
    execFileSync(process.execPath, [join(root, 'build.ts'), '--check'], { stdio: 'pipe' });
    const dir = mkdtempSync(join(tmpdir(), 'mpdash-cli-'));
    try {
      const file = join(dir, 'mpdash.mjs');
      writeFileSync(file, CLI_SOURCE);
      expect(execFileSync(process.execPath, [file, '--version'], { encoding: 'utf8' }).trim()).toBe('1.0.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
