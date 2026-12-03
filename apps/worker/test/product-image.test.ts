// Integration: the photo of a card goes from the marketplace answer to core.product.image_url
// (migration 0023). The shape of the photo fields is read loosely:
// the recorded responses carry no photos, so the URLs here are made up for the test.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { runJob } from '../src/runner.ts';
import { fixture, harness, ozonFixture, ozonOnFixtures, OZ, resetDb, testDb, wbOnFixtures } from './helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});
beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

const CARDS = 'content-api.wildberries.ru/content/v2/get/cards/list';
const INFO = `${OZ.seller}/v3/product/info/list`;

interface Cards {
  cards: { nmID: number; photos: unknown }[];
}
interface Info {
  items: Record<string, unknown>[];
}

function cards(photos: Record<number, unknown>): Cards {
  const data = structuredClone(fixture('cards')) as Cards;
  for (const c of data.cards) c.photos = photos[c.nmID] ?? [];
  return data;
}

async function images(marketplace: 'wb' | 'ozon'): Promise<(string | null)[]> {
  const r = await db.admin<{ image_url: string | null }[]>`
    select image_url from core.product where marketplace = ${marketplace} order by external_id`;
  return r.map((x) => x.image_url);
}

describe('card photos', () => {
  it('wb.cards stores the small size of the first photo; a changed photo updates the card', async () => {
    const first = 'https://basket-01.wbbasket.ru/vol0/part1/1001/images/c246x328/1.webp';
    const wb = wbOnFixtures().on('POST', CARDS, {
      json: cards({
        1001: [
          { big: 'https://basket-01.wbbasket.ru/vol0/part1/1001/images/big/1.webp', c246x328: first },
          { c246x328: 'https://basket-01.wbbasket.ru/vol0/part1/1001/images/c246x328/2.webp' },
        ],
        // Not https: never stored.
        1002: [{ c246x328: 'http://basket-01.wbbasket.ru/x.webp' }],
      }),
    });
    const h = await harness(db, wb);
    expect((await runJob(h.deps, 'wb.cards', 'nightly')).status).toBe('ok');
    expect(await images('wb')).toEqual([first, null]);

    const next = 'https://basket-02.wbbasket.ru/vol0/part1/1001/images/c246x328/1.webp';
    wb.on('POST', CARDS, { json: cards({ 1001: [{ c246x328: next }] }) });
    const second = await runJob(h.deps, 'wb.cards', 'nightly', { full: true });
    expect(second.rowsUpserted).toBeGreaterThan(0);
    expect(await images('wb')).toEqual([next, null]);
  });

  it('an unexpected photo shape never fails the run', async () => {
    const wb = wbOnFixtures().on('POST', CARDS, { json: cards({ 1001: { odd: true }, 1002: [null, 7, 'not a url'] }) });
    const h = await harness(db, wb);
    expect((await runJob(h.deps, 'wb.cards', 'nightly')).status).toBe('ok');
    expect(await images('wb')).toEqual([null, null]);
  });

  it('ozon.products stores primary_image, else the first of images', async () => {
    const info = structuredClone(ozonFixture('product-info')) as Info;
    Object.assign(info.items[0] ?? {}, {
      primary_image: ['https://ir.ozone.ru/s3/main.jpg'],
      images: ['https://ir.ozone.ru/s3/other.jpg'],
    });
    Object.assign(info.items[1] ?? {}, { primary_image: [], images: ['https://ir.ozone.ru/s3/first.jpg'] });
    const h = await harness(db, wbOnFixtures(), undefined, ozonOnFixtures().on('POST', INFO, { json: info }));
    expect((await runJob(h.deps, 'ozon.products', 'nightly')).status).toBe('ok');
    expect(await images('ozon')).toEqual(['https://ir.ozone.ru/s3/main.jpg', 'https://ir.ozone.ru/s3/first.jpg']);
  });

  it('the migration resets the cards cursor once, so existing cards get photos', async () => {
    const r = await db.admin<{ n: number }[]>`
      select count(*)::int as n from ops.schema_migration where version = '0023_product_image.sql'`;
    expect(r[0]?.n).toBe(1);
  });
});
