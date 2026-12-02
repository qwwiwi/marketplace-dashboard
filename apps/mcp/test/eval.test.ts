// The 10 evaluation questions of eval/questions.xml: each answer is derived here
// by the tool path an agent is expected to take, on the fixture and clock the file names, so
// the expected answers are verified and cannot drift from the data.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { closeDb, data, ownerClaims, seed, type Signer, signer, type TestDb, testDb, testMcp } from './helpers.ts';

let db: TestDb;
let s: Signer;
let token = '';
let app: ReturnType<typeof testMcp>['app'];

beforeAll(async () => {
  db = testDb();
  s = await signer();
  if (db.skip) return;
  await seed(db.admin);
  token = await s.sign(ownerClaims());
  app = testMcp(db, s).app;
});
afterAll(async () => {
  if (db) await closeDb(db);
});

function pairs(): { question: string; answer: string }[] {
  const xml = readFileSync(join(import.meta.dirname, '..', 'eval', 'questions.xml'), 'utf8');
  return [...xml.matchAll(/<qa_pair>\s*<question>([^<]+)<\/question>\s*<answer>([^<]+)<\/answer>\s*<\/qa_pair>/g)].map((m) => ({
    question: m[1] ?? '',
    answer: m[2] ?? '',
  }));
}

interface Summary {
  data: { change: { orders_sum: { abs: number } }; totals: { margin: number | null }; by_marketplace: { marketplace: string; totals: { drr: number } }[] };
}
interface Products {
  data: { items: { offer_id: string; metrics: { cogs: number | null; buyouts_qty: number | null } }[] };
}
interface Stocks {
  data: { items: { available: number; low: boolean; days_of_stock: number | null }[] };
}
interface Campaigns {
  data: { items: { marketplace: string; campaign_id: string; name: string; status: string }[] };
}
interface Campaign {
  data: { products: { product_id: number | null; spend: number }[] };
}
interface Reviews {
  data: { items: { is_answered: boolean | null }[] };
}
interface Sync {
  data: { jobs: { job: string; status: string }[]; keys: { days_left: number | null }[] };
}
interface Finance {
  data: { totals: { payout: number } };
}

/** Scripted solution of each question, in the order of the file. */
const SOLVERS: (() => Promise<string>)[] = [
  async () => String((await data<Summary>(app, token, 'get_summary', { period: 'week' })).data.change.orders_sum.abs),
  async () => {
    const by = (await data<Summary>(app, token, 'get_summary', { period: 'week' })).data.by_marketplace;
    return [...by].sort((a, b) => b.totals.drr - a.totals.drr)[0]?.marketplace ?? '';
  },
  async () => {
    const wb = await data<Summary>(app, token, 'get_summary', { period: 'week', marketplace: 'wb' });
    expect(wb.data.totals.margin).toBeNull();
    const items = (await data<Products>(app, token, 'list_products', { period: 'week', marketplace: 'wb' })).data.items;
    return items.filter((p) => p.metrics.cogs === null).map((p) => p.offer_id).join(',');
  },
  async () => {
    const items = (await data<Stocks>(app, token, 'get_stocks', { low_only: true })).data.items.filter((i) => i.available > 0);
    return String([...items].sort((a, b) => (a.days_of_stock ?? Infinity) - (b.days_of_stock ?? Infinity))[0]?.days_of_stock);
  },
  async () => (await data<Campaigns>(app, token, 'list_ad_campaigns', { status: 'paused' })).data.items.map((c) => c.name).join(','),
  async () =>
    String((await data<Reviews>(app, token, 'list_reviews', { period: 'week', rating_max: 3 })).data.items.filter((r) => r.is_answered === false).length),
  async () =>
    (await data<Sync>(app, token, 'get_sync_status')).data.jobs.filter((j) => j.status === 'error').map((j) => j.job).join(','),
  async () => String(Math.min(...(await data<Sync>(app, token, 'get_sync_status')).data.keys.map((k) => k.days_left ?? Infinity))),
  async () =>
    String(
      (await data<Finance>(app, token, 'get_finance_breakdown', { period: 'custom', from: '2026-11-15', to: '2026-11-23', marketplace: 'wb' }))
        .data.totals.payout,
    ),
  async () => {
    const list = (await data<Campaigns>(app, token, 'list_ad_campaigns', { period: 'week' })).data.items;
    const c = list.find((x) => x.name === 'Кружки поиск');
    if (!c) return 'campaign not found';
    const card = await data<Campaign>(app, token, 'get_ad_campaign', { marketplace: c.marketplace, campaign_id: c.campaign_id, period: 'week' });
    return String(card.data.products.filter((p) => p.product_id === null).reduce((sum, p) => sum + p.spend, 0));
  },
];

describe.skipIf(inject('pg').skip)('evaluation questions (eval/questions.xml)', () => {
  it('the file has 10 question/answer pairs, each with a scripted solution', () => {
    expect(pairs()).toHaveLength(10);
    expect(SOLVERS).toHaveLength(10);
  });

  it('every expected answer is what the tools give on the fixture', async () => {
    const qa = pairs();
    for (const [i, p] of qa.entries()) {
      const solve = SOLVERS[i];
      if (!solve) throw new Error(`no solver for question ${i + 1}`);
      expect(await solve(), `Q${i + 1}: ${p.question}`).toBe(p.answer);
    }
  });
});
