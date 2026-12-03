// e2e of an installation with one marketplace (MPDASH_MARKETPLACES=ozon) on the data of both: what
// static rendering does not reach – the scripts of the page (the setting comes to them through
// <html data-marketplaces>), open «?», the day details of the charts, the menu of layouts, the sheet
// of filters, the card of a device login – names no Wildberries, and the layouts have no holes.
// Part of e2e/run.ts; the other texts are in test/marketplaces-output.test.ts.
import { join } from 'node:path';

import type { Browser, Page } from '@playwright/test';

type Check = (ok: boolean, what: string) => void;

const WB = /wildberries|\bwb\b|вайлдберриз|(?<!\p{L})(вб|спп)(?!\p{L})/iu;
const SCREENS = ['/', '/?period=week&marketplace=wb', '/products', '/products?marketplace=wb', '/products/3', '/ads', '/ads?marketplace=wb', '/ads/ozon/c2', '/stocks', '/stocks?marketplace=wb', '/settings', '/status', '/keys', '/connections'];
/** Opened by a stranger to this cabinet: a card and a campaign of the other marketplace. */
const MISSING = ['/products/1', '/ads/wb/c1'];

/** What a person sees, hears or follows on the page now. */
function readPage(): string[] {
  const out = document.body.innerText.split('\n');
  for (const el of document.querySelectorAll('[title],[aria-label],[alt],[placeholder],a[href],option')) {
    for (const a of ['title', 'aria-label', 'alt', 'placeholder', 'href']) out.push(el.getAttribute(a) ?? '');
    if (el instanceof HTMLOptionElement) out.push(el.text);
  }
  out.push(document.title);
  return out.filter((l) => l.trim() !== '');
}

/** Right edges of the cards of a grid row by row: a hole is a row that ends before the grid does. */
function holes(selector: string): string[] {
  const grid = document.querySelector(selector);
  if (!grid) return [`no ${selector}`];
  const right = grid.getBoundingClientRect().right;
  const rows = new Map<number, number>();
  for (const c of grid.children) {
    const b = c.getBoundingClientRect();
    const top = Math.round(b.top);
    rows.set(top, Math.max(rows.get(top) ?? 0, b.right));
  }
  return [...rows].filter(([, r]) => right - r > 2).map(([top, r]) => `${selector}: the row at ${top} ends at ${Math.round(r)} of ${Math.round(right)}`);
}

export async function checkOneMarketplace(browser: Browser, base: string, signIn: (page: Page) => Promise<void>, check: Check, outDir: string): Promise<void> {
  // One pending device login for both sizes: an address may have only a few.
  const started = await fetch(`${base}/oauth/device/code`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'client_id=mpdash-cli&client_name=e2e' });
  if (started.status !== 200) throw new Error(`device/code: HTTP ${started.status}`);
  const code = ((await started.json()) as { user_code: string }).user_code;
  for (const vp of [
    { name: '390', width: 390, height: 844, mobile: true },
    { name: '1440', width: 1440, height: 900, mobile: false },
  ]) {
    const tag = `[ozon ${vp.name}]`;
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, isMobile: vp.mobile, hasTouch: vp.mobile, locale: 'ru-RU' });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('404')) errors.push(m.text());
    });
    const found: string[] = [];
    const read = async (where: string): Promise<void> => {
      for (const l of await page.evaluate(readPage)) if (WB.test(l)) found.push(`${where}: ${l}`);
    };

    await page.goto(`${base}/login`);
    await read('/login');
    await signIn(page);
    for (const path of SCREENS) {
      const r = await page.goto(`${base}${path}`);
      await page.locator('h1').first().waitFor();
      if (r?.status() !== 200 || (await page.getByText('Неверные параметры').count()) > 0) found.push(`${path}: ${r?.status()}`);
      await read(path);
      // Every «?»: its text is in the page only while it is open.
      const hints = page.locator('main .hint');
      for (let i = 0; i < (await hints.count()); i++) {
        await hints.nth(i).evaluate((el: HTMLElement) => el.click());
        await read(`${path} «?» ${i}`);
        await page.keyboard.press('Escape');
      }
      const plots = page.locator('[data-plot], [data-ad-plot]');
      for (let i = 0; i < (await plots.count()); i++) {
        const plot = plots.nth(i);
        await plot.locator('canvas').first().waitFor({ timeout: 15_000 });
        await plot.evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await page.waitForTimeout(80);
        await plot.click({ position: { x: 190, y: 80 } });
        await plot.locator('.chart-tip').waitFor({ timeout: 5_000 });
        await read(`${path} day of plot ${i}`);
      }
    }
    check(found.length === 0, `${tag} ${SCREENS.length} screens, their «?» and day details name no Wildberries${found.length ? `: ${found.slice(0, 5).join(' | ')}` : ''}`);

    found.length = 0;
    for (const path of MISSING) {
      await page.goto(`${base}${path}`);
      await page.getByRole('heading', { name: 'Страница не найдена' }).waitFor();
      await read(path);
    }
    check(found.length === 0, `${tag} a card and a campaign of the other marketplace are «Страница не найдена»`);

    // The summary: no switch, no comparison, no shares; every layout fills its rows.
    await page.goto(`${base}/`);
    await page.locator('[data-plot="0"] canvas').first().waitFor({ timeout: 15_000 });
    const bad: string[] = [];
    if ((await page.getByRole('group', { name: 'Маркетплейс' }).count()) > 0) bad.push('marketplace switch');
    const icon = page.getByRole('button', { name: 'Раскладка', exact: true });
    await icon.click();
    const names = await page.getByRole('menuitemradio').allTextContents();
    if (names.join() !== 'Плитки,Сетка') bad.push(`layouts ${names.join()}`);
    for (const name of names) {
      if ((await page.locator('.layout-pop').count()) === 0) await icon.click();
      await page.getByRole('menuitemradio', { name, exact: true }).click();
      await page.locator('[data-plot="1"] canvas').first().waitFor({ timeout: 15_000 });
      if ((await page.locator('[data-plot]').count()) !== 3) bad.push(`${name}: ${await page.locator('[data-plot]').count()} charts`);
      for (const grid of ['.metrics', '.charts']) bad.push(...(await page.evaluate(holes, grid)).map((h) => `${name}: ${h}`));
      await page.screenshot({ path: join(outDir, `ozon-summary-${name === 'Сетка' ? 'grid' : 'tiles'}-${vp.name}.png`), fullPage: true });
    }
    check(bad.length === 0, `${tag} summary: two layouts of five tiles and three charts without holes, no marketplace switch${bad.length ? `: ${bad.join(' | ')}` : ''}`);

    bad.length = 0;
    for (const [path, grid] of [['/ads', '.ads-metrics'], ['/ads/ozon/c2', '.ads-metrics'], ['/stocks', '.tiles']] as const) {
      await page.goto(`${base}${path}`);
      await page.locator(grid).waitFor();
      bad.push(...(await page.evaluate(holes, grid)).map((h) => `${path}: ${h}`));
    }
    check(bad.length === 0, `${tag} the tiles of the ads screens and of the stocks fill their rows${bad.length ? `: ${bad.join(' | ')}` : ''}`);

    // «Товары»: no marketplace in the search bar and in the sheet (its button is only on a phone).
    await page.goto(`${base}/products`);
    if (vp.mobile) {
      await page.getByRole('button', { name: /^Сортировка:/ }).click();
      await page.locator('dialog.filter-sheet').waitFor();
    }
    check((await page.getByText('Маркетплейс', { exact: true }).count()) === 0 && (await page.getByLabel('Маркетплейс').count()) === 0, `${tag} products: no choice of a marketplace`);
    await page.screenshot({ path: join(outDir, `ozon-filters-${vp.name}.png`) });

    // The card of a device login.
    await page.goto(`${base}/device?code=${code}`);
    await page.getByRole('button', { name: 'Продолжить' }).click();
    await page.getByText('Разрешить доступ устройству?').waitFor();
    found.length = 0;
    await read('/device');
    check(found.length === 0 && (await page.getByText('только чтение аналитики Ozon').count()) === 1, `${tag} the card of a device login names only Ozon${found.join(' | ')}`);
    check(errors.length === 0, `${tag} no errors in the console (the page and its scripts agree)${errors.length ? `: ${errors[0]}` : ''}`);
    await ctx.close();
  }
}
