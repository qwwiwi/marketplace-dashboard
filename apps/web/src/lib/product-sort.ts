// Sorting parameters of «Товары», shared by the server page and its filters in the browser.
export type SortOrder = 'asc' | 'desc';

export const DEFAULT_SORT = 'orders_sum';

/** The order a field starts with: names from А, numbers from the largest. */
export const defaultOrder = (sort: string): SortOrder => (sort === 'title' ? 'asc' : 'desc');

/** `sort` and `order` of a link; the defaults are left out to keep links short. */
export function sortParams(sort: string, order: SortOrder): { sort: string | undefined; order: SortOrder | undefined } {
  return {
    sort: sort === DEFAULT_SORT ? undefined : sort,
    order: order === 'desc' && sort !== 'title' ? undefined : order,
  };
}
