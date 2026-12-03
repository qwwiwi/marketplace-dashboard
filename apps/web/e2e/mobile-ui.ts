// e2e of the phone cabinet (floating bottom menu, lists
// that scroll with the page, compact filters, the way back from a card, readable text, card
// photos with the marketplace colour, no tap frames, the logo in both themes). Part of
// e2e/run.ts; the Telegram script and the marketplace CDNs are answered by the test itself.
import { join } from 'node:path';

import type { Browser, BrowserContext, Page } from '@playwright/test';

import { checkProductFilters } from './products-filters.ts';
import { EXTRA_PRODUCTS } from './seed.ts';

// All seeded cards: three with data plus the long tail.
const ALL_PRODUCTS = 3 + EXTRA_PRODUCTS;
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: 'ru-RU' };

// Telegram's script in a Mini App on a phone; BackButton calls are recorded in window.__tg.
const STUB = `window.__tg = { visible: false, handlers: [], ticks: 0, impacts: [] };
window.Telegram = { WebApp: {
  initData: '', platform: 'ios', isVersionAtLeast: function () { return true; }, ready: function () {}, expand: function () {},
  HapticFeedback: {
    selectionChanged: function () { window.__tg.ticks += 1; },
    impactOccurred: function (s) { window.__tg.impacts.push(s); }, notificationOccurred: function () {}
  },
  BackButton: {
    show: function () { window.__tg.visible = true; },
    hide: function () { window.__tg.visible = false; },
    onClick: function (f) { window.__tg.handlers.push(f); },
    offClick: function (f) { window.__tg.handlers = window.__tg.handlers.filter(function (h) { return h !== f; }); }
  }
} };`;

const SCREENS = ['/', '/products', '/products/1', '/ads', '/ads/wb/c1', '/stocks', '/settings', '/status', '/keys'];
/** Layouts of the summary, in the menu behind the icon. */
const LAYOUTS = ['Плитки', 'Сетка', 'WB vs Ozon'];

/** Picks a layout of the summary: the icon opens the menu, the item closes it. */
async function pickLayout(page: Page, name: string, finger: boolean): Promise<void> {
  const icon = page.getByRole('button', { name: 'Раскладка', exact: true });
  const item = page.getByRole('menuitemradio', { name, exact: true });
  if (finger) {
    await icon.tap();
    await item.tap();
  } else {
    await icon.click();
    await item.click();
  }
  await page.locator('.layout-pop').waitFor({ state: 'detached' });
}

type Check = (ok: boolean, what: string) => void;

async function stubExternal(ctx: BrowserContext, telegram: string = STUB): Promise<void> {
  await ctx.route(
    (u) => u.hostname === 'telegram.org',
    (r) => r.fulfill({ status: 200, contentType: 'application/javascript', body: telegram }),
  );
  await ctx.route(
    (u) => u.hostname.endsWith('.wbbasket.ru') || u.hostname.endsWith('.ozone.ru'),
    (r) => {
      const fill = r.request().url().includes('wbbasket') ? '#d9a3bf' : '#9db8e6';
      return r.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="246" height="328"><rect width="246" height="328" fill="${fill}"/><rect x="83" y="90" width="80" height="170" rx="22" fill="#445"/></svg>`,
      });
    },
  );
}

/** Text with less than WCAG AA contrast, and text squeezed by negative letter spacing. */
function auditText(): { contrast: string[]; spacing: string[] } {
  type Rgba = [number, number, number, number];
  const parse = (s: string): Rgba => {
    const n = (s.match(/-?[\d.]+(e-?\d+)?/g) ?? []).map(Number);
    if (s.startsWith('color(srgb')) return [(n[0] ?? 0) * 255, (n[1] ?? 0) * 255, (n[2] ?? 0) * 255, n[3] ?? 1];
    return n.length < 3 ? [0, 0, 0, 0] : [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0, n[3] ?? 1];
  };
  const over = (top: Rgba, under: Rgba): Rgba => {
    const a = top[3];
    return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1];
  };
  const lum = (c: Rgba): number => {
    const f = (v: number) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a: Rgba, b: Rgba): number => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  const backgroundOf = (el: Element): Rgba => {
    const chain: Element[] = [];
    for (let e: Element | null = el; e; e = e.parentElement) chain.unshift(e);
    let bg: Rgba = [255, 255, 255, 1];
    for (const e of chain) bg = over(parse(getComputedStyle(e).backgroundColor), bg);
    return bg;
  };
  const contrast = new Set<string>();
  const spacing = new Set<string>();
  const name = (el: Element, text: string) => `${el.tagName.toLowerCase()}.${el.getAttribute('class') ?? ''} «${text.slice(0, 30)}»`;
  const measure = (el: Element, text: string, colorText: string) => {
    const cs = getComputedStyle(el);
    let opacity = 1;
    for (let e: Element | null = el; e; e = e.parentElement) opacity *= Number(getComputedStyle(e).opacity);
    const bg = backgroundOf(el);
    const c = parse(colorText);
    const fg = over([c[0], c[1], c[2], c[3] * opacity], bg);
    const size = Number.parseFloat(cs.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
    const r = ratio(fg, bg);
    if (r < (large ? 3 : 4.5)) contrast.add(`${name(el, text)} ${r.toFixed(2)}`);
  };
  for (const el of Array.from(document.body.querySelectorAll('*'))) {
    if (el.closest('.sr-only, [hidden], script, style, .chart-fig title, [disabled]')) continue;
    if (el.tagName === 'title' || el.tagName === 'OPTION') continue;
    const cs = getComputedStyle(el);
    if (el instanceof HTMLInputElement && el.placeholder) measure(el, el.placeholder, getComputedStyle(el, '::placeholder').color);
    const text = Array.from(el.childNodes)
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent ?? '')
      .join('')
      .trim();
    if (!text) continue;
    const box = el.getBoundingClientRect();
    if (box.width <= 1 || box.height <= 1 || cs.visibility === 'hidden') continue;
    measure(el, text, el instanceof SVGElement ? cs.fill : cs.color);
    const ls = Number.parseFloat(cs.letterSpacing) || 0;
    if (ls / Number.parseFloat(cs.fontSize) < -0.025) spacing.add(`${name(el, text)} ${cs.letterSpacing}`);
  }
  return { contrast: [...contrast], spacing: [...spacing] };
}

const scrollerTop = (page: Page): Promise<number> => page.evaluate(() => document.querySelector('.shell-main')?.scrollTop ?? -1);
const tgVisible = (page: Page): Promise<boolean> => page.evaluate(() => (window as unknown as { __tg?: { visible: boolean } }).__tg?.visible === true);

export async function checkMobileUi(
  browser: Browser,
  base: string,
  signIn: (page: Page) => Promise<void>,
  check: Check,
  outDir: string,
  /** Holds a table of the database while `during` runs: the screens that read it stay on their placeholder. */
  stallTable: (table: string, during: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const step = async (what: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (e) {
      check(false, `${what}: ${e instanceof Error ? (e.message.split('\n')[0] ?? '') : String(e)}`);
    }
  };
  const ctx = await browser.newContext(PHONE);
  await stubExternal(ctx);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8_000);
  const cspErrors: string[] = [];
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) cspErrors.push(m.text());
  });
  await signIn(page);
  await page.waitForFunction(() => document.documentElement.classList.contains('tg-mini-app'));

  await step('floating menu', async () => {
    const nav = await page.locator('.prk-tabbar').evaluate((el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return { position: s.position, left: r.left, right: innerWidth - r.right, bottom: innerHeight - r.bottom, radius: Number.parseFloat(s.borderTopLeftRadius), height: r.height, shadow: s.boxShadow };
    });
    check(
      nav.position === 'fixed' && nav.left >= 8 && nav.right >= 8 && nav.bottom >= 8 && nav.radius >= nav.height / 2 && nav.shadow !== 'none',
      `menu floats as a pill off the edges (${JSON.stringify(nav)})`,
    );
    const centres = () =>
      page.evaluate(() => {
        const mid = (s: string) => {
          const r = document.querySelector(s)?.getBoundingClientRect();
          return r ? r.left + r.width / 2 : -1;
        };
        return { tab: mid(".prk-tab[aria-current='page']"), mark: mid('.prk-indicator') };
      });
    const home = await centres();
    check(Math.abs(home.tab - home.mark) <= 1.5, `indicator under the active item on «Сводка» (${JSON.stringify(home)})`);
    const moves = await page.locator('.prk-indicator').evaluate((el) => getComputedStyle(el).transitionProperty);
    check(moves.includes('transform'), `indicator slides by a CSS transition (${moves})`);
    await page.locator('.prk-tabbar').getByRole('link', { name: 'Реклама' }).click();
    await page.waitForURL(`${base}/ads`);
    await page.waitForTimeout(600);
    const ads = await centres();
    check(Math.abs(ads.tab - ads.mark) <= 1.5 && ads.mark > home.mark + 50, `indicator moved under «Реклама» (${JSON.stringify(ads)})`);
    const labelWidth = () => page.locator('.prk-tab-label').first().evaluate((el) => el.getBoundingClientRect().width);
    check((await labelWidth()) <= 1, 'icons only on a phone');
    await page.setViewportSize({ width: 700, height: 844 });
    await page.waitForTimeout(400);
    check((await labelWidth()) > 20, 'icons and labels on a wider screen');
    await page.setViewportSize(PHONE.viewport);
  });

  // A strong vibration for every tap on the bottom menu.
  await step('a strong tap on the bottom menu', async () => {
    /** What Telegram was asked to do since the last call. */
    const felt = () =>
      page.evaluate(() => {
        const t = (window as unknown as { __tg: { impacts: string[]; ticks: number } }).__tg;
        const got = `${t.impacts.join()}|${t.ticks}`;
        t.impacts = [];
        t.ticks = 0;
        return got;
      });
    await page.goto(`${base}/`);
    await page.waitForFunction(() => (window as unknown as { __tg?: unknown }).__tg !== undefined);
    await page.locator('h1').first().waitFor();
    await page.waitForTimeout(400);
    await felt();
    const tab = (name: string) => page.locator('.prk-tabbar .prk-tab', { hasText: name });
    const got: string[] = [];
    // The current item too (the last «Товары»).
    for (const [name, url] of [['Сводка', '/'], ['Реклама', '/ads'], ['Остатки', '/stocks'], ['Товары', '/products'], ['Товары', '/products'], ['Настройки', '/settings']] as const) {
      await tab(name).tap();
      await page.waitForURL(`${base}${url}`);
      await page.waitForTimeout(300);
      got.push(`${name} ${await felt()}`);
    }
    check(got.every((g) => g.endsWith(' heavy|0')), `Mini App: one heavy impact per tap on an item of the menu, nothing else (${got.join('; ')})`);
    // A finger that scrolls from the menu is not a tap.
    await page.goto(`${base}/products`);
    await page.locator('table tbody tr').nth(20).waitFor();
    await page.waitForTimeout(400);
    await felt();
    const box = await tab('Товары').boundingBox();
    if (!box) throw new Error('no box of the menu item');
    const cdp = await ctx.newCDPSession(page);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let i = 1; i <= 10; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - i * 22 }] });
      await page.waitForTimeout(30);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(500);
    await page.evaluate(() => document.querySelector('.shell-main')?.scrollBy(0, 600));
    await page.waitForTimeout(300);
    const scrolled = await felt();
    check(scrolled === '|0', `a swipe from the menu and a scroll of the page do not vibrate (${scrolled})`);
    // A browser without Telegram: vibrate(20).
    const plain = await browser.newContext(PHONE);
    try {
      await stubExternal(plain, '');
      const p = await plain.newPage();
      p.setDefaultTimeout(8_000);
      await p.addInitScript(() => {
        const w = window as unknown as { __buzz: unknown[] };
        w.__buzz = [];
        Object.defineProperty(navigator, 'vibrate', { configurable: true, value: (v: unknown) => w.__buzz.push(v) > 0 });
      });
      await signIn(p);
      await p.waitForURL(`${base}/`);
      await p.locator('h1').first().waitFor();
      await p.waitForTimeout(400);
      await p.evaluate(() => ((window as unknown as { __buzz: unknown[] }).__buzz.length = 0));
      await p.locator('.prk-tabbar .prk-tab', { hasText: 'Реклама' }).tap();
      await p.waitForURL(`${base}/ads`);
      await p.waitForTimeout(300);
      const buzz = await p.evaluate(() => (window as unknown as { __buzz: unknown[] }).__buzz);
      check(JSON.stringify(buzz) === '[20]', `browser: vibrate(20) once for a tap on the menu (${JSON.stringify(buzz)})`);
    } finally {
      await plain.close();
    }
  });

  await step('content above the menu', async () => {
    for (const path of ['/', '/products/1', '/stocks', '/settings', '/keys']) {
      await page.goto(`${base}${path}`);
      await page.locator('h1').first().waitFor();
      const gap = await page.evaluate(() => {
        const main = document.querySelector('.shell-main');
        const nav = document.querySelector('.prk-tabbar');
        if (!main || !nav) return -1;
        main.scrollTop = main.scrollHeight;
        // Only what is shown: the rows of a closed «Таблица» (<details>) keep a box but are not
        // visible – with 30 days by default they reach far below the menu.
        const last = Math.max(...Array.from(main.querySelectorAll('*'), (e) => (e.getBoundingClientRect().height && e.checkVisibility() ? e.getBoundingClientRect().bottom : 0)));
        return nav.getBoundingClientRect().top - last;
      });
      check(gap >= 0, `${path}: the end of the page is above the menu (gap ${Math.round(gap)}px)`);
    }
  });

  // «Настройки»: a gear instead of «···», a full screen, Telegram's BackButton.
  await step('«Настройки»', async () => {
    const telegramBack = () => page.evaluate(() => (window as unknown as { __tg: { handlers: (() => void)[] } }).__tg.handlers.at(-1)?.());
    await page.goto(`${base}/stocks`);
    await page.locator('h1').first().waitFor();
    await page.waitForTimeout(400);
    const looks = await page.locator('.prk-tab').evaluateAll((tabs) =>
      tabs.map((t) => {
        const svg = t.querySelector('svg');
        return `${getComputedStyle(t).color} ${svg?.getAttribute('stroke-width')} ${svg?.getBoundingClientRect().width}`;
      }),
    );
    check(looks.length === 5 && new Set(looks).size === 1, `all five icons of the menu have one colour, stroke and size, the current one too (${[...new Set(looks)].join(' ; ')})`);
    await page.locator('.prk-tabbar').getByRole('link', { name: 'Настройки' }).click();
    await page.waitForURL(`${base}/settings`);
    await page.getByRole('heading', { name: 'Настройки' }).waitFor();
    await page.waitForFunction(() => (window as unknown as { __tg?: { visible: boolean } }).__tg?.visible === true);
    await page.waitForTimeout(600);
    const groups = await page.locator('.settings h2').allInnerTexts();
    check(JSON.stringify(groups) === JSON.stringify(['Профиль', 'Кабинеты WB и Ozon', 'Данные и доступ', 'Тема']), `a grouped list, no dropdown (${groups.join(', ')})`);
    const marker = await page.locator('.prk-tabbar-inner').getAttribute('data-active');
    check(marker === '4' && (await page.locator(".prk-tab[aria-current='page']").innerText()).includes('Настройки'), `the marker stands under «Настройки» (${marker})`);
    check((await page.locator('.settings').innerText()).includes('привязан'), 'the profile shows the bound Telegram');
    const exit = await page.evaluate(() => {
      const button = document.querySelector<HTMLElement>('.set-exit button');
      if (!button) return null;
      return { last: document.querySelector('.settings')?.lastElementChild?.contains(button) === true, text: button.innerText, red: button.classList.contains('danger') };
    });
    check(!!exit && exit.last && exit.red && exit.text === 'Выйти', `«Выйти» is red, apart and last (${JSON.stringify(exit)})`);
    const theme = () => page.evaluate(() => `${document.documentElement.classList.contains('dark')} ${localStorage.getItem('mpdash-theme')}`);
    const pick = async (name: string) => {
      await page.getByRole('group', { name: 'Тема' }).getByRole('button', { name }).click();
      await page.waitForTimeout(300);
      return `${await theme()} ${await page.locator('.theme-choice [aria-pressed="true"]').innerText()}`;
    };
    const got = [await pick('Тёмная'), await pick('Светлая'), await pick('Системная')];
    check(JSON.stringify(got) === JSON.stringify(['true dark Тёмная', 'false light Светлая', 'false null Системная']), `theme: dark, light, system (${got.join(' ; ')})`);
    await page.locator('.settings').getByRole('link', { name: /Состояние/ }).click();
    await page.waitForURL(`${base}/status`);
    await page.waitForTimeout(500);
    await telegramBack();
    await page.waitForURL(`${base}/settings`);
    await page.waitForTimeout(500);
    await telegramBack();
    await page.waitForURL(`${base}/stocks`);
    await page.waitForTimeout(400);
    check(!(await tgVisible(page)), 'Telegram BackButton: «Состояние» -> «Настройки» -> the screen before, hidden there');
    await page.goto(`${base}/settings`);
    await page.waitForFunction(() => (window as unknown as { __tg?: { visible: boolean } }).__tg?.visible === true);
    await telegramBack();
    await page.waitForURL(`${base}/`);
    check(true, 'Telegram BackButton on «Настройки» opened directly leads to «Сводка»');
    // «Выйти» in a session of its own, so the checks that follow stay signed in.
    const out = await browser.newContext(PHONE);
    try {
      await stubExternal(out, '');
      const p = await out.newPage();
      p.setDefaultTimeout(8_000);
      await signIn(p);
      await p.waitForURL(`${base}/`);
      await p.goto(`${base}/settings`);
      await p.getByRole('button', { name: 'Выйти' }).click();
      await p.getByRole('heading', { name: 'Вход' }).waitFor();
      await p.goto(`${base}/settings`);
      await p.getByRole('heading', { name: 'Вход' }).waitFor();
      check(new URL(p.url()).pathname === '/login', `«Выйти» on «Настройки» ends the session (${new URL(p.url()).pathname})`);
    } finally {
      await out.close();
    }
  });

  await step('product list', async () => {
    await page.goto(`${base}/products`);
    await page.locator('table tbody tr').first().waitFor();
    const box = await page.locator('.table-wrap').first().evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
    check(box.scroll - box.client <= 1, `the table is not a box with its own vertical scroll (${JSON.stringify(box)})`);
    const first = await page.locator('table tbody tr').count();
    check(first < ALL_PRODUCTS, `a long list starts with a part (${first} of ${ALL_PRODUCTS})`);
    for (let i = 0; i < 10 && (await page.locator('table tbody tr').count()) < ALL_PRODUCTS; i++) {
      await page.evaluate(() => {
        const m = document.querySelector('.shell-main');
        if (m) m.scrollTop = m.scrollHeight;
      });
      await page.waitForTimeout(700);
    }
    const all = await page.locator('table tbody tr').count();
    check(all === ALL_PRODUCTS, `scrolling the page loads every product (${all} of ${ALL_PRODUCTS})`);
    check((await scrollerTop(page)) > 1000, 'loading more keeps the place in the list');
  });

  await step('tables are lists of cards', async () => {
    /** Anything that scrolls or sticks out sideways on the screen. */
    const sideways = () =>
      page.evaluate(() => {
        const bad: string[] = [];
        if (document.documentElement.scrollWidth > innerWidth) bad.push(`page ${document.documentElement.scrollWidth}`);
        for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
          if (el.closest('.sr-only, canvas, .chart-tip, svg')) continue;
          const o = getComputedStyle(el).overflowX;
          const name = `${el.tagName.toLowerCase()}.${el.getAttribute('class') ?? ''}`;
          if (el.matches('.shell-main, .table-wrap, .table-wrap *') && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 1) bad.push(`${name} ${el.scrollWidth}>${el.clientWidth}`);
          else if ((o === 'auto' || o === 'scroll') && el.scrollWidth > el.clientWidth + 1) bad.push(`${name} scrolls`);
          const r = el.getBoundingClientRect();
          if (r.width > 1 && r.right > innerWidth + 1) bad.push(`${name} right ${Math.round(r.right)}`);
        }
        return bad.slice(0, 5);
      });
    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: PHONE.viewport.height });
      for (const path of ['/products', '/products/1', '/ads', '/ads/wb/c1', '/stocks', '/settings', '/status', '/keys']) {
        await page.goto(`${base}${path}`);
        await page.locator('h1').first().waitFor();
        for (const d of await page.locator('details.table-view summary').all()) await d.click();
        const bad = await sideways();
        const tables = await page.evaluate(() =>
          Array.from(document.querySelectorAll('.table-wrap')).every((w) => {
            const head = w.querySelector('thead');
            const row = w.querySelector('tbody tr');
            const c = getComputedStyle(w);
            return (!head || getComputedStyle(head).display === 'none') && (!row || getComputedStyle(row).display === 'grid') && c.touchAction === 'pan-y' && c.overflowX === 'visible';
          }),
        );
        check(bad.length === 0 && tables, `${width}px ${path}: cards, nothing scrolls or sticks out sideways${bad.length ? ` (${bad.join(', ')})` : ''}`);
      }
    }
    await page.setViewportSize(PHONE.viewport);
    const x = await page.evaluate(() => [getComputedStyle(document.documentElement).overscrollBehaviorX, getComputedStyle(document.querySelector('.shell-main') ?? document.body).overscrollBehaviorX]);
    check(x.every((v) => v === 'none'), `no sideways overscroll (${x.join(', ')})`);
    const shownNumbers = () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll('.table-wrap tbody tr'))
          .slice(0, 1)
          .flatMap((tr) =>
            Array.from(tr.querySelectorAll('td[data-label]'))
              .filter((td) => getComputedStyle(td).display !== 'none')
              .map((td) => ({ label: getComputedStyle(td, '::before').content.replaceAll('"', ''), x: Math.round(td.getBoundingClientRect().x), bold: Number(getComputedStyle(td).fontWeight) })),
          ),
      );
    for (const [path, labels] of [
      ['/products', ['Заказы, ₽', 'Заказы, шт', 'ДРР', 'Остаток']],
      ['/ads', ['Расход', 'Заказы', 'Сумма заказов', 'ДРР']],
      ['/stocks', ['Доступно', 'К покупателю', 'Заказов в день', 'Хватит на, дн.']],
    ] as const) {
      await page.goto(`${base}${path}`);
      await page.locator('table tbody tr').first().waitFor();
      const n = await shownNumbers();
      check(
        JSON.stringify(n.map((c) => c.label)) === JSON.stringify(labels) && new Set(n.map((c) => c.x)).size === 2 && n.every((c) => c.bold >= 700),
        `${path}: four labelled numbers in two columns (${n.map((c) => c.label).join(' | ')})`,
      );
    }
    await page.goto(`${base}/products`);
    const card = page.locator('table tbody tr').first();
    // The list is shown a moment after the load event: it streams in behind its placeholder.
    await card.waitFor();
    const top = await card.evaluate((tr) => ({
      photo: tr.querySelector('.thumb')?.getBoundingClientRect().top ?? 999,
      badge: tr.querySelector('.mp')?.getBoundingClientRect().top ?? 999,
      number: tr.querySelector('td[data-label]:not(.rest)')?.getBoundingClientRect().top ?? 0,
    }));
    check(top.photo < top.number && top.badge < top.number, 'photo, name and marketplace on top of the card');
    // A sideways swipe over the list moves nothing.
    const cdp = await ctx.newCDPSession(page);
    await card.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    const before = await card.boundingBox();
    if (before) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: before.x + before.width * 0.8, y: before.y + before.height * 0.7 }] });
      for (let i = 1; i <= 10; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: before.x + before.width * 0.8 - i * 25, y: before.y + before.height * 0.7 }] });
        await page.waitForTimeout(20);
      }
      const during = await card.boundingBox();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(300);
      const after = await card.boundingBox();
      check(during?.x === before.x && after?.x === before.x && new URL(page.url()).pathname === '/products', `a sideways swipe moves nothing (${before.x} -> ${during?.x} -> ${after?.x})`);
    }
    // Sorting by the sheet behind the icon: the sorted number appears on the cards.
    await page.getByRole('button', { name: /^Сортировка:/ }).click();
    await page.getByRole('radio', { name: 'Маржа', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Показать' }).click();
    await page.waitForURL((u) => u.searchParams.get('sort') === 'margin');
    await page.locator('.table-wrap td[data-label="Маржа"]:not(.rest)').first().waitFor();
    const sorted = await shownNumbers();
    check(sorted.length === 4 && sorted[3]?.label === 'Маржа', `sorting by «Маржа» shows it on the card (${sorted.map((c) => c.label).join(' | ')})`);
    // The whole card opens the detail screen, which has the numbers the card leaves out.
    await page.goto(`${base}/products`);
    await page.locator('table tbody tr').first().waitFor();
    const box = await page.locator('table tbody tr').first().locator('td[data-label]:not(.rest)').last().boundingBox();
    if (box) await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForURL(/\/products\/\d+/);
    await page.locator('.all-metrics').waitFor();
    const rest = await page.locator('.all-metrics dt').allInnerTexts();
    check(['Выкупы, шт', 'Комиссия', 'Логистика', 'Себестоимость', 'Маржа, %', 'Остаток, шт', 'Дней до нуля', 'Заказы, изм.'].every((l) => rest.includes(l)), `a tap on a card opens it with the other numbers (${rest.join(', ')})`);
    // The Mini App on a wide window: cards too. A desktop browser: the table (checked below).
    await page.setViewportSize({ width: 1000, height: 800 });
    await page.goto(`${base}/ads`);
    await page.waitForFunction(() => document.documentElement.classList.contains('tg-mini-app'));
    check(await page.evaluate(() => getComputedStyle(document.querySelector('.table-wrap thead') ?? document.body).display === 'none'), 'wide Mini App: cards as well');
    await page.setViewportSize(PHONE.viewport);
  });

  // «Реклама» streams in behind its loading placeholder like the product card: the SVG bars of its
  // rankings must not reach the page as React's helper <svg style="display:none"> (the CSP refuses
  // inline styles). Its own sink, so a violation here names the screen.
  await step('CSP on the ads screens', async () => {
    const seen: string[] = [];
    const watch = (m: { text: () => string }): void => {
      if (/Content Security Policy|Refused to/i.test(m.text())) seen.push(m.text());
    };
    page.on('console', watch);
    try {
      for (const path of ['/ads', '/ads/wb/c1']) {
        await page.goto(`${base}${path}`);
        await page.locator('h1').first().waitFor();
        await page.locator('[data-ad-plot]').first().waitFor();
        if (path === '/ads') await page.locator('[data-ranking] .rank-bar').first().waitFor();
        await page.waitForLoadState('networkidle');
      }
    } finally {
      page.off('console', watch);
    }
    check(seen.length === 0, `«Реклама» and a campaign: no CSP violations${seen.length ? `: ${seen[0]}` : ''}`);
  });

  // The same on a cold request with the ads query held: «Реклама» answers with its placeholder
  // first and the rankings arrive later in the same response, the case that breaks a ranking built
  // from server-component rows (React sends late rows of an SVG in a hidden helper <svg style>).
  await step('CSP on «Реклама» streamed behind its placeholder', async () => {
    const seen: string[] = [];
    const watch = (m: { text: () => string }): void => {
      if (/Content Security Policy|Refused to/i.test(m.text())) seen.push(m.text());
    };
    // A period nobody asked for yet: the screen cache (30 s) must not answer it.
    const day = (back: number): string => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
    const url = `${base}/ads?period=custom&from=${day(27)}&to=${day(2)}`;
    page.on('console', watch);
    try {
      let placeholder = false;
      await stallTable('core.ad_stat_daily', async () => {
        // commit: the response has started; its load event comes only when the stream ends.
        await page.goto(url, { waitUntil: 'commit' });
        await page.locator('.skeleton-page').waitFor();
        placeholder = true;
        await page.waitForTimeout(300);
      });
      await page.locator('[data-ranking] .rank-bar').first().waitFor();
      await page.waitForLoadState('networkidle');
      const bars = await page.locator('[data-ranking] .rank-bar').evaluateAll((els) =>
        els.map((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(e).display !== 'none';
        }),
      );
      check(placeholder && bars.length > 0 && bars.every(Boolean), `«Реклама» streamed behind its placeholder: ${bars.length} ranking bars visible`);
    } finally {
      page.off('console', watch);
    }
    check(seen.length === 0, `«Реклама» streamed behind its placeholder: no CSP violations${seen.length ? `: ${seen[0]}` : ''}`);
  });

  // The period filter of the other screens; «Товары» have their own (e2e/products-filters.ts).
  await step('period controls of «Реклама», a campaign and a product', async () => {
    for (const [start, kept] of [['/ads?status=active', 'status'], ['/ads/wb/c1?account_id=1', 'account_id'], ['/products/1', null]] as const) {
      const first = new URL(start, base);
      const same = (u: URL): boolean => u.pathname === first.pathname && (kept === null || u.searchParams.get(kept) === first.searchParams.get(kept));
      await page.goto(first.href);
      const dates = page.getByRole('button', { name: 'Даты' });
      const dialog = page.getByRole('dialog');
      await dates.click();
      check(await dialog.getByRole('listbox', { name: 'День' }).isVisible(), `${first.pathname}: custom dates use the shared wheel`);
      await dialog.getByRole('button', { name: 'Закрыть' }).click();
      await dialog.waitFor({ state: 'detached' });
      await dates.click();
      await dialog.getByRole('button', { name: 'Показать' }).click();
      await page.waitForURL((u) => u.searchParams.get('period') === 'custom');
      await dialog.waitFor({ state: 'detached' });
      check(same(new URL(page.url())), `${first.pathname}: own dates apply and keep the filters of the address (${new URL(page.url()).search})`);
      const compare = page.getByRole('button', { name: 'Сравнение' });
      await compare.click();
      await page.waitForURL((u) => u.searchParams.get('compare') === 'false');
      await page.locator('[aria-pressed="false"]', { hasText: 'Сравнение' }).waitFor();
      check(same(new URL(page.url())), `${first.pathname}: «Сравнение» switches off and keeps the filters (${new URL(page.url()).search})`);
      await compare.click();
      await page.waitForURL((u) => !u.searchParams.has('compare'));
      await page.locator('[aria-pressed="true"]', { hasText: 'Сравнение' }).waitFor();
    }
  });

  await step('filters of «Товары»', () => checkProductFilters(page, base, check, outDir));

  await step('photos and marketplace colours', async () => {
    const res = await page.goto(`${base}/products`);
    const csp = res?.headers()['content-security-policy'] ?? '';
    const img = csp.split('; ').find((d) => d.startsWith('img-src ')) ?? '';
    check(img === "img-src 'self' data: https://*.wbbasket.ru https://*.ozone.ru", `CSP img-src allows the subdomains of the two photo CDNs and nothing else (${img})`);
    // Lazy photos load when they come near the screen: notes above the list (history start)
    // may push the first rows below it, so scroll to them and let them load.
    await page.locator('table img.thumb').nth(2).scrollIntoViewIfNeeded();
    await page
      .waitForFunction(() => Array.from(document.querySelectorAll<HTMLImageElement>('table img.thumb')).slice(0, 3).every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 5_000 })
      .catch(() => {});
    const thumbs = await page.locator('table img.thumb').evaluateAll((els) =>
      els.slice(0, 3).map((e) => {
        const i = e as HTMLImageElement;
        const r = i.getBoundingClientRect();
        return { w: r.width, h: r.height, lazy: i.loading, ok: i.complete && i.naturalWidth > 0, referrer: i.referrerPolicy };
      }),
    );
    check(thumbs.length === 2 || thumbs.length === 3, `photos in the first rows (${thumbs.length})`);
    check(thumbs.every((t) => t.ok && t.w === 40 && t.h === 54 && t.lazy === 'lazy' && t.referrer === 'no-referrer'), `thumbnails load lazily at a fixed size (${JSON.stringify(thumbs)})`);
    const row = page.locator('table tbody tr', { hasText: 'SPOON-1' });
    // The same size and the same place as a photo: level with the top of the name.
    const place = await row.evaluate((tr) => {
      const t = tr.querySelector('.thumb.blank')?.getBoundingClientRect();
      const cell = tr.querySelector('.product-cell')?.getBoundingClientRect();
      return t && cell ? [t.width, t.height, Math.round(t.top - cell.top)] : [];
    });
    check(await row.locator('.thumb.blank svg[aria-hidden="true"] path').count() === 1, 'a missing photo shows the decorative box');
    check(place.join() === '40,54,0', `a card without a photo has a placeholder of the same size and place (${place.join()})`);
    check((await page.locator('img[src*="tracker.invalid"]').count()) === 0, 'a photo outside the marketplace CDNs is not rendered');
    // A photo that fails to load leaves the same box. The row is held by its link: the photo goes away.
    const link = await page.locator('table tbody tr:has(img.thumb) a[href^="/products/"]').first().getAttribute('href');
    const broken = page.locator('table tbody tr', { has: page.locator(`a[href="${link}"]`) });
    await broken.locator('img.thumb').dispatchEvent('error');
    await broken.locator('.thumb.blank').waitFor({ timeout: 5_000 });
    check(await broken.locator('.thumb.blank svg[aria-hidden="true"] path').count() === 1, 'a photo that fails to load shows the decorative box');
    const colours = await page.evaluate(() =>
      ['wb', 'oz'].map((k) => {
        const el = document.querySelector(`table .mp.${k}`);
        const probe = document.createElement('span');
        probe.className = k;
        document.body.append(probe);
        const want = getComputedStyle(probe).color;
        probe.remove();
        return el ? getComputedStyle(el).color === want : false;
      }),
    );
    check(colours.every(Boolean), 'WB and Ozon badges in their colours');
    await page.goto(`${base}/products/1`);
    await page.locator('h1').waitFor();
    check((await page.locator('.product-head img.thumb').count()) === 1 && (await page.locator('.product-head .mp.wb').count()) === 1, 'the card shows the photo and the marketplace badge');
  });

  await step('back to the list', async () => {
    await page.goto(`${base}/products?q=%D0%A2%D0%B0%D1%80%D0%B5%D0%BB%D0%BA%D0%B0&period=month`);
    await page.locator('table tbody tr').nth(40).waitFor();
    check(!(await tgVisible(page)), 'Telegram BackButton hidden on a list');
    const listUrl = page.url();
    const open = async () => {
      await page.locator('table tbody tr').nth(30).locator('a').first().evaluate((a) => a.scrollIntoView({ block: 'center' }));
      const top = await scrollerTop(page);
      await page.locator('table tbody tr').nth(30).locator('a').first().click();
      await page.waitForURL((u) => /\/products\/\d+$/.test(u.pathname));
      await page.locator('.back').waitFor();
      await page.waitForTimeout(400);
      return top;
    };
    const top = await open();
    const back = await page.locator('.back').boundingBox();
    check(!!back && back.y < 160 && back.height >= 32 && (await page.locator('.back').innerText()).includes('Все товары'), `«Все товары» with an arrow at the top of the card (${JSON.stringify(back)})`);
    check(await tgVisible(page), 'Telegram BackButton shown on a card');
    await page.locator('.back').click();
    await page.waitForURL(listUrl);
    await page.waitForTimeout(800);
    const after = await scrollerTop(page);
    check(top > 800 && Math.abs(after - top) <= 40, `back keeps filters and the place in the list (${top} -> ${after})`);
    check(!(await tgVisible(page)), 'Telegram BackButton hidden again on the list');
    const top2 = await open();
    await page.evaluate(() => (window as unknown as { __tg: { handlers: (() => void)[] } }).__tg.handlers.at(-1)?.());
    await page.waitForURL(listUrl);
    await page.waitForTimeout(800);
    check(Math.abs((await scrollerTop(page)) - top2) <= 40, 'Telegram BackButton returns to the same place');
    const top3 = await open();
    await page.goBack();
    await page.waitForURL(listUrl);
    await page.waitForTimeout(800);
    check(Math.abs((await scrollerTop(page)) - top3) <= 40, 'the browser back returns to the same place');
    // A slow list: the placeholder of the screen (loading.tsx) is shorter than the place in it.
    // The period is one the server has not answered yet, so the list is not taken from its cache.
    const slow = '/products?period=custom&from=2026-01-01&to=2026-01-31&marketplace=all';
    await page.evaluate((href) => sessionStorage.setItem('mpdash-list', JSON.stringify({ href, top: 1500, left: 0 })), slow);
    await page.goto(`${base}/products/1`);
    await page.locator(`.back[href="${slow}"]`).waitFor();
    await stallTable('core.stock_snapshot', async () => {
      await page.locator('.back').click();
      await page.locator('.skeleton-page').waitFor();
      await page.screenshot({ path: join(outDir, 'products-loading-390.png') });
      await page.waitForTimeout(600);
      check((await page.locator('.skeleton-page').count()) === 1, 'a slow list shows its placeholder at once');
    });
    await page.locator('table tbody tr').nth(30).waitFor();
    await page.waitForTimeout(400);
    const slowTop = await scrollerTop(page);
    check(Math.abs(slowTop - 1500) <= 40, `back to a slow list returns to the same place after its placeholder (1500 -> ${slowTop})`);
    await page.locator('.prk-tabbar').getByRole('link', { name: 'Реклама' }).click();
    await page.waitForURL(`${base}/ads`);
    await page.locator('table tbody tr a').first().click();
    await page.waitForURL(/\/ads\/(wb|ozon)\//);
    await page.waitForTimeout(400);
    check(await tgVisible(page), 'Telegram BackButton shown on a campaign');
    await page.locator('.back').click();
    await page.waitForURL(`${base}/ads`);
    await page.waitForTimeout(400);
    check(!(await tgVisible(page)), 'Telegram BackButton hidden on «Реклама»');
    // A card opened from another card's screen: Telegram's back returns there, not to a list.
    const telegramBack = () => page.evaluate(() => (window as unknown as { __tg: { handlers: (() => void)[] } }).__tg.handlers.at(-1)?.());
    await page.locator('table tbody tr a').first().click();
    await page.waitForURL(/\/ads\/(wb|ozon)\//);
    const campaign = page.url();
    await page.locator('.table-wrap a[href^="/products/"]').first().click();
    await page.waitForURL(/\/products\/\d+/);
    await page.waitForTimeout(500);
    await telegramBack();
    await page.waitForURL(campaign);
    check(true, 'Telegram BackButton on a product opened from a campaign returns to the campaign');
    // List, card, campaign, card: back goes to the campaign, not straight to the list.
    await page.goto(`${base}/products`);
    await page.locator('table tbody tr', { hasText: 'MUG-1' }).filter({ has: page.locator('.mp.wb') }).locator('a').first().click();
    await page.waitForURL(`${base}/products/1`);
    await page.locator('.table-wrap a[href^="/ads/"]').first().click();
    await page.waitForURL(/\/ads\/wb\/c1/);
    const inner = page.url();
    await page.locator('.table-wrap a[href^="/products/"]').first().click();
    await page.waitForURL(/\/products\/\d+/);
    await page.waitForTimeout(500);
    await telegramBack();
    await page.waitForURL(inner);
    await page.waitForTimeout(500);
    await telegramBack();
    await page.waitForURL(`${base}/products/1`);
    await page.waitForTimeout(500);
    await telegramBack();
    await page.waitForURL(`${base}/products`);
    check(true, 'Telegram BackButton walks list -> card -> campaign -> card back one screen at a time');
    // A card as the first screen: back leads to its list.
    await page.goto(`${base}/products/1`);
    await page.locator('.back').waitFor();
    await page.waitForFunction(() => (window as unknown as { __tg?: { visible: boolean } }).__tg?.visible === true);
    await page.evaluate(() => sessionStorage.clear());
    await telegramBack();
    await page.waitForURL(`${base}/products`);
    check(true, 'Telegram BackButton on a card opened directly leads to «Товары»');
  });

  // The CSP of the first document stays while the router changes screens.
  await step('photos after client navigation', async () => {
    const other = await ctx.newPage();
    other.setDefaultTimeout(8_000);
    try {
      await other.goto(`${base}/status`);
      await other.locator('.prk-tabbar').getByRole('link', { name: 'Товары' }).click();
      await other.waitForURL(`${base}/products`);
      const load = (src: string) =>
        other.evaluate(
          (url) =>
            new Promise<boolean>((done) => {
              const i = new Image();
              i.onload = () => done(true);
              i.onerror = () => done(false);
              i.src = url;
              document.body.append(i);
            }),
          src,
        );
      check(await load('https://basket-99.wbbasket.ru/vol9/new.webp'), 'a photo of a WB CDN host unknown at the first load shows after a step by the menu');
      check(await load('https://cdn9.ozone.ru/new.jpg'), 'a photo of an Ozon CDN host unknown at the first load shows too');
      await other.evaluate(() => {
        document.addEventListener('securitypolicyviolation', (e) => document.body.setAttribute('data-blocked', e.blockedURI));
      });
      await load('https://wbbasket.ru.evil.invalid/pixel.gif');
      await other.waitForTimeout(200);
      check((await other.locator('body').getAttribute('data-blocked'))?.includes('evil.invalid') === true, 'a host outside the two CDNs stays blocked');
    } finally {
      await other.close();
    }
  });

  // Telegram's «back» takes steps of the history, it never adds one.
  const telegramBack = () => page.evaluate(() => (window as unknown as { __tg: { handlers: (() => void)[] } }).__tg.handlers.at(-1)?.());
  /** Waits for the screen, then reports where the browser really is. */
  const settled = async (): Promise<string> => {
    await page.waitForTimeout(1200);
    return page.url().slice(base.length);
  };
  const telegramReady = () => page.waitForFunction(() => (window as unknown as { __tg?: { visible: boolean } }).__tg?.visible === true);
  /** «Состояние» as a new document, then «Товары» by the menu and the first mug's card. */
  const statusListCard = async () => {
    await page.goto(`${base}/status`);
    await page.locator('.prk-tabbar').getByRole('link', { name: 'Товары' }).click();
    await page.waitForURL(`${base}/products`);
    await page.locator('table tbody tr', { hasText: 'MUG-1' }).filter({ has: page.locator('.mp.wb') }).locator('a').first().click();
    await page.waitForURL(`${base}/products/1`);
    await telegramReady();
    await page.waitForTimeout(600);
  };
  /** Two more history entries of the same card: another period, then a custom one by the form. */
  const periods = async () => {
    // «30 дней» is the default now: another period is «90 дней».
    await page.getByRole('group', { name: 'Период' }).getByRole('link', { name: '90 дней' }).click();
    await page.waitForURL(`${base}/products/1?period=90d`);
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: 'Даты' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Показать' }).click();
    await page.waitForURL((u) => u.searchParams.get('period') === 'custom');
    await telegramReady();
    await page.waitForTimeout(800);
  };

  await step('Telegram back from a card of a list', async () => {
    await statusListCard();
    await telegramBack();
    const list = await settled();
    // A step back keeps the card ahead; a pushed copy of the list would have dropped it.
    await page.goForward();
    const ahead = await settled();
    check(list === '/products' && ahead === '/products/1', `Telegram back is a step back, not a new entry (${list}, forward ${ahead})`);
    await page.goBack();
    await settled();
    await page.goBack();
    const before = await settled();
    check(before === '/status', `the system back from that list does not reopen the card (${before})`);
  });

  await step('Telegram back after back and forward of the browser', async () => {
    await statusListCard();
    await page.locator('.table-wrap a[href^="/ads/"]').first().click();
    await page.waitForURL(/\/ads\/wb\/c1/);
    await page.waitForTimeout(600);
    await page.goBack();
    await page.waitForURL(`${base}/products/1`);
    await page.waitForTimeout(600);
    await page.goForward();
    await page.waitForURL(/\/ads\/wb\/c1/);
    await page.waitForTimeout(600);
    await telegramBack();
    const card = await settled();
    check(card === '/products/1', `product -> campaign -> back -> forward -> Telegram back leads to the product (${card})`);
    await telegramBack();
    const list = await settled();
    check(list === '/products' && !(await tgVisible(page)), `and once more to the list, BackButton hidden there (${list})`);
  });

  await step('Telegram back leaves a card whose period was changed', async () => {
    await statusListCard();
    await periods();
    await telegramBack();
    const list = await settled();
    check(list === '/products', `one Telegram back leaves the card with all its periods (${list})`);
    await page.goBack();
    const before = await settled();
    check(before === '/status', `the system back then leads before the list (${before})`);
  });

  await step('Telegram back after a reload of a card', async () => {
    await statusListCard();
    await page.reload();
    await telegramReady();
    await telegramBack();
    const list = await settled();
    await page.goForward();
    const ahead = await settled();
    check(list === '/products' && ahead === '/products/1', `after a reload Telegram back is still a step back (${list}, forward ${ahead})`);
  });

  await step('Telegram back from a card opened directly', async () => {
    for (const changed of [false, true]) {
      await page.goto(`${base}/status`);
      await page.goto(`${base}/products/1`);
      await telegramReady();
      if (changed) await periods();
      await telegramBack();
      const list = await settled();
      await page.goBack();
      const before = await settled();
      check(
        /^\/products(\?|$)/.test(list) && before === '/status',
        `a card opened directly${changed ? ', periods changed' : ''}: the list takes its place (${list}, then ${before})`,
      );
    }
  });

  await step('no tap frames', async () => {
    await page.goto(`${base}/products`);
    await page.locator('table').waitFor();
    const look = (s: string) =>
      page
        .locator(s)
        .first()
        .evaluate((el) => {
          const c = getComputedStyle(el);
          return JSON.stringify([c.backgroundColor, c.borderTopColor, c.outlineStyle, c.boxShadow, c.opacity]);
        });
    const theme = await look('.theme');
    await page.locator('.theme').tap();
    await page.waitForTimeout(900);
    const themeAfter = await look('.theme');
    check(themeAfter === JSON.stringify(['rgba(0, 0, 0, 0)', JSON.parse(themeAfter)[1], 'none', 'none', JSON.parse(theme)[4]]), `theme switch has no frame after a tap (${theme} -> ${themeAfter})`);
    await page.locator('.theme').tap();
    await page.waitForTimeout(900);
    const search = "input[type='search']";
    await page.goto(`${base}/products`);
    await page.locator(search).first().waitFor();
    const before = await look(search);
    await page.locator(search).first().focus();
    await page.waitForTimeout(100);
    const after = await look(search);
    check(before === after, `${search} does not change its frame on focus (${before} -> ${after})`);
    await page.goto(`${base}/products`);
    await page.locator('table').waitFor();
    const finger = await ctx.newCDPSession(page);
    const row = await page.locator('table tbody tr').first().boundingBox();
    const rowBefore = await look('table tbody tr');
    if (row) {
      await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: row.x + row.width * 0.7, y: row.y + row.height * 0.7 }] });
      await page.waitForTimeout(150);
      check((await look('table tbody tr')) === rowBefore, 'a touched card is not highlighted');
      await finger.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    }
    const sticky = await page.evaluate(() => {
      // Every rule with :hover, :active or a focus look must be limited to a mouse.
      const bad: string[] = [];
      const walk = (rules: CSSRuleList, mouse: boolean) => {
        for (const r of Array.from(rules)) {
          if (r instanceof CSSMediaRule) walk(r.cssRules, mouse || /pointer: fine/.test(r.conditionText));
          else if (r instanceof CSSStyleRule && !mouse && /:(hover|active|focus)/.test(r.selectorText) && !/hint/.test(r.selectorText)) {
            const s = r.style;
            const changes = Array.from(s).filter((p) => !(p.startsWith('outline') && /none/.test(s.getPropertyValue('outline') || s.getPropertyValue('outline-style'))));
            if (changes.length > 0) bad.push(r.selectorText);
          }
        }
      };
      for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules, false);
      return bad;
    });
    check(sticky.length === 0, `no hover, active or focus styles on touch (${sticky.join(' | ')})`);
    await page.goto(`${base}/`);
    await page.locator('[data-plot="0"] canvas').first().waitFor({ timeout: 15_000 });
    const series = await page.evaluate(() => {
      const lib = (window as unknown as { echarts: { getInstanceByDom(el: Element): { getOption(): { series: { type: string; emphasis?: { disabled?: boolean }; selectedMode?: unknown }[] } } } }).echarts;
      return Array.from(document.querySelectorAll('[data-plot]')).flatMap((el) => lib.getInstanceByDom(el).getOption().series);
    });
    check(series.length >= 5 && series.every((s) => s.emphasis?.disabled === true && !s.selectedMode), `charts have no emphasis or selection frame on a tap (${series.length} series)`);
  });

  await step('«?» explanations on a phone', async () => {
    const popup = () =>
      page.evaluate(() => {
        const pop = document.querySelector<HTMLElement>('.hint-pop');
        const button = document.querySelector('.hint[aria-expanded="true"]')?.getBoundingClientRect();
        const nav = document.querySelector('.prk-tabbar')?.getBoundingClientRect();
        if (!pop || !button || !nav) return null;
        const p = pop.getBoundingClientRect();
        // Every line of the text lies within the window, none cut at a side.
        const range = document.createRange();
        range.selectNodeContents(pop);
        const cut = pop.scrollWidth > pop.clientWidth + 1 || Array.from(range.getClientRects()).some((l) => l.left < p.left || l.right > p.right + 0.5);
        const down = p.top >= button.bottom;
        return {
          left: p.left, right: innerWidth - p.right, top: p.top, aboveMenu: nav.top - p.bottom, width: p.width,
          // Next to its button: just under or over it, spanning it sideways.
          gap: down ? p.top - button.bottom : button.top - p.bottom,
          spans: p.left <= button.left && p.right >= button.right,
          // The side it grows to: past the button to the left or to the right.
          toLeft: button.left - p.left > p.right - button.right,
          buttonRight: button.right, buttonLeft: button.left, screen: innerWidth,
          cut, text: pop.textContent?.length ?? 0, count: document.querySelectorAll('.hint-pop').length,
          onTop: pop.contains(document.elementFromPoint(p.left + p.width / 2, p.top + p.height / 2)),
        };
      });
    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: width === 360 ? 640 : 844 });
      for (const path of SCREENS) {
        await page.goto(`${base}${path}`);
        await page.locator('h1').first().waitFor();
        const layouts = path === '/' ? LAYOUTS : [null];
        let seen = 0;
        let leftwards = 0;
        let upwards = 0;
        const bad: string[] = [];
        for (const layout of layouts) {
          if (layout) await pickLayout(page, layout, true);
          const buttons = page.locator('.hint');
          for (let i = 0; i < (await buttons.count()); i++) {
            const b = buttons.nth(i);
            // In turn in the middle of the screen and at its bottom, next to the menu.
            await b.evaluate((e, low) => {
              e.scrollIntoView({ block: low ? 'end' : 'center' });
              if (low) document.querySelector('.shell-main')?.scrollBy(0, 90);
            }, i % 2 === 1);
            await page.waitForTimeout(80);
            await b.tap();
            await page.locator('.hint-pop').waitFor();
            const r = await popup();
            // The side it should take: right when it fits there, else left, else the roomier one.
            const side = (v: NonNullable<typeof r>): boolean => {
              const roomRight = v.screen - 12 - (v.buttonLeft - 8);
              const roomLeft = v.buttonRight + 8 - 12;
              if (roomRight >= v.width) return Math.abs(v.left - Math.max(12, v.buttonLeft - 8)) <= 1;
              if (roomLeft >= v.width) return Math.abs(v.left + v.width - Math.min(v.screen - 12, v.buttonRight + 8)) <= 1;
              return Math.abs(roomRight >= roomLeft ? v.right - 12 : v.left - 12) <= 1;
            };
            const ok =
              r !== null && r.left >= 11.5 && r.right >= 11.5 && r.top >= 11.5 && r.aboveMenu >= 11.5 && r.width <= 280.5 && Math.abs(r.gap - 6) <= 1 && r.spans && !r.cut && r.text > 20 && r.count === 1 && r.onTop &&
              side(r);
            if (!ok) bad.push(`${layout ?? ''} #${i} ${JSON.stringify(r)}`);
            if (r?.toLeft) leftwards += 1;
            if (r && (await page.evaluate(() => (document.querySelector('.hint-pop')?.getBoundingClientRect().bottom ?? 0) <= (document.querySelector('.hint[aria-expanded="true"]')?.getBoundingClientRect().top ?? 0)))) upwards += 1;
            seen += 1;
            await b.tap();
            await page.locator('.hint-pop').waitFor({ state: 'detached' });
          }
        }
        if (path === '/' || seen > 0) {
          check(seen >= (path === '/' ? 20 : 1) && bad.length === 0, `${width}px ${path}: all ${seen} «?» open a window next to them, 12px inside the screen, nothing cut${bad.length ? ` (${bad.slice(0, 3).join(' ; ')})` : ''}`);
          // A screen with only a title «?» has no place that forces the window to turn.
          if (seen >= 10) check(leftwards > 0 && upwards > 0, `${width}px ${path}: windows turn left (${leftwards}) and up (${upwards}) where there is no room`);
        }
      }
    }
    await page.setViewportSize(PHONE.viewport);
    await page.goto(`${base}/`);
    const first = page.locator('.hint').first();
    await first.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await first.tap();
    await page.locator('.hint-pop').waitFor();
    await page.screenshot({ path: join(outDir, 'phone-hint.png') });
    const url = page.url();
    await page.touchscreen.tap(200, 30);
    await page.waitForTimeout(200);
    check((await page.locator('.hint-pop').count()) === 0 && page.url() === url, 'a tap elsewhere closes the window');
    await first.tap();
    await page.locator('.hint-pop').waitFor();
    await page.evaluate(() => document.querySelector('.shell-main')?.scrollBy(0, 40));
    await page.waitForTimeout(200);
    check((await page.locator('.hint-pop').count()) === 0, 'scrolling the page closes the window');
  });

  await step('a finger along a chart', async () => {
    const cdp = await ctx.newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x = 0, y = 0) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const ticks = () => page.evaluate(() => (window as unknown as { __tg: { ticks: number } }).__tg.ticks);
    const sideways = () =>
      page.evaluate(() => [window.scrollX, document.documentElement.scrollLeft, document.querySelector('.shell-main')?.scrollLeft ?? -1].join(','));
    /** Drags from 25% to 85% of the width; returns the readouts seen on the way. */
    const drag = async (target: string, readout: () => Promise<string>) => {
      const el = page.locator(target).first();
      await el.evaluate((e) => e.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(300);
      const box = await el.boundingBox();
      if (!box) throw new Error(`no box of ${target}`);
      const y = box.y + box.height * 0.4;
      const top = await scrollerTop(page);
      const before = await ticks();
      const seen: string[] = [];
      await touch('touchStart', box.x + box.width * 0.25, y);
      for (let i = 1; i <= 16; i++) {
        // A little vertical drift of a real finger.
        await touch('touchMove', box.x + box.width * (0.25 + (0.6 * i) / 16), y + i * 2);
        await page.waitForTimeout(60);
        // The readout of a move shows on the next rendered frame (React commit, ECharts tooltip),
        // and headless Chromium here draws ~10–14 frames/s even on about:blank: a fixed 60 ms
        // often read the day before and counted fewer days than ticks.
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null)))));
        const text = await readout();
        if (text && seen.at(-1) !== text) seen.push(text);
      }
      await touch('touchEnd');
      await page.waitForTimeout(700);
      return { seen, ticks: (await ticks()) - before, last: await readout(), moved: (await scrollerTop(page)) - top, side: await sideways(), box };
    };
    await page.goto(`${base}/`);
    await page.locator('[data-plot="2"] canvas').first().waitFor({ timeout: 15_000 });
    for (const n of [0, 1, 2]) {
      const tip = () =>
        page.evaluate((i) => {
          const t = document.querySelector<HTMLElement>(`[data-plot="${i}"] .chart-tip`);
          if (!t || getComputedStyle(t).visibility === 'hidden' || getComputedStyle(t).display === 'none' || getComputedStyle(t).opacity === '0') return '';
          return t.querySelector('.tip-title')?.textContent ?? '';
        }, n);
      const r = await drag(`[data-plot="${n}"]`, tip);
      check(r.seen.length >= 8, `summary chart ${n}: the day follows the finger (${r.seen.length} days: ${r.seen.slice(0, 3).join(', ')}…)`);
      check(r.ticks === r.seen.length, `summary chart ${n}: one tick per new day (${r.ticks} ticks, ${r.seen.length} days)`);
      check(r.last !== '' && r.last === r.seen.at(-1), `summary chart ${n}: the last day stays after the finger is lifted (${r.last})`);
      check(r.moved === 0 && r.side === '0,0,0', `summary chart ${n}: the page does not move while scrubbing (${r.moved}px, ${r.side})`);
    }
    // A gesture that starts vertical is the page's scroll.
    const plot = page.locator('[data-plot="0"]');
    await plot.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    const box = await plot.boundingBox();
    if (box) {
      const x = box.x + box.width * 0.5;
      const y = box.y + box.height * 0.6;
      const top = await scrollerTop(page);
      const before = await ticks();
      await touch('touchStart', x, y);
      for (let i = 1; i <= 12; i++) {
        await touch('touchMove', x + i, y - i * 18);
        await page.waitForTimeout(30);
      }
      await touch('touchEnd');
      await page.waitForTimeout(700);
      const moved = (await scrollerTop(page)) - top;
      check(moved > 80 && (await ticks()) === before, `a vertical swipe on a chart scrolls the page (${moved}px) without ticks`);
    }
    // A drag on the zoom slider under the plot reads no days.
    await plot.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    const low = await plot.boundingBox();
    if (low) {
      const before = await ticks();
      const y = low.y + low.height - 28;
      await touch('touchStart', low.x + low.width * 0.8, y);
      for (let i = 1; i <= 8; i++) {
        await touch('touchMove', low.x + low.width * (0.8 - i * 0.05), y);
        await page.waitForTimeout(50);
      }
      await touch('touchEnd');
      check((await ticks()) === before, `a drag on the zoom slider gives no ticks (${(await ticks()) - before})`);
      await page.reload();
      await page.locator('[data-plot="0"] canvas').first().waitFor({ timeout: 15_000 });
    }
    // The zoom: the slider stays, one finger on the plot does not pan the window.
    const zoom = await page.evaluate(() => {
      const lib = (window as unknown as { echarts: { getInstanceByDom(el: Element): { getOption(): { dataZoom: { type: string; show?: boolean; moveOnMouseMove?: boolean; start: number; end: number }[] } } } }).echarts;
      const el = document.querySelector('[data-plot="0"]');
      return el ? lib.getInstanceByDom(el).getOption().dataZoom : [];
    });
    check(zoom[0]?.moveOnMouseMove === false && zoom[1]?.show !== false && zoom[0].start === 0 && zoom[0].end === 100, `zoom: slider kept, a finger on the plot does not move the window (${JSON.stringify(zoom.map((z) => [z.type, z.show]))})`);
    for (const [path, name] of [['/products/1', 'product chart (lines)']] as const) {
      await page.goto(`${base}${path}`);
      await page.locator('.chart').first().waitFor();
      await page.waitForTimeout(500);
      const r = await drag('.chart', async () => (await page.locator('.scrub-readout').first().innerText()).trim());
      check(r.seen.length >= 4 && r.ticks === r.seen.length, `${name}: the day follows the finger with a tick each (${r.seen.length} days, ${r.ticks} ticks)`);
      check(r.last === r.seen.at(-1) && (await page.locator('.scrub-mark.on').count()) >= 1, `${name}: crosshair and the last day stay (${r.last})`);
      check(r.moved === 0 && r.side === '0,0,0', `${name}: the page does not move while scrubbing (${r.moved}px)`);
    }
    // The ECharts plots of «Реклама» and of a campaign.
    for (const [path, id] of [['/ads?period=30d', 'spend'], ['/ads/wb/c1?period=30d', 'drr']] as const) {
      await page.goto(`${base}${path}`);
      await page.locator(`[data-ad-plot="${id}"] canvas`).first().waitFor({ timeout: 15_000 });
      await page.waitForTimeout(300);
      const tip = () =>
        page.evaluate((plot) => {
          const t = document.querySelector<HTMLElement>(`[data-ad-plot="${plot}"] .chart-tip`);
          if (!t || getComputedStyle(t).visibility === 'hidden' || getComputedStyle(t).display === 'none' || getComputedStyle(t).opacity === '0') return '';
          return t.querySelector('.tip-title')?.textContent ?? '';
        }, id);
      const r = await drag(`[data-ad-plot="${id}"]`, tip);
      check(r.seen.length >= 8 && r.ticks === r.seen.length, `${path}: the day follows the finger with a tick each (${r.seen.length} days, ${r.ticks} ticks)`);
      check(r.moved === 0 && r.side === '0,0,0', `${path}: the page does not move while scrubbing (${r.moved}px)`);
    }
    // A browser without Telegram: navigator.vibrate(5) for a new day.
    const plain = await browser.newContext(PHONE);
    await stubExternal(plain, '');
    const p = await plain.newPage();
    await p.addInitScript(() => {
      const w = window as unknown as { __buzz: unknown[] };
      w.__buzz = [];
      Object.defineProperty(navigator, 'vibrate', { configurable: true, value: (x: unknown) => w.__buzz.push(x) > 0 });
    });
    await signIn(p);
    await p.goto(`${base}/products/1`);
    await p.locator('.chart').first().waitFor();
    await p.locator('.chart').first().evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await p.waitForTimeout(500);
    const b = await p.locator('.chart').first().boundingBox();
    const c2 = await plain.newCDPSession(p);
    if (b) {
      const y = b.y + b.height / 2;
      await c2.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: b.x + b.width * 0.3, y }] });
      for (let i = 1; i <= 8; i++) {
        await c2.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: b.x + b.width * (0.3 + i * 0.07), y }] });
        await p.waitForTimeout(60);
      }
      await c2.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    const buzz = await p.evaluate(() => (window as unknown as { __buzz: unknown[] }).__buzz);
    check(buzz.length >= 3 && buzz.every((x) => x === 5), `browser: vibrate(5) for each new day (${JSON.stringify(buzz)})`);
    await plain.close();
  });

  await step('summary switches are iOS-compact, the layout is in a menu', async () => {
    await page.goto(`${base}/`);
    await page.locator('.v3-summary .toolbar .seg').first().waitFor();
    const f = await page.evaluate(() => {
      const segs = Array.from(document.querySelectorAll('.v3-summary .toolbar .seg'), (e) => e.getBoundingClientRect());
      const item = document.querySelector<HTMLElement>('.v3-summary .toolbar .seg button');
      const b = item?.getBoundingClientRect();
      // The finger's area: a point 6px above and below the pill still hits the button.
      const hit = (y: number): boolean => (b ? item?.contains(document.elementFromPoint(b.left + b.width / 2, y)) === true : false);
      return {
        heights: segs.map((r) => r.height),
        tops: segs.map((r) => Math.round(r.top)),
        font: item ? getComputedStyle(item).fontSize : '',
        hitAbove: b ? hit(b.top - 6) : false,
        hitBelow: b ? hit(b.bottom + 6) : false,
        oldPicker: document.querySelector('.layout-picker') !== null,
        text: document.querySelector('.v3-summary .toolbar')?.textContent ?? '',
      };
    });
    check(f.heights.length === 2 && f.heights.every((x) => x <= 32.5), `period and marketplace switches are 32px high (${f.heights.join(', ')})`);
    check(f.font === '13px', `switch text is 13px (${f.font})`);
    check(new Set(f.tops).size === 1, `period and marketplace share one row at 390px (${f.tops.join(', ')})`);
    check(f.hitAbove && f.hitBelow, 'a tap 6px above or below a switch still picks it (44px for the finger)');
    check(!f.oldPicker && !f.text.includes('Раскладка') && !f.text.includes('Bento'), 'no «Раскладка» row at the top');
    const icon = page.getByRole('button', { name: 'Раскладка', exact: true });
    const size = await icon.boundingBox();
    check(size !== null && size.height <= 32.5 && size.width <= 32.5, `the layout icon is a small button (${JSON.stringify(size)})`);
    await icon.tap();
    const items = await page.getByRole('menuitemradio').allInnerTexts();
    check(items.join('|') === 'Плитки|Сетка|WB vs Ozon', `the menu offers «Плитки», «Сетка», «WB vs Ozon» (${items.join(', ')})`);
    await page.getByRole('menuitemradio', { name: 'Сетка', exact: true }).tap();
    check(await page.locator('.summary.v2').isVisible(), 'a menu item switches the layout and closes the menu');
    check((await page.locator('.layout-pop').count()) === 0, 'the menu is closed after the choice');
  });

  await step('ads dashboard, articles and product links', async () => {
    await page.goto(`${base}/ads`);
    await page.locator('[data-ad-plot="orders"] canvas').first().waitFor({ timeout: 15_000 });
    check((await page.locator('[data-ad-plot] canvas').count()) >= 5, 'five ads plots drawn');
    const keys = await page.locator('.ads-metrics [data-metric]').evaluateAll((els) => els.map((e) => e.getAttribute('data-metric')));
    check(['spend', 'drr', 'views', 'clicks', 'ctr', 'cpc', 'cpm', 'orders', 'add_to_cart', 'cr'].every((k) => keys.includes(k)), `KPI tiles (${keys.join(', ')})`);
    check((await page.locator('[data-ranking="campaigns"] li a[href^="/ads/"]').count()) > 0, 'campaign ranking leads to the cards');
    await page.goto(`${base}/products`);
    const chip = page.locator('.product-actions button').first();
    await chip.click();
    await page.locator('.toast', { hasText: 'Скопировано' }).waitFor({ timeout: 3_000 });
    check(new URL(page.url()).pathname === '/products', 'a tap on an article copies it («Скопировано») and does not open the card');
    const links = await page.locator('.product-actions a').evaluateAll((els) => els.map((e) => e.getAttribute('href') ?? ''));
    check(links.length > 0 && links.every((h) => /^https:\/\/www\.(wildberries\.ru\/catalog\/\d+\/detail\.aspx|ozon\.ru\/product\/\d+\/)$/.test(h)), `public product links (${links.slice(0, 2).join(' ')})`);
  });

  await step('readable text and the logo', async () => {
    for (const dark of [false, true]) {
      const theme = dark ? 'dark' : 'light';
      await page.evaluate((t) => localStorage.setItem('mpdash-theme', t), theme);
      const bad: string[] = [];
      for (const path of [...SCREENS, '/ui-login']) {
        const anon = path === '/ui-login';
        const c = anon ? await browser.newContext({ ...PHONE, colorScheme: theme }) : null;
        if (c) await stubExternal(c);
        const p = c ? await c.newPage() : page;
        await p.goto(`${base}${anon ? '/login' : path}`);
        await p.locator('h1').first().waitFor();
        if (path === '/') await p.locator('[data-plot="0"] canvas').first().waitFor({ timeout: 15_000 });
        const a = await p.evaluate(auditText);
        bad.push(...a.contrast.map((x) => `${path} contrast ${x}`), ...a.spacing.map((x) => `${path} spacing ${x}`));
        // The logo of brand.json is an image: it is loaded and drawn in its full size.
        const logo = await p.evaluate(() => {
          const mark = document.querySelector<HTMLImageElement>('img.logo-mark');
          return mark !== null && mark.complete && mark.naturalWidth >= 2 * mark.width ? mark.getBoundingClientRect().width : 0;
        });
        if (path === '/' || anon) check(logo === (anon ? 56 : 28), `[${theme}] ${anon ? '/login' : path}: the logo is shown (${logo}px)`);
        if (path === '/products' || path === '/products/1') await p.screenshot({ path: join(outDir, `phone-${path.replaceAll('/', '-').slice(1)}-${theme}.png`) });
        if (c) await c.close();
      }
      check(bad.length === 0, `[${theme}] all text meets WCAG AA and is not squeezed${bad.length ? `: ${[...new Set(bad)].slice(0, 12).join(' ; ')}` : ''}`);
    }
    await page.evaluate(() => localStorage.removeItem('mpdash-theme'));
  });

  check(cspErrors.length === 0, `phone cabinet: no CSP violations${cspErrors.length ? `: ${cspErrors[0]}` : ''}`);
  await ctx.close();

  await step('desktop keyboard focus', async () => {
    const desk = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ru-RU' });
    // A normal browser: Telegram's script finds no Mini App.
    await stubExternal(desk, '');
    const p = await desk.newPage();
    await signIn(p);
    const outline = () => p.evaluate(() => (document.activeElement ? getComputedStyle(document.activeElement).outlineStyle : ''));
    await p.locator('.shell-aside a', { hasText: 'Товары' }).click();
    await p.waitForURL(`${base}/products`);
    await p.locator('table tbody tr').first().waitFor();
    const desktop = await p.evaluate(() => {
      const d = (s: string) => getComputedStyle(document.querySelector(s) ?? document.body).display;
      return [d('.table-wrap thead'), d('.table-wrap tbody tr'), d('.table-wrap td.rest'), d('.f-sort')].join(',');
    });
    check(desktop === 'table-header-group,table-row,table-cell,none', `desktop keeps the table (${desktop})`);
    check((await outline()) === 'none', 'desktop: no frame after a mouse click');
    await p.keyboard.press('Tab');
    check((await outline()) === 'solid', 'desktop: the keyboard focus is visible');
    // «?» on a desktop: a window that never comes closer than 12px to an edge.
    for (const [width, height] of [[801, 600], [1440, 900], [1000, 420]] as const) {
      await p.setViewportSize({ width, height });
      await p.goto(`${base}/`);
      await p.locator('.hint').first().waitFor();
      let seen = 0;
      const bad: string[] = [];
      for (const layout of LAYOUTS) {
        await pickLayout(p, layout, false);
        const buttons = p.locator('.hint');
        for (let i = 0; i < (await buttons.count()); i++) {
          await buttons.nth(i).evaluate((e, end) => e.scrollIntoView({ block: end ? 'end' : 'center' }), i % 2 === 0);
          await p.waitForTimeout(50);
          await buttons.nth(i).hover();
          await p.locator('.hint-pop').waitFor();
          const r = await p.locator('.hint-pop').evaluate((e) => {
            const b = e.getBoundingClientRect();
            return { l: b.left, t: b.top, r: document.documentElement.clientWidth - b.right, b: innerHeight - b.bottom, cut: e.scrollWidth > e.clientWidth + 1, n: document.querySelectorAll('.hint-pop').length };
          });
          if (r.l < 11.5 || r.t < 11.5 || r.r < 11.5 || r.b < 11.5 || r.cut || r.n !== 1) bad.push(`${layout} #${i} ${JSON.stringify(r)}`);
          seen += 1;
          await p.mouse.move(1, 1);
          await p.locator('.hint-pop').waitFor({ state: 'detached' });
        }
      }
      check(seen >= 20 && bad.length === 0, `desktop ${width}x${height}: all ${seen} «?» windows stay 12px inside the screen${bad.length ? ` (${bad.slice(0, 3).join(' ; ')})` : ''}`);
    }
    await p.locator('.hint').first().focus();
    await p.keyboard.press('Shift+Tab');
    await p.keyboard.press('Tab');
    await p.locator('.hint-pop').waitFor();
    await p.keyboard.press('Escape');
    check((await p.locator('.hint-pop').count()) === 0, 'desktop: the keyboard opens the popover, Escape closes it');
    // Tab onto a «?» below the screen: the browser scrolls to it, and the window must outlive
    // that scroll. Two frames deliver every pending scroll event.
    const frames = () => p.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const far = p.locator('.hint').last();
    await far.focus();
    await p.keyboard.press('Shift+Tab');
    // The «?» before it may open its window: let it open and close it, then scroll away.
    await frames();
    await p.keyboard.press('Escape');
    await p.locator('.hint-pop').waitFor({ state: 'detached' });
    await p.evaluate(() => window.scrollTo(0, 0));
    await frames();
    const hidden = await far.evaluate((e) => e.getBoundingClientRect().top >= innerHeight);
    await p.keyboard.press('Tab');
    await frames();
    const focused = await far.evaluate((e) => e === document.activeElement);
    const open = await p.locator('.hint-pop').count();
    check(hidden && focused && open === 1, `desktop: Tab onto a «?» below the screen scrolls to it and its window stays (below ${hidden}, focused ${focused}, windows ${open})`);
    await desk.close();
  });
}
