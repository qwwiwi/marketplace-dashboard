// The photo of a card for core.product.image_url (migration 0023). The photo fields are read
// loosely: an unexpected shape gives no photo and never fails a run.

/** Sizes of a WB photo, the small ones first (a list thumbnail); any other URL of the photo after them. */
const WB_SIZES = ['c246x328', 'square', 'tm', 'c516x688', 'big'] as const;
/** The limit of the column's check constraint. */
const MAX_URL = 2000;

function httpsUrl(v: unknown): string | null {
  if (typeof v !== 'string' || !URL.canParse(v)) return null;
  const u = new URL(v);
  return u.protocol === 'https:' && u.href.length <= MAX_URL ? u.href : null;
}

function firstUrl(values: readonly unknown[]): string | null {
  for (const v of values) {
    const url = httpsUrl(v);
    if (url !== null) return url;
  }
  return null;
}

/** WB content cards: `photos[]`, the first one is the main photo. */
export function wbPhoto(photos: unknown): string | null {
  const main: unknown = Array.isArray(photos) ? photos[0] : null;
  if (typeof main !== 'object' || main === null) return httpsUrl(main);
  const sizes = new Map<string, unknown>(Object.entries(main));
  return firstUrl([...WB_SIZES.map((k) => sizes.get(k)), ...sizes.values()]);
}

/** Ozon /v3/product/info/list: `primary_image` (a string or a list), else the first of `images`. */
export function ozonPhoto(primary: unknown, images: unknown): string | null {
  return firstUrl([primary, images].flatMap((v): unknown[] => (Array.isArray(v) ? v : [v])));
}
