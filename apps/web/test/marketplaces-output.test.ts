// MPDASH_MARKETPLACES and everything that is read: with one marketplace nothing names the other
// one; with the default the output is the recorded one (test/fixtures/default-output; a wanted
// change of a text is recorded with `vitest run -u test/marketplaces-output.test.ts`).
import { readFileSync } from 'node:fs';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';

import { seed } from '../../mcp/test/helpers.ts';
import { collectOutput, type Output, readable, type Scope } from './all-output.ts';
import { closeDb, NOW, type TestDb, testDb } from './helpers.ts';

const h = vi.hoisted((): { scope: Scope } => ({ scope: { sql: null, viewer: { kind: 'allowed', email: 'owner@test.invalid', role: 'owner' } } }));
vi.mock('../src/lib/db.ts', () => ({ db: () => h.scope.sql }));
vi.mock('../src/lib/session.ts', () => ({
  requireAllowed: async () => h.scope.viewer,
  getViewer: async () => h.scope.viewer,
  supabaseForRequest: async () => ({}),
}));
vi.mock('../src/app/oauth/consent/api.ts', () => ({
  gotrueConsentApi: () => ({
    details: async () => ({ authorization_id: 'demo', redirect_uri: 'https://client.invalid/cb', client: { id: 'c', name: 'Client' }, scope: 'openid email' }),
    decide: async () => ({}),
  }),
}));
// The explanation of a «?» is in the page only while it is open: here always.
vi.mock('../src/components/hint.tsx', () => ({ Hint: ({ text }: { text: string }) => createElement('i', { title: text }) }));
vi.mock('next/script', () => ({ default: () => createElement('i') }));
vi.mock('next/server', () => ({ connection: async () => {} }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ getAll: () => [], set: () => {} }) }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('notFound');
  },
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {}, refresh: () => {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

let db: TestDb;
beforeAll(async () => {
  db = testDb();
  if (db.skip) return;
  await seed(db.admin);
  // The journal of «Подключения и API» keeps the requests of the test files before this one.
  await db.admin`truncate app.api_event`;
  h.scope.sql = db.app;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
afterAll(async () => closeDb(db));

/** A fresh installation with this setting: the modules read it once, when they load. */
async function installation(marketplaces: string | undefined): Promise<Output> {
  vi.resetModules();
  vi.stubEnv('MPDASH_MARKETPLACES', marketplaces);
  vi.stubEnv('MPDASH_PUBLIC_URL', 'https://mpdash.example.com');
  vi.stubEnv('MPDASH_MCP_PUBLIC_URL', 'https://mpdash-mcp.example.com/mcp');
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  return collectOutput(db, h.scope, marketplaces === 'wb' ? 'wb' : 'ozon');
}

const OTHER = {
  // \b knows no Cyrillic letters. Besides the names – the words only Wildberries has: its discount
  // (СПП, SPP) and its fields.
  ozon: /wildberries|\bwb\b|вайлдберриз|(?<!\p{L})(вб|спп)(?!\p{L})|\bSPP\b|\bnmid\b|vendorCode|finishedPrice/iu,
  wb: /\bozon\b|(?<!\p{L})озон/iu,
} as const;

/**
 * The words of pairing the cards of two marketplaces into a unified product: «без связки»,
 * «связать», «не связана», «единый товар». Not «связаться» (the server) or «привязан».
 */
const PAIRING = /(?<!\p{L})связ(к|а(ть(?!ся)|н))|(?<!\p{L})един(ый|ым|ому|ого) товар|unified product|\blinking\b/iu;

/** Lines that name the marketplace this installation does not have. */
function foreign(o: Output, pattern: RegExp): string[] {
  return [...o.output].flatMap(([name, text]) => text.split('\n').filter((l) => pattern.test(l)).map((l) => `${name}: ${l}`));
}

describe.skipIf(inject('pg').skip)('output of an installation', () => {
  it('every screen of the app is collected', async () => {
    const { files, rendered } = await installation(undefined);
    expect(rendered).toEqual(files);
  });

  it('by default it is the recorded one', async () => {
    const { output } = await installation(undefined);
    const { brand } = await import('@mpdash/queries/brand');
    // The brand is the seller's own: it is not a part of the record, except the shipped bot texts.
    const own = (text: string): string =>
      text.replaceAll(brand.name, '<brand name>').replaceAll(brand.shortName, '<brand short name>').replaceAll(brand.description, '<brand description>');
    for (const [name, text] of output) {
      // Its record is docs/rest-api/openapi.yaml.
      if (name === 'openapi' || (name === 'bot' && brand.name !== 'Marketplace Dashboard')) continue;
      await expect(`${name === 'bot' ? text : own(text)}\n`, name).toMatchFileSnapshot(`./fixtures/default-output/${name.replace(/[^a-z0-9]+/g, '-')}.txt`);
    }
    expect(output.get('openapi')).toBe(readFileSync(new URL('../../../docs/rest-api/openapi.yaml', import.meta.url), 'utf8'));
  });

  it('ozon: nothing names Wildberries', async () => {
    expect(foreign(await installation('ozon'), OTHER.ozon)).toEqual([]);
  });

  it('by default the cards are paired between the marketplaces', async () => {
    const o = await installation(undefined);
    expect(foreign(o, PAIRING).length).toBeGreaterThan(3);
    expect(o.output.get('page products')).toContain('без связки');
  });

  it.each(['ozon', 'wb'] as const)('%s: nothing speaks of pairing cards between marketplaces', async (own) => {
    const o = await installation(own);
    expect(foreign(o, PAIRING)).toEqual([]);

    // The card after each of its actions, and once its cost has a product.
    const { default: ProductPage } = await import('../src/app/(app)/products/[id]/page.tsx');
    const { default: ProductsPage } = await import('../src/app/(app)/products/page.tsx');
    const id = own === 'ozon' ? 3 : 1;
    const card = async (msg?: string): Promise<string> =>
      readable(renderToStaticMarkup(await ProductPage({ params: Promise.resolve({ id: String(id) }), searchParams: Promise.resolve(msg ? { msg } : {}) })));
    const states: Output = { output: new Map(), files: [], rendered: [] };
    for (const msg of ['linked', 'unlinked', 'link_invalid', 'sku_taken']) states.output.set(msg, await card(msg));
    const [item] = await db.admin<{ id: string }[]>`insert into app.item (name, sku_code) values ('Кружка', 'PAIR-1') returning id`;
    try {
      await db.admin`update core.product set item_id = ${item?.id ?? 0} where id = ${id}`;
      states.output.set('with a product', await card());
      states.output.set('list with a product', readable(renderToStaticMarkup(await ProductsPage({ searchParams: Promise.resolve({ q: 'MUG-1' }) }))));
      expect(states.output.get('with a product')).toContain('Сохранить себестоимость');
    } finally {
      await db.admin`update core.product set item_id = null where id = ${id}`;
      await db.admin`delete from app.item where id = ${item?.id ?? 0}`;
    }
    expect(foreign(states, PAIRING)).toEqual([]);
  });

  it('wb: nothing names Ozon', async () => {
    expect(foreign(await installation('wb'), OTHER.wb)).toEqual([]);
  });
});
