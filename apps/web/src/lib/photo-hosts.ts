// Which card photos the cabinet shows. core.product.image_url holds the URL the
// marketplace API returned; the page renders it only when it is an https address on a CDN of
// that marketplace, and the CSP allows the subdomains of those CDNs and nothing else.

/** img-src of the CSP: the same on every response, so it holds across client-side navigation. */
export const PHOTO_SOURCES = ['https://*.wbbasket.ru', 'https://*.ozone.ru'] as const;

/** Domains of the marketplaces' image CDNs (as in PHOTO_SOURCES); a host must be under one of them. */
const CDN_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:wbbasket\.ru|ozone\.ru)$/;

/** The URL when the page may load it, else null. */
export function photoUrl(url: string | null | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const u = new URL(url);
  const plain = u.protocol === 'https:' && u.username === '' && u.password === '' && u.port === '';
  return plain && u.hostname.length <= 253 && CDN_HOST.test(u.hostname) ? u.href : null;
}
