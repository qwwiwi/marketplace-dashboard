import type { Metadata } from 'next';

import { ErrorNotice } from '@/components/metric.tsx';
import { loadSummaryDays, loadSummaryWindow, loadSyncStatus } from '@/lib/data.ts';
import { mskDateTimeMsk } from '@/lib/format.ts';
import type { SearchParams } from '@/lib/params.ts';
import { requireAllowed } from '@/lib/session.ts';
import { openSummary } from '@/lib/summary-link.ts';

import { type Linked, SummaryV3 } from './summary-v3.tsx';

export const metadata: Metadata = { title: 'Сводка' };

const MAIN_SOURCES = ['wb', 'ozon', 'ozon_perf'];

/** «Обновлено 28.11, 19:05 МСК» – the latest successful sync of WB, Ozon or Ozon Performance. */
function updatedText(sources: { source: string; last_success_at: string | null }[]): string {
  const last = sources
    .filter((s) => MAIN_SOURCES.includes(s.source) && s.last_success_at)
    .map((s) => s.last_success_at ?? '')
    .sort()
    .at(-1);
  return last ? `Обновлено ${mskDateTimeMsk(last)}` : 'Синхронизаций ещё не было';
}

/**
 * Summary: the days of both marketplaces, switched on the client. Links saved from the first
 * published version open with their period and marketplace (lib/summary-link.ts).
 */
export default async function SummaryPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireAllowed();
  const opening = openSummary(await searchParams, new Date());
  const w = opening.window;
  let linked: Linked | null = null;
  let data: Awaited<ReturnType<typeof loadSummaryDays>>;
  let updated: string;
  try {
    const [days, status, windowDays] = await Promise.all([loadSummaryDays(), loadSyncStatus(), w ? loadSummaryWindow(w) : null]);
    data = days;
    if (w && windowDays) linked = { label: w.label, period: w.days, partial: w.partial, data: windowDays };
    updated = updatedText(status.data.sources);
  } catch {
    return <ErrorNotice />;
  }
  // The key: «Сводка» in the menu on top of such a link starts with the default view again.
  return (
    <SummaryV3
      key={`${w ? `${w.from}:${w.to}` : opening.period}:${opening.market}:${opening.compare}`}
      data={data}
      updated={updated}
      opening={{ period: opening.period, market: opening.market, compare: opening.compare, error: opening.error }}
      linked={linked}
    />
  );
}
