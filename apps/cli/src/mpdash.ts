#!/usr/bin/env node
// mpdash – connects a computer or an AI agent to the cabinet without copying secrets by
// hand (docs/api/cli-login.md). Login by a link and a 6-digit code:
// OAuth 2.0 Device Authorization Grant (RFC 8628), as `gh auth login` does it.
//
//   mpdash login [--name N] [--no-browser]   link + code, waits for «Разрешить», saves the key (0600)
//   mpdash whoami                            which device, account, access and expiry
//   mpdash logout                            revokes the key on the server, then deletes it here
//                                          (kept when the revocation fails, so it can be retried)
//   mpdash mcp [--json]                      how to connect MCP clients (Claude Code, Claude Desktop, …)
//   mpdash mcp serve                         stdio MCP server for those clients: forwards to the
//                                          cabinet's MCP with the saved key
//
// One file, Node.js 20+ built-ins only (fetch), no dependencies: the cabinet serves the same code
// as /cli/mpdash.mjs (types stripped by apps/cli/build.ts) with the three constants below set to
// its own name and addresses. The key is never printed: stdout gets
// only the link and the code. It goes only to the cabinet and to the MCP address the cabinet
// itself names in the token answer (no flag can point it elsewhere); redirects are refused.
// Environment: MPDASH_URL (other deployment), MPDASH_CONFIG_DIR (where the key is kept; not on
// Windows – there the key lives only in %APPDATA%\mpdash), MPDASH_NO_BROWSER=1.
// login and logout of one config directory never run at once: an exclusive lock file
// (.mpdash.lock, O_EXCL, pid; stale after 10 minutes without a heartbeat) serialises them.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rename, unlink, utimes } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const VERSION = '1.0.0';
export const BRAND_NAME = 'Marketplace Dashboard';
export const DEFAULT_URL = 'https://mpdash.example.com';
export const DEFAULT_MCP_URL = 'https://mpdash-mcp.example.com/mcp';
export const CLIENT_ID = 'mpdash-cli';
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const KEY_FORMAT = /^mpd_[0-9A-Za-z]{43}$/;

export interface Credentials {
  version: 1;
  url: string;
  mcp_url: string;
  access_token: string;
  scope: string;
  device_name: string;
  created_at: string;
  expires_at: string;
}

/** Everything the commands touch outside the process: injected, so tests need no network or terminal. */
export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Record<string, string | undefined>;
  platform: string;
  home: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Opens the link in a browser; false – could not or should not. */
  openUrl: (url: string) => boolean;
  interactive: boolean;
  /** stdio of `mpdash mcp serve`. */
  stdin: NodeJS.ReadableStream;
  stdoutWrite: (chunk: string) => void;
  /** Absolute paths for the MCP client config: node and this script. */
  nodePath: string;
  scriptPath: string;
  /** User id that must own the key directory (POSIX); default process.getuid(). */
  uid?: number;
}

export class CliError extends Error {}

// ---------- configuration ----------

/**
 * Directory of the key: on Windows only %APPDATA%\mpdash (the CLI does not
 * check Windows ACLs, so it never writes to a directory the user picked – MPDASH_CONFIG_DIR is
 * refused there); elsewhere MPDASH_CONFIG_DIR, else $XDG_CONFIG_HOME/mpdash or ~/.config/mpdash.
 */
export function configDir(io: Pick<Io, 'env' | 'platform' | 'home'>): string {
  if (io.platform === 'win32') {
    if (io.env.MPDASH_CONFIG_DIR) {
      throw new CliError('На Windows ключ хранится только в %APPDATA%\\mpdash: уберите переменную MPDASH_CONFIG_DIR.');
    }
    if (!io.env.APPDATA) throw new CliError('Не задана переменная APPDATA – некуда сохранить ключ.');
    return join(io.env.APPDATA, 'mpdash');
  }
  if (io.env.MPDASH_CONFIG_DIR) return io.env.MPDASH_CONFIG_DIR;
  return join(io.env.XDG_CONFIG_HOME || join(io.home, '.config'), 'mpdash');
}

export function credentialsPath(io: Pick<Io, 'env' | 'platform' | 'home'>): string {
  return join(configDir(io), 'credentials.json');
}

/** https only; http only to this machine (local tests). */
export function checkUrl(raw: string, what: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CliError(`${what}: неверный адрес ${JSON.stringify(raw)}`);
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new CliError(`${what}: нужен адрес https://`);
  if (u.username || u.password) throw new CliError(`${what}: адрес без логина и пароля`);
  return u.toString().replace(/\/$/, '');
}

function isCredentials(v: unknown): v is Credentials {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    o.version === 1 &&
    typeof o.url === 'string' &&
    typeof o.mcp_url === 'string' &&
    typeof o.access_token === 'string' &&
    KEY_FORMAT.test(o.access_token) &&
    typeof o.scope === 'string' &&
    typeof o.device_name === 'string' &&
    typeof o.created_at === 'string' &&
    typeof o.expires_at === 'string'
  );
}

type DirIo = Pick<Io, 'env' | 'platform' | 'home' | 'uid'>;

// O_NOFOLLOW is POSIX only; on Windows the symlink checks below stay (lstat).
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/**
 * The key's directory must be a real directory (not a symlink) of this user that nobody else
 * can write to: in a shared or foreign directory another user could swap the file
 * or read the key. On Windows the ACL is not checked (no POSIX owner and mode).
 * false – the directory does not exist.
 */
async function checkConfigDir(io: DirIo, dir: string): Promise<boolean> {
  let st;
  try {
    st = await lstat(dir);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) throw new CliError(`Каталог ключа ${dir} – символическая ссылка: укажите настоящий каталог в MPDASH_CONFIG_DIR.`);
  if (!st.isDirectory()) throw new CliError(`${dir} – не каталог: укажите каталог для ключа в MPDASH_CONFIG_DIR.`);
  if (io.platform === 'win32') return true;
  const uid = io.uid ?? process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new CliError(`Каталог ключа ${dir} принадлежит другому пользователю – ключ туда не пишется и не читается. Укажите свой каталог в MPDASH_CONFIG_DIR.`);
  }
  if ((st.mode & 0o022) !== 0) {
    throw new CliError(
      `В каталог ключа ${dir} могут писать другие пользователи (права ${(st.mode & 0o777).toString(8)}) – ключ туда не пишется и не читается. Выполните chmod 700 ${dir} или укажите другой MPDASH_CONFIG_DIR.`,
    );
  }
  return true;
}

export async function loadCredentials(io: DirIo): Promise<Credentials | null> {
  if (!(await checkConfigDir(io, configDir(io)))) return null;
  let text: string;
  const file = credentialsPath(io);
  // Never through a symlink: lstat first (Windows has no O_NOFOLLOW), then O_NOFOLLOW (ELOOP)
  // closes the window between the two on POSIX.
  try {
    if ((await lstat(file)).isSymbolicLink()) throw new CliError(`${file} – символическая ссылка: ключ по ней не читается.`);
  } catch (e) {
    if (e instanceof CliError) throw e;
    return null;
  }
  try {
    const fh = await open(file, constants.O_RDONLY | NOFOLLOW);
    try {
      text = await fh.readFile('utf8');
    } finally {
      await fh.close();
    }
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ELOOP') throw new CliError(`${credentialsPath(io)} – символическая ссылка: ключ по ней не читается.`);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isCredentials(parsed) ? parsed : null;
}

/**
 * Writes the key readable by this user only: a safe directory (checkConfigDir, own
 * one tightened to 0700), a temporary file with a random name created exclusively (O_EXCL, never
 * through a symlink) in the same directory, fchmod 0600, fsync, then an atomic rename over the
 * old file. Every failure stops with an error – the key is never left with looser rights.
 */
export async function saveCredentials(io: DirIo, c: Credentials): Promise<string> {
  const dir = await ensureConfigDir(io);
  const posix = io.platform !== 'win32';
  const file = credentialsPath(io);
  try {
    const st = await lstat(file);
    if (!st.isFile()) throw new CliError(`${file} – не обычный файл (символическая ссылка?) – ключ не сохранён. Удалите его и повторите вход.`);
  } catch (e) {
    if (e instanceof CliError) throw e;
    // ENOENT: no file yet.
  }
  const tmp = join(dir, `.credentials.${randomBytes(12).toString('hex')}.tmp`);
  let fh;
  try {
    fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  } catch {
    throw new CliError(`Не удалось создать файл ключа в ${dir} – ключ не сохранён.`);
  }
  try {
    if (posix) {
      try {
        await fh.chmod(0o600);
      } catch {
        throw new CliError(`Не удалось выставить права 0600 на файл ключа в ${dir} – ключ не сохранён.`);
      }
    }
    await fh.writeFile(`${JSON.stringify(c, null, 2)}\n`, 'utf8');
    await fh.sync();
    await fh.close();
    await rename(tmp, file);
  } catch (e) {
    await fh.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    if (e instanceof CliError) throw e;
    throw new CliError(`Не удалось записать ключ в ${dir} – ключ не сохранён.`);
  }
  if (posix) {
    // The rename itself survives a crash only after the directory is synced.
    const d = await open(dir, constants.O_RDONLY).catch(() => null);
    await d?.sync().catch(() => {});
    await d?.close().catch(() => {});
  }
  return file;
}

/** The key's directory, created 0700 if missing, checked (checkConfigDir), an own looser one tightened. */
async function ensureConfigDir(io: DirIo): Promise<string> {
  const dir = configDir(io);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await checkConfigDir(io, dir);
  if (io.platform !== 'win32' && ((await lstat(dir)).mode & 0o077) !== 0) {
    try {
      await chmod(dir, 0o700);
    } catch {
      throw new CliError(`Не удалось закрыть каталог ключа ${dir} (chmod 700) – ключ не сохранён.`);
    }
  }
  return dir;
}

/**
 * Deletes the key file only if it still holds `token`: a key another login wrote
 * meanwhile is never deleted. true – deleted or already gone; false – another key is there.
 */
async function removeIfSame(io: DirIo, token: string): Promise<boolean> {
  const now = await loadCredentials(io);
  if (now && now.access_token !== token) return false;
  await unlink(credentialsPath(io)).catch(() => {});
  return true;
}

// ---------- lock of the config directory ----------

export const LOCK_FILE = '.mpdash.lock';
/** A lock whose heartbeat (mtime) is older than this belongs to a process that is gone. */
export const LOCK_STALE_MS = 10 * 60_000;

export interface DirLock {
  /** The random id written into the lock file. */
  id: string;
  /** Marks the lock alive (a long login calls it on every poll); false – the lock is not ours any more. */
  beat: () => Promise<boolean>;
  /** true while the lock file is still the one this process wrote. */
  held: () => Promise<boolean>;
  release: () => Promise<void>;
}

/** Stops a command whose lock was taken over (it was considered stale by another process). */
async function stillHeld(lock: DirLock): Promise<void> {
  if (!(await lock.held())) {
    throw new CliError('Блокировку каталога ключа перехватил другой mpdash login или mpdash logout – эта команда остановлена, ключ не тронут.');
  }
}

/**
 * Takes the lock of the key's directory: `.mpdash.lock` created exclusively (O_EXCL, never
 * through a symlink, 0600) with the pid and a random id. Held by another live process – a clear
 * error, nothing is done; a lock without a heartbeat for LOCK_STALE_MS is taken over (once,
 * O_EXCL decides between two takers). release() deletes only a lock that is still ours.
 * Takeover race: two processes that both saw the same stale lock – the file is deleted
 * only if it is still that file (same inode and mtime, checked again right before unlink), and
 * the commands call held() before they write or delete the key, so a process whose fresh lock
 * was taken anyway stops instead of writing next to the other one.
 */
export async function lockConfigDir(io: DirIo, clock: () => number = Date.now): Promise<DirLock> {
  const dir = await ensureConfigDir(io);
  const file = join(dir, LOCK_FILE);
  const id = randomBytes(12).toString('hex');
  // Wall-clock time of the file system, not the injected io.now(): the lock is between real processes.
  const body = `${JSON.stringify({ pid: process.pid, id, at: new Date(clock()).toISOString() })}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fh;
    try {
      fh = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw new CliError(`Не удалось создать файл блокировки в ${dir}.`);
      const st = await lstat(file).catch(() => null);
      if (st === null) continue;
      if (!st.isFile()) throw new CliError(`${file} – не обычный файл: удалите его и повторите.`);
      if (clock() - st.mtimeMs < LOCK_STALE_MS) {
        const pid = /"pid":([0-9]{1,10})/.exec(await readFile(file, 'utf8').catch(() => ''))?.[1];
        throw new CliError(
          `В этом каталоге уже идёт mpdash login или mpdash logout${pid ? ` (процесс ${pid})` : ''} – дождитесь его окончания и повторите. Если такого процесса нет, удалите ${file}.`,
        );
      }
      // Stale: the process that held it is gone (crash, kill -9). Removed only if it is still the
      // same stale file (another taker may have replaced it with its fresh lock meanwhile).
      const again = await lstat(file).catch(() => null);
      if (again !== null && again.ino === st.ino && again.mtimeMs === st.mtimeMs) await unlink(file).catch(() => {});
      continue;
    }
    try {
      await fh.writeFile(body, 'utf8');
    } finally {
      await fh.close();
    }
    const ours = async (): Promise<boolean> => (await readFile(file, 'utf8').catch(() => '')) === body;
    return {
      id,
      held: ours,
      beat: async () => {
        const t = new Date(clock());
        if (!(await ours())) return false;
        await utimes(file, t, t).catch(() => {});
        return true;
      },
      release: async () => {
        if (await ours()) await unlink(file).catch(() => {});
      },
    };
  }
  throw new CliError(`В этом каталоге уже идёт mpdash login или mpdash logout – дождитесь его окончания и повторите.`);
}

/** Runs `fn` holding the lock of the key's directory; the lock is released on every exit and on Ctrl+C. */
async function withDirLock<T>(io: Io, fn: (lock: DirLock) => Promise<T>): Promise<T> {
  const lock = await lockConfigDir(io);
  const file = join(configDir(io), LOCK_FILE);
  const onSignal = (): void => {
    // Synchronous on purpose: the process ends right after. Only our own lock is removed.
    try {
      const text = readFileSync(file, 'utf8');
      if (text.includes(`"id":"${lock.id}"`)) unlinkSync(file);
    } catch {
      // already gone
    }
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    return await fn(lock);
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await lock.release();
  }
}

// ---------- HTTP ----------

const UA = `mpdash-cli/${VERSION}`;

async function postForm(io: Io, url: string, params: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await io.fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': UA },
    body: new URLSearchParams(params).toString(),
    // A redirect would re-send the body (the key on /oauth/revoke) to another place.
    redirect: 'error',
  });
  const text = await res.text();
  let body: unknown = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  return { status: res.status, body: typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {} };
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ---------- commands ----------

export interface LoginOptions {
  url: string;
  name: string;
  browser: boolean;
}

export function formatCode(code: string): string {
  return /^[0-9]{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

function ruDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' });
}

/** Device name from the host: «mpdash CLI – <host>», at most 100 characters. */
export function defaultDeviceName(host: string): string {
  const h = host.replace(/\.local$/, '').replace(/[^\p{L}\p{N}._ -]/gu, '').slice(0, 60);
  return h ? `mpdash CLI – ${h}` : 'mpdash CLI';
}

export async function login(io: Io, o: LoginOptions): Promise<number> {
  // One login or logout per config directory at a time: two parallel logins would
  // both read the same old key and the second would overwrite the first one's new key.
  return withDirLock(io, (lock) => loginLocked(io, o, lock));
}

async function loginLocked(io: Io, o: LoginOptions, lock: DirLock): Promise<number> {
  // The previous key of this machine is revoked first: if that fails, nothing is
  // overwritten – the key stays in its file, so `mpdash logout` / the next login can retry.
  const old = await loadCredentials(io);
  if (old) {
    await stillHeld(lock);
    const ok = await revoke(io, old).catch(() => false);
    if (!ok) {
      throw new CliError(
        `Не удалось отозвать прежний ключ этого устройства (нет связи с кабинетом или он отказал) – новый вход не начат, прежний ключ остался в ${credentialsPath(io)}. Повторите mpdash login позже. Если кабинета ${old.url} больше нет – отключите устройство в разделе «Подключения и API» и удалите этот файл вручную.`,
      );
    }
    await removeIfSame(io, old.access_token);
    io.out('Прежний ключ этого устройства отозван в кабинете.');
  }
  const start = await postForm(io, `${o.url}/oauth/device/code`, { client_id: CLIENT_ID, scope: 'read', client_name: o.name });
  if (start.status !== 200) {
    const e = str(start.body.error);
    if (e === 'slow_down') throw new CliError('Слишком много попыток входа с этого адреса – повторите через 10 минут.');
    if (e === 'temporarily_unavailable') throw new CliError('Сервис входа сейчас занят – повторите через минуту.');
    throw new CliError(`Кабинет не начал вход (HTTP ${start.status}${e ? `, ${e}` : ''}).`);
  }
  const deviceCode = str(start.body.device_code);
  const userCode = str(start.body.user_code);
  const link = str(start.body.verification_uri_complete) ?? str(start.body.verification_uri);
  const expiresIn = num(start.body.expires_in) ?? 600;
  let interval = Math.max(5, num(start.body.interval) ?? 5);
  if (!deviceCode || !userCode || !link) throw new CliError('Кабинет ответил без кода входа.');
  // The link is shown as the server gave it, but only on the cabinet's own origin.
  if (new URL(link).origin !== new URL(o.url).origin) throw new CliError('Ссылка входа ведёт не на кабинет – вход остановлен.');

  io.out(`Подключение к кабинету ${BRAND_NAME}`);
  io.out(`  1. Откройте ссылку: ${link}`);
  io.out(`  2. Проверьте код:   ${formatCode(userCode)}`);
  io.out(`  3. Нажмите «Разрешить». Ссылка и код действуют ${Math.round(expiresIn / 60)} минут.`);
  if (o.browser && io.interactive && io.openUrl(link)) io.out('Ссылка открыта в браузере.');
  io.out('Жду подтверждения…');

  const deadline = io.now() + expiresIn * 1000;
  let networkErrors = 0;
  while (io.now() < deadline) {
    await io.sleep(interval * 1000);
    if (!(await lock.beat())) await stillHeld(lock);
    let r: { status: number; body: Record<string, unknown> };
    try {
      r = await postForm(io, `${o.url}/oauth/token`, { grant_type: DEVICE_GRANT, client_id: CLIENT_ID, device_code: deviceCode });
      networkErrors = 0;
    } catch {
      networkErrors += 1;
      if (networkErrors >= 10) throw new CliError('Нет связи с кабинетом – проверьте интернет и запустите mpdash login ещё раз.');
      continue;
    }
    if (r.status === 200) {
      const token = str(r.body.access_token);
      if (!token || !KEY_FORMAT.test(token)) throw new CliError('Кабинет выдал ключ неизвестного вида – вход остановлен.');
      // MCP address: named by the cabinet in the token answer; the default only for the default cabinet.
      const named = str(r.body.mcp_url);
      const mcpUrl = named ? checkUrl(named, 'адрес MCP') : o.url === DEFAULT_URL ? DEFAULT_MCP_URL : '';
      const expires = new Date(io.now() + (num(r.body.expires_in) ?? 0) * 1000).toISOString();
      await stillHeld(lock);
      const file = await saveCredentials(io, {
        version: 1,
        url: o.url,
        mcp_url: mcpUrl,
        access_token: token,
        scope: str(r.body.scope) ?? 'read',
        device_name: o.name,
        created_at: new Date(io.now()).toISOString(),
        expires_at: expires,
      });
      io.out(`Готово: устройство «${o.name}» подключено, доступ – только чтение, до ${ruDate(expires)}.`);
      io.out(`Ключ сохранён в ${file} (доступ только у вашего пользователя).`);
      io.out('Проверка: mpdash whoami. Подключение MCP: mpdash mcp.');
      return 0;
    }
    const e = str(r.body.error);
    if (e === 'authorization_pending') continue;
    // 503 of a busy login service: transient, the code stays valid – poll again (like a network error).
    if (r.status === 503) {
      networkErrors += 1;
      if (networkErrors >= 10) throw new CliError('Сервис входа долго занят – запустите mpdash login ещё раз через минуту.');
      continue;
    }
    if (e === 'slow_down') {
      interval = Math.min(60, Math.max(interval + 5, num(r.body.interval) ?? 0));
      continue;
    }
    if (e === 'access_denied') throw new CliError('Вход отклонён в кабинете.');
    if (e === 'expired_token') throw new CliError('Код истёк – запустите mpdash login ещё раз.');
    throw new CliError(`Вход не удался (HTTP ${r.status}${e ? `, ${e}` : ''}) – запустите mpdash login ещё раз.`);
  }
  throw new CliError('Код истёк – запустите mpdash login ещё раз.');
}

async function revoke(io: Io, c: Credentials): Promise<boolean> {
  const r = await postForm(io, `${c.url}/oauth/revoke`, { token: c.access_token, token_type_hint: 'access_token' });
  return r.status === 200;
}

export async function logout(io: Io): Promise<number> {
  // Nothing to delete without the directory; else under its lock.
  if (!(await checkConfigDir(io, configDir(io)))) {
    io.out('Вход не выполнен – удалять нечего.');
    return 0;
  }
  return withDirLock(io, (lock) => logoutLocked(io, lock));
}

async function logoutLocked(io: Io, lock: DirLock): Promise<number> {
  const c = await loadCredentials(io);
  if (!c) {
    io.out('Вход не выполнен – удалять нечего.');
    return 0;
  }
  const ok = await revoke(io, c).catch(() => false);
  if (!ok) {
    // The key stays here: without it the revocation could not be retried.
    io.err(
      `Отозвать ключ в кабинете не удалось (нет связи или кабинет отказал) – ключ оставлен в ${credentialsPath(io)}. Повторите mpdash logout позже. Если кабинета ${c.url} больше нет – отключите устройство в разделе «Подключения и API» и удалите этот файл вручную.`,
    );
    return 1;
  }
  // Only the file that held the revoked key: a newer key written meanwhile stays.
  await stillHeld(lock);
  if (!(await removeIfSame(io, c.access_token))) {
    io.out(`Ключ отозван в кабинете. В ${credentialsPath(io)} уже лежит другой, более новый ключ – он не тронут.`);
    return 0;
  }
  io.out('Ключ отозван в кабинете и удалён с этого устройства.');
  return 0;
}

export async function whoami(io: Io): Promise<number> {
  const c = await loadCredentials(io);
  if (!c) throw new CliError('Вход не выполнен – запустите mpdash login.');
  const res = await io.fetch(`${c.url}/api/v1/whoami`, {
    headers: { authorization: `Bearer ${c.access_token}`, accept: 'application/json', 'user-agent': UA },
    redirect: 'error',
  });
  if (res.status === 401) throw new CliError('Ключ недействителен или отключён в кабинете – запустите mpdash login.');
  if (res.status !== 200) throw new CliError(`Кабинет ответил HTTP ${res.status} – повторите позже.`);
  const body: unknown = await res.json();
  const d = typeof body === 'object' && body !== null && 'data' in body ? (body.data as Record<string, unknown>) : {};
  io.out(`Устройство:   ${str(d.name) ?? c.device_name}`);
  io.out(`Аккаунт:      ${str(d.email) ?? '–'}`);
  io.out(`Доступ:       только чтение (${str(d.scope) ?? c.scope})`);
  io.out(`Действует до: ${ruDate(str(d.expires_at) ?? c.expires_at)}`);
  io.out(`Кабинет:      ${c.url}`);
  io.out(`MCP:          ${c.mcp_url}`);
  return 0;
}

/** MCP client configs: the client starts `mpdash mcp serve`, so no key goes into any config file. */
export function mcpConfig(io: Pick<Io, 'nodePath' | 'scriptPath'>): { claudeCode: string; json: string } {
  const q = (s: string): string => (/^[A-Za-z0-9_./:@-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
  return {
    claudeCode: `claude mcp add --scope user mpdash -- ${q(io.nodePath)} ${q(io.scriptPath)} mcp serve`,
    json: JSON.stringify({ mcpServers: { mpdash: { command: io.nodePath, args: [io.scriptPath, 'mcp', 'serve'] } } }, null, 2),
  };
}

export async function mcpPrint(io: Io, asJson: boolean): Promise<number> {
  const c = await loadCredentials(io);
  const cfg = mcpConfig(io);
  if (asJson) {
    io.out(cfg.json);
    return 0;
  }
  if (!c) io.err('Сначала выполните mpdash login – без ключа MCP не подключится.');
  io.out(`MCP кабинета ${BRAND_NAME} (только чтение). Ключ в настройки клиента не попадает: его подставляет mpdash mcp serve.`);
  io.out('');
  io.out('Claude Code:');
  io.out(`  ${cfg.claudeCode}`);
  io.out('');
  io.out('Claude Desktop, Cursor и другие клиенты (JSON, раздел mcpServers):');
  io.out(cfg.json);
  return 0;
}

/**
 * stdio MCP server for local clients: each JSON-RPC line from stdin is POSTed to the cabinet's MCP
 * (Streamable HTTP, stateless, JSON answers) with the saved key, the answer goes to stdout as one
 * line. Nothing but JSON-RPC is written to stdout; problems go to stderr.
 */
export async function mcpServe(io: Io): Promise<number> {
  const c = await loadCredentials(io);
  if (!c) throw new CliError('Вход не выполнен – запустите mpdash login.');
  if (!c.mcp_url) throw new CliError('Кабинет не сообщил адрес MCP – обновите кабинет или запустите mpdash login ещё раз.');
  let protocol: string | null = null;
  const send = (msg: unknown): void => io.stdoutWrite(`${JSON.stringify(msg)}\n`);
  const fail = (id: unknown, message: string): void => {
    if (id === undefined) return;
    send({ jsonrpc: '2.0', id, error: { code: -32001, message } });
  };
  const handle = async (line: string): Promise<void> => {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      return;
    }
    const id: unknown = typeof msg === 'object' && msg !== null && 'id' in msg ? msg.id : undefined;
    const headers: Record<string, string> = {
      authorization: `Bearer ${c.access_token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'user-agent': UA,
    };
    if (protocol) headers['mcp-protocol-version'] = protocol;
    let res: Response;
    try {
      res = await io.fetch(c.mcp_url, { method: 'POST', headers, body: JSON.stringify(msg), redirect: 'error' });
    } catch {
      fail(id, 'нет связи с MCP кабинета');
      return;
    }
    const text = await res.text();
    if (res.status === 401) {
      io.err('mpdash: ключ недействителен или отключён в кабинете – запустите mpdash login.');
      fail(id, 'ключ недействителен или отключён: выполните mpdash login');
      return;
    }
    if (res.status === 202 || res.status === 204 || text.trim() === '') return;
    const type = res.headers.get('content-type') ?? '';
    const bodies: string[] = type.includes('text/event-stream')
      ? text
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
      : [text];
    let sent = false;
    for (const b of bodies) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(b);
      } catch {
        continue;
      }
      if (typeof parsed === 'object' && parsed !== null && 'result' in parsed) {
        const r = parsed.result;
        if (typeof r === 'object' && r !== null && 'protocolVersion' in r && typeof r.protocolVersion === 'string') protocol = r.protocolVersion;
      }
      send(parsed);
      sent = true;
    }
    if (!sent) fail(id, `MCP кабинета ответил HTTP ${res.status}`);
  };
  const pending = new Set<Promise<void>>();
  const rl = createInterface({ input: io.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    const p = handle(line).finally(() => pending.delete(p));
    pending.add(p);
  }
  await Promise.all([...pending]);
  return 0;
}

// ---------- entry ----------

export const HELP = `mpdash ${VERSION} – подключение компьютера или AI-агента к кабинету ${BRAND_NAME}

  mpdash login [--name ИМЯ] [--no-browser]   вход по ссылке и 6-значному коду
  mpdash whoami                              какое устройство подключено и до какого числа
  mpdash logout                              отозвать ключ и удалить его с этого устройства
  mpdash mcp [--json]                        как подключить MCP (Claude Code, Claude Desktop, Cursor)
  mpdash mcp serve                           MCP-сервер для этих клиентов (запускает сам клиент)

Ключ хранится в ~/.config/mpdash/credentials.json (права 0600; на Windows – %APPDATA%\\mpdash) и не печатается.
Документация: docs/api/cli-login.md`;

function flag(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) throw new CliError(`${name}: нужно значение`);
  return v;
}

export async function run(args: string[], io: Io): Promise<number> {
  const [cmd, sub] = args;
  try {
    switch (cmd) {
      case 'login': {
        const url = checkUrl(flag(args, '--url') ?? io.env.MPDASH_URL ?? DEFAULT_URL, 'адрес кабинета');
        const rawName = flag(args, '--name');
        const name = (rawName ?? defaultDeviceName(hostname())).replace(/\s+/g, ' ').trim().slice(0, 100) || 'mpdash CLI';
        const browser = !args.includes('--no-browser') && io.env.MPDASH_NO_BROWSER !== '1';
        return await login(io, { url, name, browser });
      }
      case 'logout':
        return await logout(io);
      case 'whoami':
        return await whoami(io);
      case 'mcp':
        if (sub === 'serve') return await mcpServe(io);
        return await mcpPrint(io, args.includes('--json'));
      case '--version':
      case 'version':
        io.out(VERSION);
        return 0;
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(HELP);
        return 0;
      default:
        io.err(`Неизвестная команда ${JSON.stringify(cmd)}.\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    io.err(`mpdash: ${e instanceof CliError ? e.message : 'неожиданная ошибка'}`);
    return 1;
  }
}

function openInBrowser(url: string): boolean {
  const [cmd, args]: [string, string[]] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function processIo(): Io {
  let script = process.argv[1] ?? '';
  try {
    script = realpathSync(script);
  } catch {
    // keep as given
  }
  return {
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
    env: process.env,
    platform: process.platform,
    home: homedir(),
    fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(30_000) }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    openUrl: openInBrowser,
    interactive: Boolean(process.stdout.isTTY),
    stdin: process.stdin,
    stdoutWrite: (chunk) => {
      process.stdout.write(chunk);
    },
    nodePath: process.execPath,
    scriptPath: script,
  };
}

function isMain(): boolean {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  void run(process.argv.slice(2), processIo()).then((code) => {
    process.exitCode = code;
  });
}
