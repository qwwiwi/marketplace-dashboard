// Long lists scroll with the page: the first part is shown and the
// next one is added when the user scrolls to its end. How much is shown is in the address
// (`show`), so a reload or the way back from a card gives the same list.
import type { Db, Sql } from '@mpdash/queries';

import { intParamOf, type SearchParams } from './params.ts';

export const CHUNK = 100;
export const MAX_SHOWN = 5_000;
/** The largest page of the queries (pageFields of @mpdash/queries). */
const QUERY_MAX = 200;

/** Rows to show: whole parts, at least one. */
export function shownOf(sp: SearchParams): number {
  const n = intParamOf(sp, 'show', 1, MAX_SHOWN) ?? CHUNK;
  return Math.ceil(n / CHUNK) * CHUNK;
}

interface Paged<T> {
  data: { items: T[]; page: { limit: number; offset: number; total: number } };
}

/**
 * The first `shown` rows of a paged query, as one envelope. All pages are read from one
 * snapshot of the database (the orders of the queries end in a unique id): a sync that writes
 * meanwhile cannot move a row between two pages, so none is lost or shown twice. `load` must
 * query through `tx` only.
 */
export async function loadFirst<T, E extends Paged<T>>(sql: Sql, shown: number, load: (tx: Db, limit: number, offset: number) => Promise<E>): Promise<E> {
  const read = async (tx: Db): Promise<E> => {
    const first = await load(tx, Math.min(shown, QUERY_MAX), 0);
    const items = [...first.data.items];
    const end = Math.min(shown, first.data.page.total);
    while (items.length < end) {
      const next = await load(tx, Math.min(end - items.length, QUERY_MAX), items.length);
      if (next.data.items.length === 0) break;
      items.push(...next.data.items);
    }
    return { ...first, data: { ...first.data, items, page: { limit: shown, offset: 0, total: first.data.page.total } } };
  };
  // The cast: postgres.js types the result of a transaction as the unwrapped callback result.
  return (await sql.begin('isolation level repeatable read read only', read)) as E;
}
