// GET /finance/breakdown, MCP get_finance_breakdown: accruals and deductions of the unified
// ledger core.finance_line by category (seller sign: + accrual, − deduction).
import { z } from 'zod';

import { change, Change, type Ctx, type Envelope, envelope, scopeOf, wrap } from './common.ts';
import type { Db } from './db.ts';
import { periodFields, periodRefine, resolvePeriod } from './period.ts';
import { num0, orNull } from './util.ts';

export const FinanceInput = z.object(periodFields).superRefine(periodRefine);
export type FinanceInput = z.infer<typeof FinanceInput>;

export const FINANCE_CATEGORIES = [
  'sale', 'return', 'commission', 'logistics', 'reverse_logistics', 'storage', 'acceptance', 'penalty',
  'acquiring', 'advertising', 'compensation', 'deduction', 'other',
] as const;
type Category = (typeof FINANCE_CATEGORIES)[number];

/** Russian titles of the ledger categories (also used by the web app). */
export const FINANCE_TITLES: Record<Category, string> = {
  sale: 'Продажи',
  return: 'Возвраты',
  commission: 'Комиссия',
  logistics: 'Логистика',
  reverse_logistics: 'Обратная логистика',
  storage: 'Хранение',
  acceptance: 'Приёмка',
  penalty: 'Штрафы',
  acquiring: 'Эквайринг',
  advertising: 'Реклама (удержание, не входит в «к перечислению»)',
  compensation: 'Компенсации',
  deduction: 'Прочие удержания',
  other: 'Прочее',
};

const CategoryRow = z
  .object({
    category: z.enum(FINANCE_CATEGORIES),
    title: z.string(),
    amount: z.number().meta({ description: 'RUB, + accrual, − deduction' }),
    lines: z.number().int(),
    previous_amount: z.number().nullable(),
    change: orNull(Change),
  })
  .meta({ id: 'FinanceCategory' });

const Totals = z.object({
  accruals: z.number().meta({ description: 'Sum of positive lines' }),
  deductions: z.number().meta({ description: 'Sum of negative lines (negative number)' }),
  net: z.number(),
  payout: z.number().meta({ description: 'net without category advertising – «к перечислению»' }),
});

export const FinanceData = z
  .object({
    categories: z.array(CategoryRow),
    totals: Totals,
    previous_totals: orNull(Totals),
  })
  .meta({ id: 'FinanceData' });
export type FinanceData = z.infer<typeof FinanceData>;
export const FinanceResponse = envelope(FinanceData).meta({ id: 'FinanceResponse' });

interface Row {
  category: Category;
  amount: string;
  lines: string;
  plus: string;
  minus: string;
}

async function byCategory(db: Db, from: string, to: string, mp: string): Promise<Row[]> {
  return db<Row[]>`
    select category, sum(amount) as amount, count(*) as lines,
           coalesce(sum(amount) filter (where amount > 0), 0) as plus,
           coalesce(sum(amount) filter (where amount < 0), 0) as minus
    from core.finance_line
    where operation_date between ${from}::date and ${to}::date and (${mp} = 'all' or marketplace::text = ${mp})
    group by category`;
}

function totalsOf(rows: Row[]): z.infer<typeof Totals> {
  const r2 = (n: number): number => Math.round(n * 100) / 100;
  let accruals = 0;
  let deductions = 0;
  let net = 0;
  let payout = 0;
  for (const r of rows) {
    accruals += num0(r.plus);
    deductions += num0(r.minus);
    net += num0(r.amount);
    if (r.category !== 'advertising') payout += num0(r.amount);
  }
  return { accruals: r2(accruals), deductions: r2(deductions), net: r2(net), payout: r2(payout) };
}

export async function getFinanceBreakdown(db: Db, input: FinanceInput, ctx: Ctx): Promise<Envelope<FinanceData>> {
  const p = resolvePeriod(input, input.compare, ctx.now);
  const mp = scopeOf(input.marketplace);
  const cur = await byCategory(db, p.from, p.to, mp);
  const prev = p.compare ? await byCategory(db, p.compare.from, p.compare.to, mp) : null;
  const curMap = new Map(cur.map((r) => [r.category, r]));
  const prevMap = new Map((prev ?? []).map((r) => [r.category, r]));
  const categories = FINANCE_CATEGORIES.filter((c) => curMap.has(c) || prevMap.has(c)).map((c) => {
    const amount = num0(curMap.get(c)?.amount);
    const previous = prev ? num0(prevMap.get(c)?.amount) : null;
    return {
      category: c,
      title: FINANCE_TITLES[c],
      amount,
      lines: num0(curMap.get(c)?.lines),
      previous_amount: previous,
      change: prev ? change(amount, previous) : null,
    };
  });
  return wrap(db, p, { categories, totals: totalsOf(cur), previous_totals: prev ? totalsOf(prev) : null }, ctx);
}
