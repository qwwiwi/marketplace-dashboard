// The cabinet around the screens: the «Демо» label of an install with the demo seed, and the
// filters of the screens that must survive a change of the period.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { createElement } from 'react';
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';

import { demoSeedSql } from '../../../scripts/demo/sql.ts';
import { closeDb, seed, type TestDb, testDb } from './helpers.ts';

const h = vi.hoisted(() => ({ sql: null as unknown }));
vi.mock('../src/lib/db.ts', () => ({ db: () => h.sql }));
vi.mock('../src/lib/session.ts', () => ({ requireAllowed: async () => ({ kind: 'allowed', email: 'owner@test.invalid', role: 'owner' }) }));
vi.mock('../src/app/login/actions.ts', () => ({ signOut: async () => {} }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('notFound');
  },
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {}, refresh: () => {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

const { default: CabinetLayout } = await import('../src/app/(app)/layout.tsx');
const { invalidateScreenData } = await import('../src/lib/data.ts');

const LABEL = 'Демо: данные выдуманы';
const PAGE = 'page body';

/** The layout with everything streamed into it. */
async function cabinet(): Promise<string> {
  const stream = await renderToReadableStream(await CabinetLayout({ children: PAGE }), { onError: () => {} });
  await stream.allReady;
  return new Response(stream).text();
}

const within = <T>(ms: number, what: string, p: Promise<T>): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what}: still waiting after ${ms} ms`)), ms))]);

let db: TestDb;
beforeAll(() => {
  db = testDb();
});
beforeEach(() => invalidateScreenData());
afterAll(async () => {
  if (!db.skip) await seed(db.admin);
  await closeDb(db);
});

describe('«Демо» label: never in the way of the cabinet', () => {
  it('a failed query leaves the cabinet without the label', async () => {
    h.sql = () => Promise.reject(new Error('database is down'));
    const html = await cabinet();
    expect(html).toContain(PAGE);
    expect(html).not.toContain(LABEL);
  });

  it('a query that does not answer does not delay the shell', async () => {
    h.sql = () => new Promise(() => {});
    const layout = await within(2000, 'layout', CabinetLayout({ children: PAGE }));
    const abort = new AbortController();
    const stream = await within(2000, 'shell', renderToReadableStream(layout, { signal: abort.signal, onError: () => {} }));
    // The shell comes in several chunks; it never ends while the query hangs, so read up to the page.
    const reader = stream.getReader();
    const text = new TextDecoder();
    let shell = '';
    while (!shell.includes(PAGE)) {
      const { value, done } = await within(2000, 'shell chunk', reader.read());
      if (done) break;
      shell += text.decode(value, { stream: true });
    }
    abort.abort();
    await reader.cancel().catch(() => {});
    expect(shell).toContain('shell-header');
    expect(shell).toContain(PAGE);
    expect(shell).not.toContain(LABEL);
  });
});

describe.skipIf(inject('pg').skip)('«Демо» label by the data, read as mpdash_app (the role of web)', () => {
  /** psql as the superuser reading the script from stdin, as on an installation. */
  function load(sql: string): void {
    const bin = [process.env.PG_BIN, '/opt/homebrew/opt/postgresql@17/bin', '/usr/local/opt/postgresql@17/bin', '/usr/lib/postgresql/17/bin']
      .find((d) => d !== undefined && existsSync(join(d, 'psql')));
    if (!bin) throw new Error('psql not found (PG_BIN)');
    const pg = inject('pg');
    const r = spawnSync(join(bin, 'psql'), ['-X', '-q', '-h', pg.host, '-p', String(pg.port), '-U', 'supabase_admin', '-d', 'postgres'], {
      input: sql,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  }

  /** The cabinet over the data as it is now: the data was just replaced behind the screen cache. */
  async function fresh(): Promise<string> {
    h.sql = db.app;
    invalidateScreenData();
    return cabinet();
  }

  it('not shown with real accounts', async () => {
    await seed(db.admin);
    await db.admin`update core.account set external_id = '123456' where marketplace = 'ozon'`;
    expect(await fresh()).not.toContain(LABEL);
  });

  it('shown with the demo seed', { timeout: 60_000 }, async () => {
    // The demo seed fills only an empty database.
    const tables = await db.admin<{ name: string }[]>`select format('%I.%I', schemaname, tablename) as name from pg_tables
      where schemaname in ('core', 'mart') or (schemaname, tablename) in (('app', 'item'), ('app', 'item_cost'), ('ops', 'sync_run'))`;
    await db.admin.unsafe(`truncate ${tables.map((t) => t.name).join(', ')} restart identity cascade`);
    load(await demoSeedSql({ end: '2026-06-30', seed: 1 }));
    expect(await fresh()).toContain(LABEL);
  });
});

describe.skipIf(inject('pg').skip)('filters of the screens', () => {
  beforeAll(async () => {
    await seed(db.admin);
    h.sql = db.app;
  });

  /** Addresses of the period buttons and of «Сравнение» as they are on the page. */
  function periodLinks(html: string): URL[] {
    const periods = /role="group" aria-label="Период">(.*?)<\/div>/s.exec(html)?.[1] ?? '';
    const compare = /<a [^>]*aria-pressed="[^"]*"[^>]*>/.exec(html)?.[0] ?? '';
    return [...`${periods}${compare}`.matchAll(/href="([^"]*)"/g)].map((m) => new URL((m[1] ?? '').replaceAll('&amp;', '&'), 'http://cabinet.invalid'));
  }

  it('«Реклама»: the period and the comparison keep the status of the list', async () => {
    const { default: AdsPage } = await import('../src/app/(app)/ads/page.tsx');
    const html = renderToStaticMarkup(await AdsPage({ searchParams: Promise.resolve({ status: 'paused' }) }));
    const links = periodLinks(html);
    expect(links).toHaveLength(4);
    for (const url of links) expect(url.searchParams.get('status'), url.search).toBe('paused');
  });

  it('a campaign: the period and the comparison keep the account', async () => {
    const { default: CampaignPage } = await import('../src/app/(app)/ads/[marketplace]/[id]/page.tsx');
    const html = renderToStaticMarkup(await CampaignPage({
      params: Promise.resolve({ marketplace: 'ozon', id: 'c2' }),
      searchParams: Promise.resolve({ account_id: '2' }),
    }));
    const links = periodLinks(html);
    expect(links).toHaveLength(4);
    for (const url of links) {
      expect(url.pathname).toBe('/ads/ozon/c2');
      expect(url.searchParams.get('account_id'), url.search).toBe('2');
    }
  });

  /** A table that scrolls sideways on a desktop: focusable and named, the stylesheet keys on it. */
  const region = (label: string): string => `<div class="table-wrap" tabindex="0" role="region" aria-label="${label}">`;

  it('the wide lists can be scrolled from the keyboard', async () => {
    for (const [name, label] of [['ads', 'Кампании'], ['products', 'Товары']] as const) {
      const { default: Page } = await import(`../src/app/(app)/${name}/page.tsx`);
      const html = renderToStaticMarkup(createElement('div', null, await Page({ searchParams: Promise.resolve({}) })));
      expect(html).toContain(region(label));
    }
  });

  it('the campaigns of a product can be scrolled the same way', async () => {
    const { default: ProductPage } = await import('../src/app/(app)/products/[id]/page.tsx');
    const html = renderToStaticMarkup(await ProductPage({ params: Promise.resolve({ id: '3' }), searchParams: Promise.resolve({}) }));
    expect(html).toContain('Кампании товара</h2>');
    expect(html).toContain(region('Кампании товара'));
  });
});
