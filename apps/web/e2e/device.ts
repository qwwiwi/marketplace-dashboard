// e2e of the device login (RFC 8628, docs/api/cli-login.md) on the real standalone build: the CLI's
// HTTP calls (/oauth/device/code, /oauth/token) by fetch, the approve screen /device in the browser
// (code pre-filled from the link, «Продолжить», «Разрешить» / «Отклонить», a wrong code), then
// «Подключения и API»: the device, the journal, the agent prompt, «Отключить», an approved login
// not collected yet with «Отменить», then the code typed on «Подключения и API»
// itself (the mini-app, no browser): wrong and expired code, confirm,
// «Разрешить» / «Отклонить», the device list updated in place. Layout checked on the device matrix,
// light and dark, at the 390 run. Screenshots to outDir.
import { join } from 'node:path';

import type { BrowserContext, Page } from '@playwright/test';

const GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

interface Started {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  interval: number;
}

async function form(url: string, params: Record<string, string>, ip?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  // Another client address: the per-address start limits of the other steps do not apply.
  if (ip) headers['x-forwarded-for'] = ip;
  const r = await fetch(url, { method: 'POST', headers, body: new URLSearchParams(params).toString() });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

async function start(base: string, name: string, ip?: string): Promise<Started> {
  const r = await form(`${base}/oauth/device/code`, { client_id: 'mpdash-cli', scope: 'read', client_name: name }, ip);
  if (r.status !== 200) throw new Error(`device/code: HTTP ${r.status}`);
  return r.body as unknown as Started;
}

/** Polls like the CLI until something other than pending / slow_down, at most 40 s. */
async function pollUntilDone(base: string, deviceCode: string, first: number): Promise<{ status: number; body: Record<string, unknown> }> {
  let interval = first;
  const until = Date.now() + 40_000;
  for (;;) {
    await new Promise((r) => setTimeout(r, interval * 1000));
    const r = await form(`${base}/oauth/token`, { grant_type: GRANT, client_id: 'mpdash-cli', device_code: deviceCode });
    const e = r.body.error;
    if (e === 'slow_down') interval += 5;
    else if (e !== 'authorization_pending' || Date.now() > until) return r;
  }
}

/** What the checks change in the test database directly (the admin connection of run.ts). */
export interface DeviceFixtures {
  /** Moves a pending login into the past: its code is expired. */
  expireCode: (userCode: string) => Promise<void>;
  /** Wrong codes of the earlier steps must not lock the next ones (5 in 10 minutes). */
  forgetWrongCodes: () => Promise<void>;
}

export async function checkDeviceLogin(
  ctx: BrowserContext,
  base: string,
  vp: string,
  check: (ok: boolean, what: string) => void,
  outDir: string,
  fixtures: DeviceFixtures,
): Promise<void> {
  const page = await ctx.newPage();
  const cli = await fetch(`${base}/cli/mpdash.mjs`, { redirect: 'manual' });
  const cliText = await cli.text();
  check(cli.status === 200 && cliText.startsWith('#!/usr/bin/env node') && !cliText.includes('mpd_0'), `[${vp}] /cli/mpdash.mjs is served without a session`);

  // 1. Approve: the link of the CLI pre-fills the code.
  const s = await start(base, `E2E агент ${vp}`);
  check(/^[0-9]{6}$/.test(s.user_code) && s.verification_uri === `${base}/device` && s.verification_uri_complete === `${base}/device?code=${s.user_code}`, `[${vp}] device/code: 6-digit code and links to ${base}/device`);
  const pending = await form(`${base}/oauth/token`, { grant_type: GRANT, client_id: 'mpdash-cli', device_code: s.device_code });
  check(pending.status === 400 && pending.body.error === 'authorization_pending', `[${vp}] token before approval: authorization_pending`);
  await page.goto(s.verification_uri_complete);
  await page.getByRole('heading', { name: 'Подключить устройство' }).waitFor();
  check((await page.getByLabel('Код').inputValue()) === s.user_code, `[${vp}] /device?code= pre-fills the code (nothing checked on GET)`);
  await page.screenshot({ path: join(outDir, `device-enter-${vp}.png`), fullPage: true });
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.getByRole('heading', { name: 'Разрешить доступ устройству?' }).waitFor();
  check((await page.getByText(`назвалось: «E2E агент ${vp}»`).count()) === 1 && (await page.getByText('только чтение аналитики').count()) === 1, `[${vp}] the confirm step names the device as untrusted («назвалось») and the read-only access`);
  const shown = `${s.user_code.slice(0, 3)} ${s.user_code.slice(3)}`;
  check((await page.locator('.code-big').textContent()) === shown, `[${vp}] the confirm step shows the code to compare`);
  const ack = page.getByLabel('Я запустил этот вход сам', { exact: false });
  check((await ack.count()) === 1 && !(await ack.isChecked()), `[${vp}] the «я запустил этот вход сам» box is shown on the same address too, unchecked`);
  await page.screenshot({ path: join(outDir, `device-confirm-${vp}.png`), fullPage: true });
  // Without the box the browser refuses «Разрешить» (required); nothing is decided.
  await page.getByRole('button', { name: 'Разрешить' }).click();
  check((await page.getByRole('heading', { name: 'Разрешить доступ устройству?' }).count()) === 1, `[${vp}] «Разрешить» without the box stays on the confirm step`);
  await ack.check();
  await page.getByRole('button', { name: 'Разрешить' }).click();
  await page.getByRole('heading', { name: 'Доступ разрешён' }).waitFor();
  await page.screenshot({ path: join(outDir, `device-done-${vp}.png`), fullPage: true });
  const issued = await pollUntilDone(base, s.device_code, s.interval);
  const token = typeof issued.body.access_token === 'string' ? issued.body.access_token : '';
  check(issued.status === 200 && /^mpd_[0-9A-Za-z]{43}$/.test(token) && issued.body.scope === 'read', `[${vp}] after «Разрешить» the CLI gets a read-only key`);

  // 2. Wrong code, then deny a second request typed by hand.
  const d = await start(base, `E2E отказ ${vp}`);
  await page.goto(`${base}/device`);
  const wrong = d.user_code === '000000' ? '000001' : '000000';
  await page.getByLabel('Код').fill(wrong);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.getByText('Код не найден или устарел').waitFor();
  check(true, `[${vp}] a wrong code is refused with «Код не найден или устарел»`);
  await page.screenshot({ path: join(outDir, `device-wrong-${vp}.png`), fullPage: true });
  await page.getByLabel('Код').fill(`${d.user_code.slice(0, 3)} ${d.user_code.slice(3)}`);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.getByRole('button', { name: 'Отклонить' }).click();
  await page.getByRole('heading', { name: 'Запрос отклонён' }).waitFor();
  const denied = await pollUntilDone(base, d.device_code, d.interval);
  check(denied.status === 400 && denied.body.error === 'access_denied', `[${vp}] «Отклонить» -> access_denied for the CLI`);

  // 3. «Подключения и API»: the device, the journal, the prompt, «Отключить».
  await page.goto(`${base}/connections`);
  await page.getByRole('heading', { name: 'Подключения и API' }).waitFor();
  const card = page.locator('.conn', { hasText: `E2E агент ${vp}` });
  check((await card.count()) === 1 && (await card.locator('.badge').textContent()) === 'подключено', `[${vp}] the approved device is listed as connected`);
  check((await page.locator('.event', { hasText: 'Подключение разрешено' }).count()) >= 1 && (await page.locator('.event', { hasText: 'Подключение отклонено' }).count()) >= 1, `[${vp}] the journal shows the approval and the denial`);
  const prompt = (await page.locator('#agent-prompt').textContent()) ?? '';
  check(prompt.includes(`${base}/cli/mpdash.mjs`) && prompt.includes('mpdash login') && !prompt.includes('mpd_'), `[${vp}] the agent prompt installs the CLI from this cabinet and has no key`);
  check((await page.getByRole('button', { name: 'Скопировать' }).count()) === 1, `[${vp}] «Скопировать» next to the prompt`);
  await page.screenshot({ path: join(outDir, `connections-${vp}.png`), fullPage: true });
  await card.getByRole('button', { name: 'Отключить' }).click();
  await page.locator('.conn', { hasText: `E2E агент ${vp}` }).locator('.badge', { hasText: 'отключено' }).waitFor();
  check((await page.locator('.event', { hasText: 'Устройство отключено' }).count()) >= 1, `[${vp}] «Отключить» revokes the key and is journaled`);
  const after = await form(`${base}/oauth/revoke`, { token });
  check(after.status === 200, `[${vp}] /oauth/revoke answers 200 for an already revoked key (RFC 7009)`);

  // 4. Approved, the key not collected yet – listed with «Отменить»; cancelled, the
  // CLI gets access_denied.
  const ip = vp === '390' ? '198.51.100.201' : '198.51.100.202';
  const c = await start(base, `E2E отмена ${vp}`, ip);
  await page.goto(c.verification_uri_complete);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.getByLabel('Я запустил этот вход сам', { exact: false }).check();
  await page.getByRole('button', { name: 'Разрешить' }).click();
  await page.getByRole('heading', { name: 'Доступ разрешён' }).waitFor();
  await page.goto(`${base}/connections`);
  const waiting = page.locator('[data-approved-id]', { hasText: `E2E отмена ${vp}` });
  check((await waiting.count()) === 1 && (await waiting.locator('.badge').textContent()) === 'разрешено, ключ ещё не выдан', `[${vp}] an approved login without a key is listed as «разрешено, ключ ещё не выдан»`);
  if (vp === '390') {
    await layoutMatrix(page, `${base}/connections`, check, outDir, { what: '/connections with «Отменить»', shot: 'connections-approved', focus: '[data-approved-id]' });
  }
  await page.screenshot({ path: join(outDir, `connections-approved-${vp}.png`), fullPage: true });
  await waiting.getByRole('button', { name: 'Отменить' }).click();
  await page.locator('[data-approved-id]', { hasText: `E2E отмена ${vp}` }).waitFor({ state: 'detached' });
  check((await page.getByText('Вход отменён: устройство получит отказ').count()) === 1, `[${vp}] «Отменить» says the login is cancelled`);
  check((await page.locator('.event', { hasText: 'Разрешение отменено до выдачи ключа' }).count()) >= 1, `[${vp}] «Отменить» is journaled`);
  const cancelled = await form(`${base}/oauth/token`, { grant_type: GRANT, client_id: 'mpdash-cli', device_code: c.device_code }, ip);
  check(cancelled.status === 400 && cancelled.body.error === 'access_denied', `[${vp}] after «Отменить» the CLI gets access_denied, no key`);

  // 5. The code typed on «Подключения и API».
  await checkCodeOnConnections(page, base, vp, check, outDir, fixtures);
  await page.close();
}

async function checkCodeOnConnections(
  page: Page,
  base: string,
  vp: string,
  check: (ok: boolean, what: string) => void,
  outDir: string,
  fixtures: DeviceFixtures,
): Promise<void> {
  await fixtures.forgetWrongCodes();
  const ip = vp === '390' ? '203.0.113.31' : '203.0.113.32';
  const name = `E2E в кабинете ${vp}`;
  const a = await start(base, name, ip);
  const old = await start(base, `E2E истёк ${vp}`, ip);
  const url = `${base}/connections`;
  const spaced = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`;
  const card = page.locator('.connect-code');
  const field = page.getByLabel('Код подключения');
  const next = card.getByRole('button', { name: 'Продолжить' });
  const confirmHeading = card.getByRole('heading', { name: 'Разрешить доступ устройству?' });
  const toConfirm = async (code: string): Promise<void> => {
    await field.fill(spaced(code));
    await next.click();
    await confirmHeading.waitFor();
  };
  // A full page load would drop this mark: what follows it must happen on the same page.
  const mark = (): Promise<void> => page.evaluate(() => void ((window as Window & { __same?: boolean }).__same = true));
  const samePage = async (): Promise<boolean> =>
    page.url() === url && (await page.evaluate(() => (window as Window & { __same?: boolean }).__same === true));

  // The heading is on the screen and not under the header or the bottom menu (after the scroll of
  // the form settles).
  const onScreen = async (title: string): Promise<boolean> => {
    await page.waitForTimeout(300);
    return card.getByRole('heading', { name: title }).evaluate((el) => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
    });
  };

  // A link to the journal keeps its place: the code field does not pull the page back up.
  await page.goto(`${url}#journal`);
  await page.waitForTimeout(500);
  const away = await field.boundingBox();
  check(away !== null && away.y + away.height <= 0, `[${vp}] /connections#journal opens at the journal, not at the code field`);

  await page.goto(url);
  await field.waitFor({ timeout: 5_000 });
  const box = await field.boundingBox();
  const height = page.viewportSize()?.height ?? 0;
  check(box !== null && box.y + box.height <= height, `[${vp}] /connections: the field «Код подключения» is on the first screen`);

  await mark();
  let wrong = '000000';
  while (wrong === a.user_code || wrong === old.user_code) wrong = String(Number(wrong) + 1).padStart(6, '0');
  await field.fill(wrong);
  await next.click();
  await card.getByText('Код не найден или устарел').waitFor();
  check(await samePage(), `[${vp}] /connections: a wrong code is refused with «Код не найден или устарел», on the same page`);
  await fixtures.expireCode(old.user_code);
  await page.goto(url);
  await field.fill(old.user_code);
  await next.click();
  await card.getByText('Код не найден или устарел').waitFor();
  check((await confirmHeading.count()) === 0, `[${vp}] /connections: an expired code is refused with «Код не найден или устарел»`);

  if (vp === '390') {
    await layoutMatrix(page, url, check, outDir, { what: '/connections, the code field', shot: 'connections-code', focus: '.connect-code' });
    await layoutMatrix(page, url, check, outDir, {
      what: '/connections, the confirm step',
      shot: 'connections-code-confirm',
      focus: '.connect-code',
      prepare: () => toConfirm(a.user_code),
      also: '.connect-code .actions',
    });
  }

  await page.goto(url);
  await mark();
  await toConfirm(a.user_code);
  check(
    (await card.getByText(`назвалось: «${name}»`).count()) === 1 && (await card.getByText('только чтение аналитики').count()) === 1 &&
      (await card.locator('.code-big').textContent()) === spaced(a.user_code),
    `[${vp}] /connections: the confirm step shows the code, «назвалось» and the read-only access`,
  );
  const ack = card.getByLabel('Я запустил этот вход сам', { exact: false });
  await card.getByRole('button', { name: 'Разрешить' }).click();
  check((await confirmHeading.count()) === 1 && !(await ack.isChecked()), `[${vp}] /connections: «Разрешить» without the box decides nothing`);
  await ack.check();
  await card.getByRole('button', { name: 'Разрешить' }).click();
  await card.getByRole('heading', { name: 'Доступ разрешён' }).waitFor();
  // The device list of the same page is rendered again: the login is there before the CLI polls.
  await page.locator('[data-approved-id]', { hasText: name }).waitFor({ timeout: 10_000 });
  check(
    (await samePage()) && (await card.getByRole('heading', { name: 'Доступ разрешён' }).count()) === 1,
    `[${vp}] /connections: «Разрешить» – the result in place, the device list updated without leaving the page`,
  );
  check(await onScreen('Доступ разрешён'), `[${vp}] /connections: the result of «Разрешить» is on the screen`);
  await page.screenshot({ path: join(outDir, `connections-code-done-${vp}.png`) });
  const issued = await pollUntilDone(base, a.device_code, a.interval);
  const token = typeof issued.body.access_token === 'string' ? issued.body.access_token : '';
  check(issued.status === 200 && /^mpd_[0-9A-Za-z]{43}$/.test(token) && issued.body.scope === 'read', `[${vp}] /connections: after «Разрешить» the CLI poll gets a read-only key`);

  // The next agent: the field again, then «Отклонить».
  const no = await start(base, `E2E нет ${vp}`, ip);
  await card.getByRole('button', { name: 'Ввести другой код' }).click();
  check((await field.inputValue()) === '', `[${vp}] /connections: «Ввести другой код» gives an empty field`);
  await toConfirm(no.user_code);
  await card.getByRole('button', { name: 'Отклонить' }).click();
  await card.getByRole('heading', { name: 'Запрос отклонён' }).waitFor();
  check(await onScreen('Запрос отклонён'), `[${vp}] /connections: the result of «Отклонить» is on the screen`);
  const denied = await pollUntilDone(base, no.device_code, no.interval);
  check((await samePage()) && denied.status === 400 && denied.body.error === 'access_denied', `[${vp}] /connections: «Отклонить» -> access_denied for the CLI, on the same page`);
  await fixtures.forgetWrongCodes();
}

const MATRIX = [
  { w: 360, h: 740 },
  { w: 390, h: 844 },
  { w: 768, h: 1024 },
  { w: 1366, h: 768 },
  { w: 1920, h: 1080 },
] as const;

interface MatrixRun {
  /** Named in the check lines. */
  what: string;
  /** Screenshot name: `<shot>-<size>-<scheme>.png`. */
  shot: string;
  /** The element in view on the screenshot. */
  focus: string;
  /** Brings the loaded page to the state under test. */
  prepare?: () => Promise<void>;
  /** One more screenshot with this element in view (`<shot>-more-<size>-<scheme>.png`). */
  also?: string;
}

/**
 * The page on the device matrix in light and dark: the whole length scrolled, no horizontal page
 * scroll, no visible element past the viewport outside a scroll container, no broken image, no
 * 4xx/5xx, CLS < 0.1, no word split inside a word in the cards. Screenshot per run.
 */
async function layoutMatrix(page: Page, url: string, check: (ok: boolean, what: string) => void, outDir: string, run: MatrixRun): Promise<void> {
  const viewport = page.viewportSize();
  const savedTheme = await page.evaluate(() => localStorage.getItem('mpdash-theme'));
  for (const scheme of ['light', 'dark'] as const) {
    for (const m of MATRIX) {
      const tag = `${m.w}x${m.h}-${scheme}`;
      const bad: string[] = [];
      const onResponse = (r: import('@playwright/test').Response): void => {
        if (r.status() >= 400) bad.push(`${r.status()} ${new URL(r.url()).pathname}`);
      };
      page.on('response', onResponse);
      await page.setViewportSize({ width: m.w, height: m.h });
      await page.emulateMedia({ colorScheme: scheme });
      // The theme is the stored choice of the cabinet (lib/theme.ts, «mpdash-theme»), else the system one.
      await page.evaluate((t) => localStorage.setItem('mpdash-theme', t), scheme);
      await page.goto(url);
      check((await page.evaluate(() => document.documentElement.classList.contains('dark'))) === (scheme === 'dark'), `[matrix ${tag}] the ${scheme} theme is on`);
      await run.prepare?.();
      await page.evaluate(async () => {
        const w = window as Window & { __cls?: number };
        w.__cls = 0;
        new PerformanceObserver((list) => {
          for (const e of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) w.__cls = (w.__cls ?? 0) + e.value;
        }).observe({ type: 'layout-shift', buffered: true });
        // The page scrolls in .shell-main on a phone, in the window on a wide screen: both, to the end.
        const main = document.querySelector('.shell-main');
        const height = Math.max(document.documentElement.scrollHeight, main?.scrollHeight ?? 0);
        for (let y = 0; y < height; y += Math.max(200, window.innerHeight / 2)) {
          window.scrollTo(0, y);
          main?.scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 30));
        }
        window.scrollTo(0, height);
        main?.scrollTo(0, height);
        await new Promise((r) => setTimeout(r, 300));
      });
      const r = await page.evaluate(() => {
        const de = document.documentElement;
        const main = document.querySelector('.shell-main');
        // A scroll container of its own (a table, a code block); .shell-main is the page itself.
        const inScroller = (el: Element): boolean => {
          for (let p = el.parentElement; p && p !== main; p = p.parentElement) {
            const o = getComputedStyle(p).overflowX;
            if (o === 'auto' || o === 'scroll' || o === 'hidden') return true;
          }
          return false;
        };
        const out: string[] = [];
        for (const el of document.querySelectorAll('body *')) {
          const b = el.getBoundingClientRect();
          if (b.width === 0 || b.height === 0 || getComputedStyle(el).visibility === 'hidden') continue;
          if ((b.right > de.clientWidth + 1 || b.left < -1) && !inScroller(el)) out.push(`${el.tagName.toLowerCase()}.${el.className}`);
        }
        const broken = [...document.images].filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src);
        // A word split inside a word: an element of the cards narrower than its longest word.
        const split: string[] = [];
        for (const el of document.querySelectorAll('.conn *, .connect-code *')) {
          if (el.children.length > 0 || !el.textContent) continue;
          const words = el.textContent.split(/\s+/).filter(Boolean);
          const longest = words.reduce((a, w) => (w.length > a.length ? w : a), '');
          if (!longest) continue;
          const probe = document.createElement('span');
          probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap';
          probe.textContent = longest;
          el.appendChild(probe);
          const need = probe.getBoundingClientRect().width;
          probe.remove();
          if (need > el.getBoundingClientRect().width + 1) split.push(longest);
        }
        const pageScroll = de.scrollWidth <= de.clientWidth && (!main || main.scrollWidth <= main.clientWidth + 1);
        return { scroll: pageScroll, out, broken, split, cls: (window as Window & { __cls?: number }).__cls ?? 0 };
      });
      page.off('response', onResponse);
      // The card under test in view (the page scrolls inside .shell-main on a phone: fullPage shows one screen).
      await page.locator(run.focus).first().evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await page.screenshot({ path: join(outDir, `${run.shot}-${tag}.png`), fullPage: true });
      if (run.also) {
        await page.locator(run.also).first().evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await page.screenshot({ path: join(outDir, `${run.shot}-more-${tag}.png`), fullPage: true });
      }
      const ok = r.scroll && r.out.length === 0 && r.broken.length === 0 && r.split.length === 0 && r.cls < 0.1 && bad.length === 0;
      check(ok, `[matrix ${tag}] ${run.what}: no horizontal scroll, nothing past the viewport, no broken image, no 4xx/5xx, CLS ${r.cls.toFixed(3)} < 0.1, no split word${ok ? '' : ` – ${JSON.stringify({ ...r, bad })}`}`);
    }
  }
  await page.emulateMedia({ colorScheme: null });
  await page.evaluate((t) => (t === null ? localStorage.removeItem('mpdash-theme') : localStorage.setItem('mpdash-theme', t)), savedTheme);
  if (viewport) await page.setViewportSize(viewport);
}
