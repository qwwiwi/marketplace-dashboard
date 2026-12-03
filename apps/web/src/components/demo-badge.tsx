import { loadDemo } from '@/lib/data.ts';

/** «Демо» next to the name when the data is the demo shop; any failure leaves the header without it. */
export async function DemoBadge() {
  let demo = false;
  try {
    demo = await loadDemo();
  } catch {
    return null;
  }
  return demo ? (
    <span className="badge demo-badge">
      <span aria-hidden="true">Демо</span>
      <span className="sr-only">Демо: данные выдуманы</span>
    </span>
  ) : null;
}
