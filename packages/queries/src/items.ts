// Manual input of the web app (docs/architecture.md 2.5, 4.3 «Товары»): unified products
// (app.item), their cost price history (app.item_cost) and the link of marketplace cards
// (core.product.item_id). Runs as mpdash_app: grants of 0007/0009 allow exactly these writes.
// The worker reads app.item_cost when it recomputes mart, so a new cost shows in margins
// after the next recompute.
import { z } from 'zod';

import type { Db } from './db.ts';
import { MARKETPLACES } from './marketplaces.ts';
import { IsoDate, Marketplace, num } from './util.ts';

export const ItemId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const CreateItemInput = z.object({
  name: z.string().trim().min(1).max(200),
  sku_code: z.string().trim().min(1).max(100).nullable(),
});
export type CreateItemInput = z.infer<typeof CreateItemInput>;

export const SetCostInput = z.object({
  item_id: ItemId,
  valid_from: IsoDate,
  // numeric(14,2): positive, at most 12 digits before the point.
  unit_cost: z
    .number()
    .positive()
    .max(999_999_999_999)
    .refine((x) => Math.abs(Math.round(x * 100) - x * 100) < 1e-6, { message: 'at most 2 decimals' }),
  note: z.string().trim().max(200).nullable(),
});
export type SetCostInput = z.infer<typeof SetCostInput>;

export const LinkProductInput = z.object({
  product_id: ItemId,
  item_id: ItemId.nullable(),
});
export type LinkProductInput = z.infer<typeof LinkProductInput>;

export interface ItemCost {
  valid_from: string;
  unit_cost: number;
  note: string | null;
}

export interface LinkedCard {
  product_id: number;
  marketplace: z.infer<typeof Marketplace>;
  offer_id: string | null;
  title: string | null;
}

export interface ItemInfo {
  id: number;
  name: string;
  sku_code: string | null;
  costs: ItemCost[];
  cards: LinkedCard[];
}

export class ItemError extends Error {
  readonly code: 'not_found' | 'conflict';
  constructor(code: 'not_found' | 'conflict', message: string) {
    super(message);
    this.code = code;
  }
}

function dateText(v: Date | string): string {
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

/** All unified products with their cost history (newest first) and linked cards. */
export async function listItems(db: Db): Promise<ItemInfo[]> {
  // Three independent reads, awaited together; grouped by item once (not a filter per item).
  const [items, costs, cards] = await Promise.all([
    db<{ id: string; name: string; sku_code: string | null }[]>`
      select id, name, sku_code from app.item order by name, id`,
    db<{ item_id: string; valid_from: Date; unit_cost: string; note: string | null }[]>`
      select item_id, valid_from, unit_cost, note from app.item_cost order by item_id, valid_from desc`,
    db<{ id: string; item_id: string; marketplace: 'wb' | 'ozon'; offer_id: string | null; title: string | null }[]>`
      select id, item_id, marketplace::text as marketplace, offer_id, title
      from core.product where item_id is not null and marketplace::text = any(${[...MARKETPLACES]}::text[]) order by marketplace, id`,
  ]);
  const costsBy = new Map<string, ItemCost[]>();
  for (const c of costs) {
    const list = costsBy.get(c.item_id) ?? [];
    list.push({ valid_from: dateText(c.valid_from), unit_cost: num(c.unit_cost) ?? 0, note: c.note });
    costsBy.set(c.item_id, list);
  }
  const cardsBy = new Map<string, LinkedCard[]>();
  for (const c of cards) {
    const list = cardsBy.get(c.item_id) ?? [];
    list.push({ product_id: Number(c.id), marketplace: c.marketplace, offer_id: c.offer_id, title: c.title });
    cardsBy.set(c.item_id, list);
  }
  return items.map((i) => ({
    id: Number(i.id),
    name: i.name,
    sku_code: i.sku_code,
    costs: costsBy.get(i.id) ?? [],
    cards: cardsBy.get(i.id) ?? [],
  }));
}

/** One unified product or null. */
export async function getItem(db: Db, id: number): Promise<ItemInfo | null> {
  const all = await listItems(db);
  return all.find((i) => i.id === ItemId.parse(id)) ?? null;
}

/** Creates a unified product; a duplicate sku_code is a conflict, not a crash. */
export async function createItem(db: Db, input: CreateItemInput): Promise<number> {
  const v = CreateItemInput.parse(input);
  const rows = await db<{ id: string }[]>`
    insert into app.item (name, sku_code) values (${v.name}, ${v.sku_code})
    on conflict (sku_code) do nothing
    returning id`;
  const r = rows[0];
  if (!r) throw new ItemError('conflict', 'sku_code already used');
  return Number(r.id);
}

/** Adds or replaces the cost price valid from a date. */
export async function setItemCost(db: Db, input: SetCostInput): Promise<void> {
  const v = SetCostInput.parse(input);
  const exists = await db<{ id: string }[]>`select id from app.item where id = ${v.item_id}`;
  if (exists.length === 0) throw new ItemError('not_found', 'item not found');
  await db`
    insert into app.item_cost (item_id, valid_from, unit_cost, note)
    values (${v.item_id}, ${v.valid_from}::date, ${v.unit_cost.toFixed(2)}::numeric, ${v.note})
    on conflict (item_id, valid_from) do update set unit_cost = excluded.unit_cost, note = excluded.note`;
}

/** Links a marketplace card to a unified product, or unlinks it (item_id null). */
export async function linkProduct(db: Db, input: LinkProductInput): Promise<void> {
  const v = LinkProductInput.parse(input);
  if (v.item_id !== null) {
    const exists = await db<{ id: string }[]>`select id from app.item where id = ${v.item_id}`;
    if (exists.length === 0) throw new ItemError('not_found', 'item not found');
  }
  const rows = await db<{ id: string }[]>`
    update core.product set item_id = ${v.item_id} where id = ${v.product_id} returning id`;
  if (rows.length === 0) throw new ItemError('not_found', 'product not found');
}
