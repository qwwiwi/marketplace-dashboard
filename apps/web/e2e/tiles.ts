// e2e of the tiles on narrow phones: no text is wider than its tile, whatever the value is – a sum or
// «неполные данные». The 90 days of the fixture are longer than its data, so the tiles that depend
// on the financial report say it. Part of e2e/run.ts.
import type { Browser, Page } from '@playwright/test';

type Check = (ok: boolean, what: string) => void;

export const TILE_WIDTHS = [320, 360, 390] as const;
const PATHS = ['/products/3?period=90d', '/?period=90d'];

/** Every tile whose text sticks out of its inner box, with the overhang in px; runs in the page. */
export function wideTexts(): { tiles: number; partial: number; wide: string[] } {
  const wide: string[] = [];
  let partial = 0;
  const tiles = document.querySelectorAll<HTMLElement>('.tile, .metric.card, .market .row, .kv-row, .funnel > div');
  for (const tile of tiles) {
    if (tile.getClientRects().length === 0) continue;
    if (tile.innerText.includes('неполные данные')) partial += 1;
    const box = tile.getBoundingClientRect();
    const css = getComputedStyle(tile);
    const right = box.right - Number.parseFloat(css.paddingRight) - Number.parseFloat(css.borderRightWidth);
    const texts = document.createTreeWalker(tile, NodeFilter.SHOW_TEXT);
    for (let n = texts.nextNode(); n; n = texts.nextNode()) {
      if (!n.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const over = Math.max(0, ...Array.from(range.getClientRects(), (r) => r.right - right));
      if (over > 0.5) wide.push(`«${n.textContent.trim()}» +${over.toFixed(1)}px`);
    }
  }
  return { tiles: tiles.length, partial, wide };
}

export async function checkTiles(browser: Browser, base: string, signIn: (page: Page) => Promise<void>, check: Check): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    const ctx = await browser.newContext({ viewport: { width: TILE_WIDTHS[0], height: 740 }, isMobile: true, hasTouch: true, colorScheme: theme, locale: 'ru-RU' });
    const page = await ctx.newPage();
    await signIn(page);
    for (const path of PATHS) {
      for (const width of TILE_WIDTHS) {
        await page.setViewportSize({ width, height: 740 });
        await page.goto(`${base}${path}`);
        // The placeholder has tiles of its own; the page replaces it when its data is there.
        await page.locator('.skeleton-page').waitFor({ state: 'detached' });
        await page.locator('.tile, .metric.card').first().waitFor();
        const got = await page.evaluate(wideTexts);
        check(got.partial > 0 && got.wide.length === 0, `[tiles ${width} ${theme}] ${path}: no text is wider than its tile (${got.tiles} tiles, ${got.partial} «неполные данные»${got.wide.length ? `; ${got.wide.join(', ')}` : ''})`);
      }
    }
    await ctx.close();
  }
}
