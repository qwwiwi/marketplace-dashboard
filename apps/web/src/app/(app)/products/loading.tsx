import { PageSkeleton } from '@/components/skeleton.tsx';

// Shown at once while the screen's data loads (Next.js wraps the page in Suspense with this).
export default function Loading() {
  return <PageSkeleton tiles={0} table={{ rows: 12, cols: 8 }} />;
}
