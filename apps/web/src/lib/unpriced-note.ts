// The note next to a value over a base with unpriced units: under 2%
// the value is on the priced units, with «без цены N заказов (X%)»; from 2% «неполные данные».
import { hidesBase } from '@mpdash/queries/unpriced';

export const PARTIAL = 'неполные данные';

export type Units = 'orders' | 'buyouts';
const WORDS: Record<Units, readonly [string, string, string]> = {
  orders: ['заказ', 'заказа', 'заказов'],
  buyouts: ['выкуп', 'выкупа', 'выкупов'],
};

function plural(n: number, [one, few, many]: readonly [string, string, string]): string {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return one;
  return d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many;
}

/** '' while every unit has a price. */
export function unpricedNote(unpriced: number | null | undefined, units: number | null | undefined, kind: Units = 'orders'): string {
  if (!unpriced) return '';
  if (hidesBase(unpriced, units)) return PARTIAL;
  // hidesBase is false here, so there are units.
  const share = (unpriced / (units ?? unpriced)) * 100;
  const text = share < 0.1 ? 'меньше 0,1' : share.toLocaleString('ru-RU', { maximumFractionDigits: 1 });
  return `без цены ${unpriced.toLocaleString('ru-RU')} ${plural(unpriced, WORDS[kind])} (${text}%)`;
}
