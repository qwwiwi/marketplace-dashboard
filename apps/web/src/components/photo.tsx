'use client';

import { useEffect, useRef, useState } from 'react';

export function PhotoPlaceholder() {
  return (
    <span className="thumb blank">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5 M12 12v10" />
      </svg>
    </span>
  );
}

/** A lazy card photo from the marketplace CDN; a photo that does not load leaves the placeholder. */
export function Photo({ src }: { src: string }) {
  const ref = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState(false);
  // The error may come before React listens: look at the image once it is on the page.
  useEffect(() => {
    const img = ref.current;
    setFailed(img !== null && img.complete && img.naturalWidth === 0 && img.currentSrc !== '');
  }, [src]);
  if (failed) return <PhotoPlaceholder />;
  // The CDN gets no address of the cabinet with the request.
  return <img ref={ref} className="thumb" src={src} width={40} height={54} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}
