// The card photo and the marketplace of a product.
import { mpName } from '@/lib/format.ts';
import { photoUrl } from '@/lib/photo-hosts.ts';

import { Photo, PhotoPlaceholder } from './photo.tsx';

/** WB in its pink, Ozon in its blue, with the name: never the colour alone. */
export function MpBadge({ marketplace }: { marketplace: 'wb' | 'ozon' }) {
  return <span className={`mp ${marketplace === 'wb' ? 'wb' : 'oz'}`}>{mpName(marketplace)}</span>;
}

/** Name of a warehouse; one of the seller (Ozon FBS) is told from the ones of the marketplace. */
export function WarehouseName({ w }: { w: { warehouse: string; seller_warehouse: boolean } }) {
  return (
    <>
      {w.warehouse}
      {w.seller_warehouse ? <span className="muted small"> · свой склад</span> : null}
    </>
  );
}

/** Fixed-size thumbnail; a placeholder of the same size without a photo of a marketplace CDN. */
export function Thumb({ url }: { url: string | undefined }) {
  const src = photoUrl(url);
  return src ? <Photo src={src} /> : <PhotoPlaceholder />;
}
