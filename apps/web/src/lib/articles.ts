// The copyable articles of a product: the seller's one and the
// marketplace one (WB nmID; Ozon SKU, the article of the public page, and its product id).
import type { Article } from '@/components/product-actions.tsx';

export function articlesOf(p: { marketplace: 'wb' | 'ozon'; external_id: string; offer_id: string | null; ozon_sku: string | null }): Article[] {
  return [
    ...(p.offer_id ? [{ label: 'артикул', value: p.offer_id }] : []),
    ...(p.ozon_sku ? [{ label: 'SKU', value: p.ozon_sku }] : []),
    { label: 'ID', value: p.external_id },
  ];
}
