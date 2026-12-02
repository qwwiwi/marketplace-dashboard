'use client';

import { useLinkStatus } from 'next/link';

// Put inside a <Link>: shows a thin moving line under the link from the click until the next
// screen arrives. Links here do not prefetch (the proxy answers prefetches without a session), so
// without it nothing reacts to a click while the server works.
export function LinkPending() {
  const { pending } = useLinkStatus();
  return <span className="link-pending" data-pending={pending ? 'true' : undefined} aria-hidden="true" />;
}
