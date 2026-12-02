'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';

import { createItem, IsoDate, ItemError, linkProduct, setItemCost } from '@mpdash/queries';

import { invalidateScreenData } from '@/lib/data.ts';
import { db } from '@/lib/db.ts';
import { requireAllowed } from '@/lib/session.ts';

const ProductId = z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

function back(productId: number, msg: string): never {
  redirect(`/products/${productId}?msg=${msg}#manual`);
}

function code(e: unknown): string {
  if (e instanceof ItemError) return e.code === 'conflict' ? 'sku_taken' : 'not_found';
  return 'failed';
}

const CostForm = z.object({
  product_id: ProductId,
  item_id: z.coerce.number().int().min(1),
  valid_from: IsoDate,
  // Russian input: "1 234,50" -> 1234.5
  unit_cost: z
    .string()
    .transform((s) => s.replace(/[\s ]/g, '').replace(',', '.'))
    .pipe(z.string().regex(/^\d{1,12}(\.\d{1,2})?$/))
    .transform(Number),
  note: z.string().trim().max(200).optional(),
});

export async function saveCost(form: FormData): Promise<void> {
  await requireAllowed();
  const p = CostForm.safeParse(Object.fromEntries(form));
  const pid = ProductId.safeParse(form.get('product_id'));
  if (!pid.success) redirect('/products');
  if (!p.success) back(pid.data, 'cost_invalid');
  try {
    await setItemCost(db(), { item_id: p.data.item_id, valid_from: p.data.valid_from, unit_cost: p.data.unit_cost, note: p.data.note || null });
  } catch (e) {
    back(pid.data, code(e));
  }
  invalidateScreenData();
  back(pid.data, 'cost_saved');
}

const NewItemForm = z.object({
  product_id: ProductId,
  name: z.string().trim().min(1).max(200),
  sku_code: z.string().trim().max(100).optional(),
});

/** Creates a unified product from this card and links the card to it. */
export async function createItemForCard(form: FormData): Promise<void> {
  await requireAllowed();
  const pid = ProductId.safeParse(form.get('product_id'));
  if (!pid.success) redirect('/products');
  const p = NewItemForm.safeParse(Object.fromEntries(form));
  if (!p.success) back(pid.data, 'item_invalid');
  try {
    const conn = db();
    await conn.begin(async (tx) => {
      const id = await createItem(tx, { name: p.data.name, sku_code: p.data.sku_code || null });
      await linkProduct(tx, { product_id: p.data.product_id, item_id: id });
    });
  } catch (e) {
    back(pid.data, code(e));
  }
  invalidateScreenData();
  back(pid.data, 'linked');
}

const LinkForm = z.object({
  product_id: ProductId,
  item_id: z.union([z.literal('none'), z.coerce.number().int().min(1)]),
});

export async function linkCard(form: FormData): Promise<void> {
  await requireAllowed();
  const pid = ProductId.safeParse(form.get('product_id'));
  if (!pid.success) redirect('/products');
  const p = LinkForm.safeParse(Object.fromEntries(form));
  if (!p.success) back(pid.data, 'link_invalid');
  try {
    await linkProduct(db(), { product_id: p.data.product_id, item_id: p.data.item_id === 'none' ? null : p.data.item_id });
  } catch (e) {
    back(pid.data, code(e));
  }
  invalidateScreenData();
  back(pid.data, p.data.item_id === 'none' ? 'unlinked' : 'linked');
}
