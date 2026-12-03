// The line above the product list: orders the summary counts and no card does, because the article
// is in no product list of Ozon or two listed products have it.
import type { ProductsData } from '@mpdash/queries';

import { int, rub } from './format.ts';
import { PARTIAL } from './unpriced-note.ts';

// '' while every order has its card.
export function unlinkedNote(u: ProductsData['unlinked']): string {
  if (u.orders_qty === 0) return '';
  const sum = u.orders_sum === null ? '' : ` на ${rub(u.orders_sum)}${u.orders_unpriced_qty > 0 ? ` (${PARTIAL})` : ''}`;
  return `Ещё ${int(u.orders_qty)} шт.${sum} не привязаны к карточкам: товара нет в списке Ozon или артикул есть у двух товаров.`;
}
