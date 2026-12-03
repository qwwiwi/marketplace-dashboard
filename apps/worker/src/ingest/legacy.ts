// Collectors whose heartbeat has no «units» yet: the sets are built from the stored requests of one
// run. To be removed with the last such collector (this file, its test, the `legacy` branches of
// loop.ts and units.ts).
//
// The store keeps an answer that did not change once, under the run that brought it first. So a
// page missing in a run is either unchanged or was never fetched, and nothing tells which. Only a
// set with every page in its own run and with the proof of its end is complete; any other one
// waits for late pages and is then refused, with the data before it left as it is.
//
// The sets are built from the descriptions alone. Their answers are read only where every set is
// read (loop.ts, take): after the start was counted and the size was looked at.
import { createHash } from 'node:crypto';

import type { Batch, BatchMeta } from './outbox.ts';
import { answerOf, DATASETS, FANOUT_JOBS, isChain, listsOf, rowsOf, withoutPage, type Page, type Unit } from './units.ts';

export interface Beat {
  meta: BatchMeta;
  manifest: boolean;
}

/** Runs that have ended without a manifest. */
function endedRuns(all: readonly BatchMeta[], beats: readonly Beat[]): Map<string, BatchMeta[]> {
  const runs = new Map<string, BatchMeta[]>();
  for (const b of all) if (DATASETS[b.dataset]) runs.set(b.runId, [...(runs.get(b.runId) ?? []), b]);
  const inOrder = [...beats].sort((a, b) => a.meta.fetchedAt.getTime() - b.meta.fetchedAt.getTime());
  for (const [id, batches] of runs) {
    const last = Math.max(...batches.map((b) => b.fetchedAt.getTime()));
    const end = beats.find((b) => b.meta.runId === id) ?? inOrder.find((b) => b.meta.fetchedAt.getTime() >= last);
    if (!end || end.manifest) runs.delete(id);
  }
  return runs;
}

/** The last page says it is the last one, or every row of the stated total is there. */
function endProven(dataset: string, pages: readonly Page[]): boolean {
  const paging = DATASETS[dataset]?.paging;
  const last = pages.at(-1);
  if (!paging || !last || !isChain(pages, paging)) return false;
  const a = answerOf(last.json);
  if (['seller.stocks_fbs', 'seller.postings_fbo', 'seller.postings_fbs', 'seller.returns', 'seller.reviews'].includes(dataset)) return a.has_next === false;
  if (paging.next(a, rowsOf(last.json, paging.rows), last.batch.request).more === false) return true;
  const total = Number(a.total_items ?? a.total ?? NaN);
  return pages.reduce((n, p) => n + rowsOf(p.json, paging.rows).length, 0) >= total;
}

/** True when the answers of a set prove that it is whole. */
export function isComplete(job: string, batches: readonly Batch[]): boolean {
  const pages: Page[] = [];
  for (const batch of batches) {
    try {
      pages.push({ batch, json: JSON.parse(batch.text) as unknown });
    } catch {
      return true; // whole, but not readable: check() refuses it
    }
  }
  const first = pages[0];
  if (!first) return false;
  // That the cards cover the list is checked for every collector; the stocks are compared with the
  // products in loop.ts.
  if (job === 'ozon.products') return endProven('seller.product_list', pages.filter((p) => p.batch.dataset === 'seller.product_list'));
  const paging = DATASETS[first.batch.dataset]?.paging;
  return paging ? listsOf(pages, paging).every((list) => endProven(first.batch.dataset, list)) : true;
}

const earliest = (batches: readonly BatchMeta[]): Date => new Date(Math.min(...batches.flatMap((b) => [b.fetchedAt.getTime(), b.receivedAt.getTime()])));

/** The sets of the runs that have ended. */
export function legacyUnits(all: readonly BatchMeta[], beats: readonly Beat[]): Unit[] {
  return [...endedRuns(all, beats)].flatMap(([id, batches]) => build(id, batches));
}

function build(runId: string, batches: readonly BatchMeta[]): Unit[] {
  const groups = new Map<string, BatchMeta[]>();
  // A batch the directory holds twice (written again after a restore) is one answer.
  for (const b of new Map([...batches].sort((x, y) => x.seq - y.seq).map((b) => [b.key, b])).values()) {
    const ds = DATASETS[b.dataset];
    if (!ds) continue;
    // Pages of one list have one request apart from the page; a fanout is one set of all its lists.
    const group = `${ds.job} ${ds.paging && !FANOUT_JOBS.has(ds.job) ? withoutPage(b.request, ds.paging) : ''}`;
    groups.set(group, [...(groups.get(group) ?? []), b]);
  }
  return [...groups].map(([group, of]) => {
    const job = DATASETS[of[0]?.dataset ?? '']?.job ?? '';
    return {
      key: createHash('sha256').update(JSON.stringify(['legacy', runId, group])).digest('hex'),
      job,
      scope: job === 'ozon.finance' ? String(of[0]?.request.date ?? '') : '',
      mode: 'normal',
      fetchedAt: earliest(of),
      keys: of.map((b) => b.key),
      complete: true, // as far as the list of files goes: isComplete() looks at the answers
      forbidden: false,
      refusal: null,
      legacy: true,
    };
  });
}
