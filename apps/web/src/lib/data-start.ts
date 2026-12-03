// Where the collected history starts: a period that begins earlier
// has partial sums – it says «история с DD.MM» – and a previous period that begins earlier gives
// no change at all, never «+500 %» against an empty start. Pure, so the screens and the tests agree.
import type { AccrualsLoaded, HistoryFrom } from '@mpdash/queries';
import { MARKETPLACES } from '@mpdash/queries/marketplaces';

type Market = 'wb' | 'ozon';
const NAMES: Record<Market, string> = { wb: 'WB', ozon: 'Ozon' };

const ddmm = (d: string): string => `${d.slice(8, 10)}.${d.slice(5, 7)}`;

/**
 * Why the buyouts of Ozon are not shown: they come from the sale accruals, and some day of the
 * period has none loaded. Names the days that do.
 */
export function accrualsNote(d: AccrualsLoaded | null): string {
  return d
    ? `Начисления Ozon загружены с ${ddmm(d.from)} по ${ddmm(d.to)}. За другие дни периода выкупы неизвестны (это не ноль), поэтому сумма не показана.`
    : 'Начисления Ozon ещё не загружены: выкупы неизвестны (это не ноль).';
}

/** The visible marketplaces of a filter. */
export const marketsOf = (filter: string): readonly Market[] => (filter === 'wb' || filter === 'ozon' ? [filter] : MARKETPLACES);

/**
 * Notes of a screen: «история с DD.MM» for every marketplace whose first day of orders is after
 * the start of the period, «без сравнения» for the previous period. Marketplaces without any
 * orders say nothing (as on the ads screen).
 */
export function historyNotes(h: HistoryFrom, markets: readonly Market[], from: string, compareFrom: string | null): string[] {
  const out: string[] = [];
  const late = markets.flatMap((m) => {
    const first = h.orders[m];
    return first !== null && first > from ? [`${NAMES[m]} – с ${ddmm(first)}`] : [];
  });
  if (late.length) out.push(`История данных: ${late.join(', ')}. Раньше данных нет, суммы за период неполные.`);
  if (compareFrom !== null) {
    const prev = markets.flatMap((m) => {
      const first = h.orders[m];
      return first !== null && first > compareFrom ? [`${NAMES[m]} – история с ${ddmm(first)}`] : [];
    });
    if (prev.length) out.push(`Без сравнения: прошлый период начинается раньше данных (${prev.join(', ')}).`);
    const ads = markets.flatMap((m) => {
      const first = h.ads[m];
      return first !== null && first > compareFrom && !(h.orders[m] !== null && (h.orders[m] ?? '') > compareFrom) ? [`${NAMES[m]} – с ${ddmm(first)}`] : [];
    });
    if (ads.length) out.push(`Реклама и ДРР без сравнения: статистика рекламы собрана позже (${ads.join(', ')}).`);
  }
  return out;
}
