// e2e of the critical path: login -> summary -> product card, plus
// the OAuth consent for an allowed and a not allowed user, login by Telegram (Mini App initData
// in the launch fragment, the bot's one-time link: once, then refused). Runs the real standalone build
// (.next/standalone, as deployed) against a throwaway Postgres 17 with all migrations and a
// stand-in GoTrue (e2e/../test/fake-gotrue.ts: ES256 JWKS, password grant, consent API).
// Screenshots of login, summary and consent at 390 and 1440 px go to --out.
//
//   node e2e/run.ts [--out dir]       run the checks, exit 1 on a failure
//   node e2e/run.ts --serve [--out d] start everything, log in, and keep serving: prints a URL of
//                                     a local proxy that adds the session cookie (for a browser check)
import { type ChildProcess, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { type Browser, type BrowserContext, chromium, type Page } from '@playwright/test';
import postgres from 'postgres';

import { connect, getSummary, SummaryInput } from '@mpdash/queries';
import { mintLoginToken } from '@mpdash/queries/login-link';

import { setup, teardown } from '../../api/test/global-setup.ts';
import { rub } from '../src/lib/format.ts';
import { demoAuthorization, type FakeUser, startFakeGoTrue } from '../test/fake-gotrue.ts';
import { seedE2e } from './seed.ts';

const webDir = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const serveMode = args.includes('--serve');
const outIdx = args.indexOf('--out');
const outDir = resolve(outIdx >= 0 && args[outIdx + 1] ? (args[outIdx + 1] ?? '') : join(webDir, 'test-results', 'e2e'));
mkdirSync(outDir, { recursive: true });

const OWNER: FakeUser = { id: '00000000-0000-4000-8000-00000000e001', email: 'owner@e2e.invalid', password: 'e2e-owner-pass' };
const STRANGER: FakeUser = { id: '00000000-0000-4000-8000-00000000e003', email: 'stranger@e2e.invalid', password: 'e2e-stranger-pass' };
const COOKIE = 'sb-mpdash-auth-token';
// Login by Telegram: a test bot token (format only) and the Telegram ids of the e2e users.
const BOT_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
const OWNER_TG = 100000001;
const STRANGER_TG = 5550001;

/** initData as Telegram signs it (core.telegram.org/bots/webapps). */
function signedInitData(id: number): string {
  const fields: [string, string][] = [
    ['auth_date', String(Math.floor(Date.now() / 1000))],
    ['query_id', `e2e${randomBytes(6).toString('hex')}`],
    ['user', JSON.stringify({ id, first_name: 'E2E' })],
  ];
  const dcs = fields.map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const q = new URLSearchParams(fields);
  q.append('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
  return q.toString();
}

/**
 * Stand-in for telegram-web-app.js (no network in the test): like the real script it takes
 * initData from the launch fragment and exposes it as Telegram.WebApp.initData.
 */
const TELEGRAM_STUB = `window.Telegram = { WebApp: {
  initData: new URLSearchParams(location.hash.slice(1)).get('tgWebAppData') || '',
  platform: 'ios', isVersionAtLeast: function () { return true; }, ready: function () {}, expand: function () {}
} };`;

async function telegramContext(b: Browser, opts: Parameters<Browser['newContext']>[0]): Promise<BrowserContext> {
  const ctx = await b.newContext(opts);
  await ctx.route('https://telegram.org/**', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: TELEGRAM_STUB }));
  return ctx;
}

/** The fragment Telegram appends to a Mini App URL. */
function launchFragment(id: number): string {
  return `#tgWebAppData=${encodeURIComponent(signedInitData(id))}&tgWebAppVersion=8.0&tgWebAppPlatform=ios`;
}
const CALLBACK = 'http://localhost:53682/callback';

const failures: string[] = [];
function check(ok: boolean, what: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${what}`);
  if (!ok) failures.push(what);
}

async function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => res(p));
    });
  });
}

/** The standalone server needs .next/static and public next to it (as in the Docker image). */
function prepareStandalone(): string {
  const root = join(webDir, '.next', 'standalone');
  const server = join(root, 'apps', 'web', 'server.js');
  if (!existsSync(server)) throw new Error('no standalone build: run `npm run build --workspace @mpdash/web` first');
  cpSync(join(webDir, '.next', 'static'), join(root, 'apps', 'web', '.next', 'static'), { recursive: true });
  cpSync(join(webDir, 'public'), join(root, 'apps', 'web', 'public'), { recursive: true });
  return server;
}

async function waitUp(url: string, ms = 30_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await fetch(url, { redirect: 'manual' });
      if (r.status > 0) return;
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not start: ${url}`);
}

async function login(page: Page, base: string, u: FakeUser, path = '/login'): Promise<void> {
  await page.goto(`${base}${path}`);
  await page.getByLabel('Почта').fill(u.email);
  await page.getByLabel('Пароль').fill(u.password);
  await page.getByRole('button', { name: 'Войти' }).click();
}

function watchCsp(page: Page, sink: string[]): void {
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) sink.push(m.text());
  });
}

async function main(): Promise<void> {
  let pg: { host: string; port: number; appPassword: string; skip: boolean } | null = null;
  const fakeProject = {
    provide: (_k: string, v: { host: string; port: number; appPassword: string; skip: boolean }) => {
      pg = v;
    },
  };
  // The REST tests' global setup: initdb, roles, all migrations, random passwords.
  await setup(fakeProject as unknown as Parameters<typeof setup>[0]);
  const db = pg as { host: string; port: number; appPassword: string; skip: boolean } | null;
  if (!db || db.skip) throw new Error('Postgres 17 binaries not found (PG_BIN)');

  const tmp = mkdtempSync(join(tmpdir(), 'mpdash-e2e-'));
  const pwFile = join(tmp, 'db-mpdash_app.password');
  writeFileSync(pwFile, db.appPassword, { mode: 0o600 });
  const botTokenFile = join(tmp, 'web-telegram-bot.token');
  writeFileSync(botTokenFile, BOT_TOKEN, { mode: 0o600 });
  const serviceKeyFile = join(tmp, 'web-service-role.key');
  const admin = postgres({ host: db.host, port: db.port, database: 'postgres', username: 'supabase_admin', max: 1, onnotice: () => {} });
  await seedE2e(admin, [{ email: OWNER.email, role: 'owner' }]);
  await admin`update app.allowed_user set telegram_id = ${OWNER_TG}, auth_user_id = ${OWNER.id} where email = ${OWNER.email}`;

  const gt = await startFakeGoTrue({ users: [OWNER, STRANGER] });
  writeFileSync(serviceKeyFile, gt.serviceKey, { mode: 0o600 });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = prepareStandalone();
  const child: ChildProcess = spawn(process.execPath, [server], {
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      HOSTNAME: '127.0.0.1',
      PORT: String(port),
      MPDASH_SUPABASE_URL: gt.url,
      MPDASH_SUPABASE_ANON_KEY: gt.anonKey,
      MPDASH_AUTH_ISSUER: gt.issuer,
      MPDASH_WEB_INSECURE_HTTP: '1',
      MPDASH_DB_HOST: db.host,
      MPDASH_DB_PORT: String(db.port),
      MPDASH_DB_PASSWORD_FILE: pwFile,
      MPDASH_TELEGRAM_BOT_TOKEN_FILE: botTokenFile,
      MPDASH_SUPABASE_SERVICE_KEY_FILE: serviceKeyFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog: string[] = [];
  child.stdout?.on('data', (b: Buffer) => serverLog.push(b.toString()));
  child.stderr?.on('data', (b: Buffer) => serverLog.push(b.toString()));

  let browser: Browser | null = null;
  const cleanup = async () => {
    await browser?.close().catch(() => {});
    child.kill('SIGTERM');
    await gt.close().catch(() => {});
    await admin.end().catch(() => {});
    await teardown();
    rmSync(tmp, { recursive: true, force: true });
  };

  try {
    await waitUp(`${base}/login`);
    browser = await chromium.launch();

    if (serveMode) {
      await serve(browser, base);
      return;
    }

    // Header checks on the login page.
    const head = await fetch(`${base}/login`);
    const csp = head.headers.get('content-security-policy') ?? '';
    check(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/.test(csp) && !csp.includes('unsafe-inline') && !csp.includes('unsafe-eval'), 'CSP blocks inline scripts (nonce + strict-dynamic, no unsafe-*)');
    check(csp.includes("frame-ancestors 'none'") && csp.includes("form-action 'self'") && csp.includes("object-src 'none'"), 'CSP: frame-ancestors none, form-action self, object-src none');
    check(head.headers.get('x-powered-by') === null, 'no X-Powered-By');
    const anon = await fetch(`${base}/`, { redirect: 'manual' });
    check(anon.status === 303 && (anon.headers.get('location') ?? '').endsWith('/login'), 'anonymous / redirects to /login');

    const expected = await getSummary(
      connect({ host: db.host, port: db.port, database: 'postgres', user: 'mpdash_app', password: db.appPassword, max: 1 }),
      SummaryInput.parse({}),
      { now: new Date() },
    );

    for (const vp of [
      { name: '390', width: 390, height: 844, mobile: true },
      { name: '1440', width: 1440, height: 900, mobile: false },
    ]) {
      const ctx: BrowserContext = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: vp.mobile ? 2 : 1, locale: 'ru-RU' });
      const cspErrors: string[] = [];
      const page = await ctx.newPage();
      watchCsp(page, cspErrors);

      // 1. Login
      await page.goto(`${base}/login`);
      await page.getByRole('heading', { name: 'Вход' }).waitFor();
      await page.screenshot({ path: join(outDir, `login-${vp.name}.png`), fullPage: true });
      await page.getByLabel('Почта').fill(OWNER.email);
      await page.getByLabel('Пароль').fill('wrong-password');
      await page.getByRole('button', { name: 'Войти' }).click();
      await page.getByText('Неверная почта или пароль.').waitFor();
      check(true, `[${vp.name}] wrong password shows an error`);
      await login(page, base, OWNER);
      await page.waitForURL(`${base}/`);
      const cookies = await ctx.cookies();
      const session = cookies.find((c) => c.name === COOKIE || c.name.startsWith(`${COOKIE}.`));
      check(session !== undefined && session.httpOnly && session.sameSite === 'Lax' && session.path === '/', `[${vp.name}] session cookie HttpOnly, SameSite=Lax, path / (Secure is off only in this http test)`);

      // 2. Summary: the orders tile equals @mpdash/queries getSummary for the same (default) period.
      await page.getByRole('heading', { name: 'Сводка' }).waitFor();
      const tile = page.locator('.tile', { hasText: 'Заказы, ₽' }).first().locator('.tile-value');
      const shown = (await tile.textContent()) ?? '';
      check(shown === rub(expected.data.totals.orders_sum), `[${vp.name}] summary «Заказы, ₽» ${JSON.stringify(shown)} = getSummary ${JSON.stringify(rub(expected.data.totals.orders_sum))}`);
      await page.screenshot({ path: join(outDir, `summary-${vp.name}.png`), fullPage: true });

      // 3. Product card through the products table.
      await page.getByRole('link', { name: 'Товары' }).click();
      await page.getByRole('heading', { name: 'Товары' }).waitFor();
      await page.locator('table tbody tr', { hasText: 'WB · MUG-1' }).locator('a').first().click();
      await page.getByRole('heading', { name: 'Воронка' }).waitFor();
      check(/\/products\/\d+/.test(page.url()), `[${vp.name}] product card opened (${new URL(page.url()).pathname})`);
      check((await page.locator('.review').filter({ hasText: '<script>' }).count()) === 1, `[${vp.name}] review text with <script> is shown as text`);
      if (vp.name === '1440') await page.screenshot({ path: join(outDir, `product-${vp.name}.png`), fullPage: true });
      const missing = await page.goto(`${base}/no-such-page`);
      await page.getByRole('heading', { name: 'Страница не найдена' }).waitFor();
      check(missing?.status() === 404, `[${vp.name}] unknown page is a 404 with its own page (rendered per request, nonce applies)`);

      // 4. Consent, allowed user: approve -> back to the client with a code.
      const allowedId = `e2e-allow-${vp.name}`;
      gt.authorizations.set(allowedId, demoAuthorization(allowedId, { redirect_uri: CALLBACK }));
      await ctx.route(`${CALLBACK}**`, (r) => r.fulfill({ status: 200, contentType: 'text/plain', body: 'client callback' }));
      await page.goto(`${base}/oauth/consent?authorization_id=${allowedId}`);
      await page.getByRole('heading', { name: 'Разрешить доступ приложению?' }).waitFor();
      await page.screenshot({ path: join(outDir, `consent-${vp.name}.png`), fullPage: true });
      await page.getByRole('button', { name: 'Разрешить' }).click();
      await page.waitForURL(`${CALLBACK}**`);
      const back = new URL(page.url());
      check(back.searchParams.get('code') !== null && back.searchParams.get('state') === 'st-1', `[${vp.name}] approve returns to the client with code and state`);

      // 5. Consent, user outside app.allowed_user: logs in on the consent page, only «Отказать».
      const ctx2 = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: vp.mobile ? 2 : 1, locale: 'ru-RU' });
      await ctx2.route(`${CALLBACK}**`, (r) => r.fulfill({ status: 200, contentType: 'text/plain', body: 'client callback' }));
      const page2 = await ctx2.newPage();
      watchCsp(page2, cspErrors);
      const deniedId = `e2e-deny-${vp.name}`;
      gt.authorizations.set(deniedId, demoAuthorization(deniedId, { redirect_uri: CALLBACK }));
      await login(page2, base, STRANGER, `/oauth/consent?authorization_id=${deniedId}`);
      await page2.getByRole('heading', { name: 'Разрешить доступ приложению?' }).waitFor();
      check((await page2.getByRole('button', { name: 'Разрешить' }).count()) === 0, `[${vp.name}] not allowed user has no «Разрешить»`);
      check((await page2.getByText('Разрешить доступ нельзя').count()) === 1, `[${vp.name}] not allowed user sees the refusal`);
      await page2.screenshot({ path: join(outDir, `consent-denied-${vp.name}.png`), fullPage: true });
      await page2.getByRole('button', { name: 'Отказать' }).click();
      await page2.waitForURL(`${CALLBACK}**`);
      check(new URL(page2.url()).searchParams.get('error') === 'access_denied', `[${vp.name}] deny returns access_denied to the client`);
      await page2.goto(`${base}/`);
      await page2.getByRole('heading', { name: 'Нет доступа' }).waitFor();
      check(true, `[${vp.name}] not allowed user gets «Нет доступа» in the cabinet`);

      check(cspErrors.length === 0, `[${vp.name}] no CSP violations in the console${cspErrors.length ? `: ${cspErrors[0]}` : ''}`);
      await ctx.close();
      await ctx2.close();
    }
    const approvals = gt.decisions.filter((x) => x.action === 'approve').map((x) => x.userEmail);
    // Login by Telegram (docs/web/README.md, «Вход через Telegram»), phone size.
    {
      const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: 'ru-RU' };
      const ctx = await telegramContext(browser, phone);
      const page = await ctx.newPage();
      // As Telegram opens the Mini App: the cabinet URL with the launch fragment (kept over the 303 to /login).
      await page.goto(`${base}/${launchFragment(OWNER_TG)}`);
      await page.waitForURL((u) => u.pathname === '/', { timeout: 20_000 });
      await page.locator('h1').first().waitFor();
      const tgSession = (await ctx.cookies()).find((c) => c.name.startsWith(COOKIE));
      check(tgSession !== undefined && tgSession.httpOnly && (await page.locator('input[type=password]').count()) === 0, 'Mini App: linked Telegram id is logged in without e-mail and password (HttpOnly session cookie)');
      await page.screenshot({ path: join(outDir, 'telegram-login-390.png'), fullPage: true });
      await ctx.close();

      const ctxS = await telegramContext(browser, phone);
      const pageS = await ctxS.newPage();
      await pageS.goto(`${base}/login${launchFragment(STRANGER_TG)}`);
      await pageS.getByText('Доступа нет').waitFor({ timeout: 20_000 });
      check((await pageS.getByText('Запросить доступ', { exact: false }).count()) >= 1 && (await pageS.locator('input[type=password]').count()) === 1, 'Mini App: unlinked Telegram id sees «Доступа нет», the «Запросить доступ» hint and the e-mail form');
      check(!(await ctxS.cookies()).some((c) => c.name.startsWith(COOKIE)), 'Mini App: unlinked Telegram id gets no session cookie');
      await pageS.screenshot({ path: join(outDir, 'telegram-denied-390.png'), fullPage: true });
      await ctxS.close();

      // Login CSRF: another site sends the browser to /login with the attacker's
      // own valid initData in the fragment. The navigation is cross-site, so the page gets no
      // nonce cookie and the server refuses the login.
      const ctxX = await telegramContext(browser, phone);
      const pageX = await ctxX.newPage();
      await pageX.goto('about:blank');
      await pageX.setContent(`<a id="go" href="${base}/login${launchFragment(OWNER_TG)}">go</a>`);
      await pageX.click('#go');
      await pageX.waitForURL((u) => u.pathname === '/login', { timeout: 20_000 });
      await pageX.getByRole('alert').first().waitFor({ timeout: 20_000 });
      check(!(await ctxX.cookies()).some((c) => c.name.startsWith(COOKIE)), 'login CSRF: a cross-site link to /login with valid initData gives no session');
      await ctxX.close();

      const link = `${base}/login/link?t=${mintLoginToken(BOT_TOKEN, OWNER_TG, Math.floor(Date.now() / 1000))}`;
      const ctxL = await browser.newContext(phone);
      const pageL = await ctxL.newPage();
      await pageL.goto(link);
      await pageL.screenshot({ path: join(outDir, 'link-390.png'), fullPage: true });
      check((await pageL.locator('meta[name="referrer"]').getAttribute('content')) === 'strict-origin', 'link page: Referrer-Policy strict-origin (token not in Referer)');
      const confirm = pageL.waitForRequest((r) => r.url().endsWith('/login/link/confirm'));
      await pageL.getByRole('button', { name: 'Войти в кабинет' }).click();
      const origin = (await confirm).headers().origin;
      check(origin === base, `link: the form POST carries Origin ${origin} (not null)`);
      await pageL.waitForURL((u) => u.pathname === '/', { timeout: 20_000 });
      check((await ctxL.cookies()).some((c) => c.name.startsWith(COOKIE)), 'link: the bot link logs in in a normal browser');
      await ctxL.close();

      const ctxU = await browser.newContext(phone);
      const pageU = await ctxU.newPage();
      await pageU.goto(link);
      await pageU.getByRole('button', { name: 'Войти в кабинет' }).click();
      await pageU.getByText('Ссылка уже использована').waitFor({ timeout: 20_000 });
      check(!(await ctxU.cookies()).some((c) => c.name.startsWith(COOKIE)), 'link: second use is refused with «Ссылка уже использована», no session');
      await pageU.screenshot({ path: join(outDir, 'link-used-390.png'), fullPage: true });
      await ctxU.close();
    }

    check(approvals.length === 2 && approvals.every((e) => e === OWNER.email), 'GoTrue saw approvals only from the allowed user');
  } catch (e) {
    failures.push(e instanceof Error ? e.message : String(e));
    console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    console.log(serverLog.join('').slice(-3000));
  } finally {
    if (!serveMode) await cleanup();
  }
  console.log(`screenshots: ${outDir}`);
  if (failures.length > 0) {
    console.log(`e2e: FAIL (${failures.length})`);
    process.exit(1);
  }
  console.log('e2e: PASS');

  async function serve(b: Browser, target: string): Promise<void> {
    const ctx = await b.newContext();
    const page = await ctx.newPage();
    await login(page, target, OWNER);
    await page.waitForURL(`${target}/`);
    const cookieHeader = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    await ctx.close();
    // A pending authorization for /oauth/consent?authorization_id=demo (never decided here).
    gt.authorizations.set('demo', demoAuthorization('demo', { redirect_uri: 'https://claude.ai/api/mcp/auth_callback' }));
    const t = new URL(target);
    const alias = (url: string): string => {
      if (url === '/ui-consent') return '/oauth/consent?authorization_id=demo';
      if (url === '/ui-anon/login') return '/login';
      if (url === '/ui-anon/link') return `/login/link?t=${mintLoginToken(BOT_TOKEN, OWNER_TG, Math.floor(Date.now() / 1000))}`;
      if (url === '/ui-anon/link-used') return '/login/link?e=used';
      return url;
    };
    const proxy = createServer((req, res) => {
      const up = request(
        // /ui-consent: the consent page without a query string (some tools reject "?" in paths).
        {
          host: t.hostname,
          port: t.port,
          path: alias(req.url ?? '/'),
          method: req.method,
          // /ui-anon/*: pages of a visitor without a session (login, the bot's link).
          headers: { ...req.headers, host: t.host, ...((req.url ?? '').startsWith('/ui-anon/') ? {} : { cookie: cookieHeader }) },
        },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        },
      );
      up.on('error', () => res.writeHead(502).end());
      req.pipe(up);
    });
    const pport = await freePort();
    proxy.listen(pport, '127.0.0.1');
    console.log(`SERVE ${target} (anonymous) and http://127.0.0.1:${pport} (signed in as the owner); Ctrl-C to stop`);
    const stop = () => {
      proxy.close();
      void cleanup().then(() => process.exit(0));
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    await new Promise(() => {});
  }
}

void main();
