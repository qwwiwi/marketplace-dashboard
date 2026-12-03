// wb.orders on a big multi-page answer (one page of supplier/orders can
// take the whole worker heap). The page must be written in batches while its body is still being read, and
// a page must be committed before the next one is requested.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { STAT_BATCH } from '../src/jobs/wb.ts';
import { runJob } from '../src/runner.ts';
import type { FetchFn } from '../src/sources/http.ts';
import { JsonArraySplitError, JsonArraySplitter } from '../src/sources/json-array-stream.ts';
import { createWbApi } from '../src/sources/wb/api.ts';
import { FakeWb, harness, resetDb, testDb } from './helpers.ts';

const db = testDb();
afterAll(async () => {
  await db.sql.end();
  await db.admin.end();
});
beforeEach(async (t) => {
  if (db.skip) t.skip();
  await resetDb(db.admin);
});

async function orderLines(): Promise<number> {
  const r = await db.admin<{ n: number }[]>`select count(*)::int as n from core.order_line`;
  return r[0]?.n ?? -1;
}

/** n order rows, lastChangeDate rising by one second from base (WB sorts by it). */
function orderRows(n: number, base: Date, prefix: string): unknown[] {
  return Array.from({ length: n }, (_, i) => {
    const t = new Date(base.getTime() + i * 1000).toISOString().slice(0, 19);
    return {
      date: '2026-11-20T10:00:00',
      lastChangeDate: t,
      warehouseName: 'Коледино',
      warehouseType: 'Склад WB',
      regionName: 'Московская',
      supplierArticle: `ART-${i % 50}`,
      nmId: 1000 + (i % 50),
      barcode: `20000000${i % 50}`,
      totalPrice: 1250,
      finishedPrice: 1000,
      priceWithDisc: 1000,
      isCancel: false,
      cancelDate: '0001-01-01T00:00:00',
      // A quote, a backslash and brackets inside strings must not confuse the splitter.
      sticker: 'x "[{\\}]" y',
      srid: `${prefix}${i}`,
    };
  });
}

/** A Response whose body is sent in 16 KiB pieces; onChunk runs before each piece. */
function streamed(json: unknown, onChunk: (i: number, total: number) => Promise<void>): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(json));
  const size = 16 * 1024;
  const total = Math.ceil(bytes.length / size);
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      if (i >= total) {
        ctrl.close();
        return;
      }
      await onChunk(i, total);
      ctrl.enqueue(bytes.slice(i * size, (i + 1) * size));
      i += 1;
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('wb.orders: a big page is streamed and written in batches', () => {
  it('rows of page 1 are committed while its body is read; page 1 is written before page 2 is fetched', async () => {
    const page1 = orderRows(12_000, new Date('2026-11-17T00:00:00Z'), 'a');
    const page2 = orderRows(3_000, new Date('2026-11-18T00:00:00Z'), 'b');
    const last1 = (page1[page1.length - 1] as { lastChangeDate: string }).lastChangeDate;
    const seenMidBody: number[] = [];
    let atPage2 = -1;
    const requests: string[] = [];

    const fake = new FakeWb();
    const fetchFn: FetchFn = async (url, init) => {
      const u = new URL(url);
      if (u.pathname !== '/api/v1/supplier/orders') return fake.fetch(url, init);
      const from = u.searchParams.get('dateFrom') ?? '';
      requests.push(from);
      if (from === last1) {
        atPage2 = await orderLines();
        return streamed(page2, async () => {});
      }
      if (from > last1) return new Response('[]', { status: 200 });
      return streamed(page1, async (i, total) => {
        if (i === total - 1) seenMidBody.push(await orderLines());
      });
    };
    const h = await harness(db, fake);
    const api = createWbApi({ key: () => h.key, fetch: fetchFn, clock: h.clock, random: () => 0.5 });
    const r = await runJob({ ...h.deps, wb: api }, 'wb.orders', 'hourly');

    expect(r.status).toBe('ok');
    expect(r.rowsUpserted).toBe(15_000);
    // Before the last piece of page 1 was sent, its first full batches were already in core.
    expect(seenMidBody[0]).toBeGreaterThanOrEqual(STAT_BATCH);
    expect(seenMidBody[0]).toBeLessThan(12_000);
    // Page 2 is requested only after all of page 1 is committed.
    expect(atPage2).toBe(12_000);
    expect(await orderLines()).toBe(15_000);
    // One raw row per batch, never the whole page in one row.
    const raw = await db.admin<{ n: number; max: number }[]>`
      select count(*)::int as n, max(jsonb_array_length(payload))::int as max from raw.api_response where endpoint like '%supplier/orders'`;
    expect(raw[0]?.max).toBeLessThanOrEqual(STAT_BATCH);
    expect(raw[0]?.n).toBe(Math.ceil(12_000 / STAT_BATCH) + Math.ceil(3_000 / STAT_BATCH));
    const cur = await db.admin<{ cursor: { lastChangeDate: string } }[]>`select cursor from ops.sync_cursor where job = 'wb.orders'`;
    expect(cur[0]?.cursor.lastChangeDate).toBe((page2[page2.length - 1] as { lastChangeDate: string }).lastChangeDate);
    expect(requests).toHaveLength(3);
  });

  it('a body cut in the middle of page 1 keeps the written batches, the cursor stays (page reloaded next run)', async () => {
    const page1 = orderRows(12_000, new Date('2026-11-17T00:00:00Z'), 'a');
    const text = JSON.stringify(page1);
    const cut = text.slice(0, Math.floor(text.length * 0.7));
    const fetchFn: FetchFn = async () => {
      const bytes = new TextEncoder().encode(cut);
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (sent) {
            ctrl.error(new TypeError('terminated'));
            return;
          }
          sent = true;
          ctrl.enqueue(bytes);
        },
      });
      return new Response(body, { status: 200 });
    };
    const h = await harness(db);
    const api = createWbApi({ key: () => h.key, fetch: fetchFn, clock: h.clock, random: () => 0.5 });
    const r = await runJob({ ...h.deps, wb: api }, 'wb.orders', 'hourly');
    expect(r.status).not.toBe('ok');
    const n = await orderLines();
    expect(n).toBeGreaterThanOrEqual(STAT_BATCH);
    expect(n % STAT_BATCH).toBe(0);
    const cur = await db.admin`select 1 from ops.sync_cursor where job = 'wb.orders'`;
    expect(cur).toHaveLength(0);
  });
});

describe('JsonArraySplitter', () => {
  const values: unknown[] = [{ a: 'x "]" \\ y', b: [1, { c: '}' }] }, 'str,]', 12.5, true, null, [], {}, -3e2];

  it('gives the same elements for every split point of the text', () => {
    const text = ` [ ${values.map((v) => JSON.stringify(v)).join(' ,\n')} ] `;
    for (let cutAt = 0; cutAt <= text.length; cutAt++) {
      const s = new JsonArraySplitter();
      const got = [...s.push(text.slice(0, cutAt)), ...s.push(text.slice(cutAt))].map((t) => JSON.parse(t) as unknown);
      s.end();
      expect(got).toEqual(values);
    }
  });

  it('refuses what is not one closed array', () => {
    const bad = ['{"a":1}', '[1,2', '[1,]', '[,1]', '[1 2]', '[1] x', ''];
    for (const b of bad) {
      expect(() => {
        const s = new JsonArraySplitter();
        s.push(b);
        s.end();
      }, b).toThrow(JsonArraySplitError);
    }
    const empty = new JsonArraySplitter();
    expect(empty.push('[ ]')).toEqual([]);
    empty.end();
  });
});
