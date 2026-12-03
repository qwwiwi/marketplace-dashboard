// e2e of the filters of «Товары»: the look of the controls
// on a phone and that every one of them still writes the same URL parameters. Part of
// e2e/mobile-ui.ts.
import { join } from 'node:path';

import type { Page } from '@playwright/test';

import { addDays, mskDate } from '@mpdash/queries';

type Check = (ok: boolean, what: string) => void;

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const dmy = (d: string): string => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;

export async function checkProductFilters(page: Page, base: string, check: Check, outDir: string): Promise<void> {
  const query = (): string => new URL(page.url()).search;
  /** Waits for the address to carry exactly these parameters (any order). */
  const expect = async (want: Record<string, string>, what: string): Promise<void> => {
    const norm = (p: URLSearchParams): string => [...p].map(([k, v]) => `${k}=${v}`).sort().join('&');
    const wanted = norm(new URLSearchParams(want));
    await page.waitForURL((u) => u.pathname === '/products' && norm(u.searchParams) === wanted).catch(() => {});
    check(norm(new URL(page.url()).searchParams) === wanted, `products filters: ${what} (${query() || 'no parameters'})`);
    // The new screen has arrived: its controls answer to the new address.
    await page.waitForTimeout(400);
  };
  const period = page.getByRole('group', { name: 'Период' });
  const dialog = page.getByRole('dialog', { name: 'Фильтры' });
  const apply = async (): Promise<void> => {
    await dialog.getByRole('button', { name: 'Показать' }).click();
    await dialog.waitFor({ state: 'detached' });
  };

  await page.goto(`${base}/products`);
  await page.locator('table tbody tr').first().waitFor();

  // The look: one segmented period, the marketplace inside the search bar, sorting
  // behind an icon, no date fields on the screen.
  const look = await page.evaluate(() => {
    const box = (s: string) => Array.from(document.querySelectorAll(s), (e) => e.getBoundingClientRect());
    const seg = box('.f .seg.wide > *');
    const group = box('.f-group')[0];
    const sort = box('.f-sort')[0];
    return {
      segments: seg.length,
      segTops: new Set(seg.map((r) => Math.round(r.top))).size,
      segHeights: seg.map((r) => Math.round(r.height)),
      group: group ? [Math.round(group.height), Math.round(group.top)] : [],
      sort: sort ? [Math.round(sort.width), Math.round(sort.height), Math.round(sort.top)] : [],
      select: document.querySelector('.f-group .f-select select') !== null,
      dates: document.querySelectorAll("input[type='date']").length,
      fonts: Array.from(document.querySelectorAll('.f input:not([type=hidden]), .f select'), (e) => getComputedStyle(e).fontSize),
      cardTop: Math.round(box('table tbody tr')[0]?.top ?? 9999),
    };
  });
  check(look.segments === 4 && look.segTops === 1 && look.segHeights.every((h) => h === 36), `period is one row of four segments, 36px (${JSON.stringify(look.segHeights)})`);
  check(look.select && look.group[0] === 44 && look.sort[0] === 44 && look.sort[1] === 44 && look.group[1] === look.sort[2], `marketplace and search in one 44px bar next to the 44px sort button (${JSON.stringify([look.group, look.sort])})`);
  check(look.dates === 0, `no date fields on the screen (${look.dates})`);
  check(look.fonts.length === 2 && look.fonts.every((x) => x === '16px'), `fields keep 16px, no zoom on iOS (${look.fonts.join(', ')})`);

  // Period segments.
  await period.getByRole('link', { name: 'Неделя' }).click();
  await expect({ period: 'week' }, 'period «Неделя»');
  await period.getByRole('link', { name: '90 дней' }).click();
  await expect({ period: '90d' }, 'period «90 дней»');
  await period.getByRole('link', { name: '30 дней' }).click();
  await expect({}, 'period «30 дней» is the default');

  // Marketplace inside the search bar.
  const market = page.getByRole('combobox', { name: 'Маркетплейс' });
  await market.selectOption('wb');
  await expect({ marketplace: 'wb' }, 'marketplace WB');
  await market.selectOption('ozon');
  await expect({ marketplace: 'ozon' }, 'marketplace Ozon');
  await market.selectOption('all');
  await expect({}, 'marketplace «Все»');

  // Comparison chip next to the title.
  const compare = page.getByRole('button', { name: 'Сравнение' });
  check((await compare.getAttribute('aria-pressed')) === 'true', 'comparison is on by default');
  await compare.click();
  await expect({ compare: 'false' }, 'comparison off');
  check((await compare.getAttribute('aria-pressed')) === 'false' && (await page.locator('.data-note', { hasText: 'без сравнения' }).count()) === 0, 'no comparison notes without comparison');
  await compare.click();
  await expect({}, 'comparison on');

  // Search: the keyboard's «search» key sends the form, the other filters stay.
  await market.selectOption('wb');
  await expect({ marketplace: 'wb' }, 'marketplace WB before the search');
  const search = page.getByRole('searchbox', { name: 'Поиск' });
  await search.fill('Ложка');
  await search.press('Enter');
  await expect({ marketplace: 'wb', q: 'Ложка' }, 'search keeps the marketplace');
  check((await page.locator('table tbody tr').count()) === 1, 'search finds the one product');

  // Sorting behind the icon: a sheet with all 16 fields and the direction.
  await page.getByRole('button', { name: /^Сортировка:/ }).click();
  await dialog.waitFor();
  const fields = dialog.getByRole('radiogroup', { name: 'Поле сортировки' });
  check((await fields.getByRole('radio').count()) === 16, 'all 16 sort fields in the sheet');
  await fields.getByRole('radio', { name: 'Маржа', exact: true }).click();
  await apply();
  await expect({ marketplace: 'wb', q: 'Ложка', sort: 'margin' }, 'sort by «Маржа», descending');
  await page.getByRole('button', { name: 'Сортировка: Маржа, по убыванию' }).click();
  await dialog.getByRole('button', { name: 'По убыванию' }).click();
  await apply();
  await expect({ marketplace: 'wb', q: 'Ложка', sort: 'margin', order: 'asc' }, 'direction turned');

  // The period link and the search «Сбросить» keep the old semantics.
  await period.getByRole('link', { name: 'Неделя' }).click();
  await expect({ period: 'week', marketplace: 'wb', q: 'Ложка', sort: 'margin', order: 'asc' }, 'a period keeps search and sorting');
  await page.getByRole('link', { name: 'Сбросить' }).click();
  await expect({ period: 'week', marketplace: 'wb' }, '«Сбросить» drops the search and the sorting');
  check((await search.inputValue()) === '', 'the search field is empty after «Сбросить»');

  // Closing the sheet changes nothing.
  await page.getByRole('button', { name: /^Сортировка:/ }).click();
  await fields.getByRole('radio', { name: 'ДРР', exact: true }).click();
  await dialog.getByRole('button', { name: 'Закрыть' }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.waitForTimeout(500);
  await expect({ period: 'week', marketplace: 'wb' }, 'a closed sheet changes nothing');

  // Own dates: the «Даты» segment opens the sheet with the wheel on the shown period.
  const yesterday = addDays(mskDate(new Date()), -1);
  const weekFrom = addDays(yesterday, -6);
  await period.getByRole('button', { name: 'Даты' }).click();
  await dialog.waitFor();
  check(
    (await dialog.getByRole('button', { name: `с ${dmy(weekFrom)}` }).count()) === 1 && (await dialog.getByRole('button', { name: `по ${dmy(yesterday)}` }).count()) === 1,
    'the dates start from the shown period',
  );
  /** What stands under the band of each column; «!» marks a row that is not the chosen one. */
  const underBand = (): Promise<string[]> =>
    dialog.getByRole('listbox').evaluateAll((lists) =>
      lists.map((list) => {
        const box = list.getBoundingClientRect();
        const middle = box.top + box.height / 2;
        const row = Array.from(list.querySelectorAll('li')).find((li) => li.getBoundingClientRect().top < middle && li.getBoundingClientRect().bottom > middle);
        return `${row?.textContent ?? '?'}${row?.getAttribute('aria-selected') === 'true' ? '' : '!'}`;
      }),
    );
  await page.waitForTimeout(400);
  const opened = await underBand();
  const shownFrom = [String(Number(weekFrom.slice(8, 10))), MONTHS[Number(weekFrom.slice(5, 7)) - 1], weekFrom.slice(0, 4)];
  check(JSON.stringify(opened) === JSON.stringify(shownFrom), `the wheel opens on the date «с» (${opened.join(' ')} = ${shownFrom.join(' ')})`);
  /** Picks a date on the wheel of the chosen bound: year, month, day. */
  const pick = async (d: string): Promise<void> => {
    for (const [column, name] of [['Год', d.slice(0, 4)], ['Месяц', MONTHS[Number(d.slice(5, 7)) - 1] ?? ''], ['День', String(Number(d.slice(8, 10)))]] as const) {
      const list = dialog.getByRole('listbox', { name: column });
      await list.getByRole('option', { name, exact: true }).click();
      await list.locator('[aria-selected="true"]', { hasText: new RegExp(`^${name}$`) }).waitFor();
      await page.waitForTimeout(450);
    }
  };
  const from = addDays(yesterday, -40);
  const to = addDays(yesterday, -12);
  await pick(from);
  await dialog.getByRole('button', { name: /^по \d/ }).click();
  await pick(to);
  check(
    (await dialog.getByRole('button', { name: `с ${dmy(from)}` }).count()) === 1 && (await dialog.getByRole('button', { name: `по ${dmy(to)}` }).count()) === 1,
    `the wheel shows the picked dates (${dmy(from)} – ${dmy(to)})`,
  );
  await page.screenshot({ path: join(outDir, 'products-dates-sheet.png') });
  await apply();
  await expect({ period: 'custom', from, to, marketplace: 'wb' }, 'own dates');
  check((await period.getByRole('button', { name: 'Даты' }).getAttribute('aria-current')) === 'true', '«Даты» is the chosen segment');

  // A swipe of the wheel itself (no tap) moves the date too; a future date is not taken.
  await period.getByRole('button', { name: 'Даты' }).click();
  await dialog.getByRole('button', { name: /^по \d/ }).click();
  const days = dialog.getByRole('listbox', { name: 'День' });
  await days.evaluate((el) => el.scrollBy(0, -32));
  const before = addDays(to, -1).slice(0, 7) === to.slice(0, 7) ? addDays(to, -1) : to;
  await dialog.getByRole('button', { name: `по ${dmy(before)}` }).waitFor();
  check(true, `a scroll of the wheel picks the date (${dmy(before)})`);
  const nextYear = String(Number(mskDate(new Date()).slice(0, 4)) + 1);
  check((await dialog.getByRole('listbox', { name: 'Год' }).getByRole('option', { name: nextYear }).getAttribute('aria-disabled')) === 'true', 'next year cannot be chosen');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await expect({ period: 'custom', from, to, marketplace: 'wb' }, 'Escape changes nothing');

  // The sheet's own period and marketplace, and its «Сбросить».
  await page.getByRole('button', { name: /^Сортировка:/ }).click();
  await dialog.getByRole('button', { name: '90 дней' }).click();
  await dialog.getByRole('radio', { name: 'Ozon' }).click();
  await apply();
  await expect({ period: '90d', marketplace: 'ozon' }, 'period and marketplace from the sheet');
  await compare.click();
  await expect({ period: '90d', marketplace: 'ozon', compare: 'false' }, 'comparison off with other filters');
  await page.getByRole('button', { name: /^Сортировка:/ }).click();
  await dialog.getByRole('button', { name: 'Сбросить' }).click();
  await apply();
  await expect({ compare: 'false' }, '«Сбросить» of the sheet returns its filters to the defaults');

  // The chip is announced as a button: the space bar presses it too.
  await compare.focus();
  await page.keyboard.press('Space');
  await expect({}, 'the space bar turns the comparison on');

  // «Показать» without a change leaves the long list loading as it is scrolled.
  await page.goto(`${base}/products`);
  await page.locator('table tbody tr').first().waitFor();
  await page.waitForTimeout(400);
  const first = await page.locator('table tbody tr').count();
  await page.getByRole('button', { name: /^Сортировка:/ }).click();
  await apply();
  await page.evaluate(() => {
    const main = document.querySelector('.shell-main');
    if (main) main.scrollTop = main.scrollHeight;
  });
  await page.waitForFunction((n) => document.querySelectorAll('table tbody tr').length > n, first, { timeout: 5_000 }).catch(() => {});
  const more = await page.locator('table tbody tr').count();
  check(more > first, `the list still loads on scroll after «Показать» without a change (${first} -> ${more})`);

  // A step back of the browser under an open sheet closes it: its choices belong to the old list.
  await page.goto(`${base}/products`);
  await period.getByRole('link', { name: 'Неделя' }).click();
  await expect({ period: 'week' }, 'period «Неделя» before a step back');
  await page.getByRole('button', { name: /^Сортировка:/ }).click();
  await dialog.waitFor();
  await page.goBack();
  await expect({}, 'a step back under the sheet');
  await dialog.waitFor({ state: 'detached', timeout: 3_000 }).catch(() => {});
  check((await dialog.count()) === 0, 'a step back closes the sheet');
}
