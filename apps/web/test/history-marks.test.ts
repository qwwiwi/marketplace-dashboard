// Telegram's «back» on a card is a step of the browser's history: it never
// adds an entry, and no later «back» returns to the card it left.
import { describe, expect, it } from 'vitest';

import { backStep, markHistory, markOf, type TabHistory } from '../src/lib/history-marks.ts';

const ORIGIN = 'https://cabinet.test';

/** The history of a browser tab: entries, a position, back and forward. */
class Tab implements TabHistory {
  private entries: { state: unknown; url: string }[];
  private at = 0;

  constructor(first: string) {
    this.entries = [{ state: null, url: `${ORIGIN}${first}` }];
    markHistory(this, () => this.href);
  }

  get state(): unknown {
    return this.entries[this.at]?.state;
  }
  get href(): string {
    return this.entries[this.at]?.url ?? '';
  }
  get path(): string {
    return this.href.slice(ORIGIN.length);
  }
  get urls(): string[] {
    return this.entries.map((e) => e.url.slice(ORIGIN.length));
  }

  pushState(data: unknown, _unused: string, url?: string | URL | null): void {
    const next = { state: data, url: new URL(url ?? this.href, this.href).href };
    this.entries.splice(this.at + 1, this.entries.length, next);
    this.at += 1;
  }
  replaceState(data: unknown, _unused: string, url?: string | URL | null): void {
    this.entries[this.at] = { state: data, url: new URL(url ?? this.href, this.href).href };
  }
  go(n: number): void {
    expect(this.entries[this.at + n], `an entry ${n} away`).toBeDefined();
    this.at += n;
  }

  /** A step of the router: a link, a form, the redirect of a server action. */
  open(url: string): void {
    this.pushState({ __NA: true }, '', url);
  }
  /** Telegram's BackButton, as components/list-return.tsx runs it. */
  telegramBack(fallback = '/products'): void {
    const step = backStep(markOf(this.state), fallback);
    if (step.go !== 0) this.go(step.go);
    if (step.replace !== null) this.replaceState({ __NA: true }, '', step.replace);
  }
}

describe('Telegram back on a card', () => {
  it('product -> campaign -> back -> forward -> Telegram back: the product, then the list', () => {
    const tab = new Tab('/products?show=200');
    tab.open('/products/1');
    tab.open('/ads/wb/c1');
    tab.go(-1);
    tab.go(1);
    tab.telegramBack('/ads');
    expect(tab.path).toBe('/products/1');
    tab.telegramBack();
    expect(tab.path).toBe('/products?show=200');
  });

  it('from a card of a list: a step back, nothing pushed, the system back does not reopen the card', () => {
    const tab = new Tab('/status');
    tab.open('/products');
    tab.open('/products/1');
    tab.telegramBack();
    expect(tab.path).toBe('/products');
    expect(tab.urls).toEqual(['/status', '/products', '/products/1']);
    tab.go(-1);
    expect(tab.path).toBe('/status');
  });

  it('the same screen twice on the way is two screens', () => {
    const tab = new Tab('/ads/wb/c1');
    tab.open('/products/1');
    tab.open('/ads/wb/c1');
    tab.open('/products/1');
    for (const want of ['/ads/wb/c1', '/products/1', '/ads/wb/c1']) {
      tab.telegramBack();
      expect(tab.path).toBe(want);
    }
  });

  it('leaves a card with all its entries: other periods, the note after saving', () => {
    const tab = new Tab('/products');
    tab.open('/products/1');
    tab.open('/products/1?period=month');
    tab.open('/products/1?msg=cost_saved#manual');
    // The router rewrites the current entry (a refresh): the mark stays.
    tab.replaceState({ __NA: true }, '', '/products/1?msg=cost_saved#manual');
    tab.telegramBack();
    expect(tab.path).toBe('/products');
  });

  it('a card opened directly gives its lowest entry to the list', () => {
    const direct = new Tab('/products/1');
    direct.telegramBack('/products');
    expect(direct.urls).toEqual(['/products']);

    const changed = new Tab('/products/1');
    changed.open('/products/1?period=month');
    changed.open('/products/1?period=day');
    changed.telegramBack('/products?period=day');
    expect(changed.path).toBe('/products?period=day');
    expect(changed.urls[0]).toBe('/products?period=day');
  });

  it('a screen written over a card with entries of its own has them below it', () => {
    const tab = new Tab('/products/1');
    tab.open('/products/1?period=month');
    tab.replaceState(null, '', '/products/2');
    tab.telegramBack();
    expect(tab.path).toBe('/products/1');
  });

  it('keeps what the router stores, and reads an unmarked or foreign state as a first screen', () => {
    const tab = new Tab('/products');
    tab.open('/products/1');
    expect(tab.state).toEqual({ __NA: true, mpdashBack: { same: 0, prior: true } });
    for (const state of [null, undefined, 'x', {}, { mpdashBack: { same: -1, prior: true } }, { mpdashBack: { same: 0 } }]) {
      expect(markOf(state), JSON.stringify(state)).toEqual({ same: 0, prior: false });
    }
  });
});
