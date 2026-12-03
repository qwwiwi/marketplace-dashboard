// MPDASH_OZON_SOURCE=ingest: Ozon data comes from a collector on the seller's computer. Once a
// minute a pass looks at the outbox, takes the units of its heartbeats in the order of fetching and
// runs the unchanged job of each one on the stored answers (replay.ts); then the marts of the
// touched days are computed. What happens to a unit, once and for all (ops.ingest_unit.status):
//   applied   its rows are in core and the marts follow them;
//   stale     newer data of the same kind is already there: nothing is changed back;
//   skipped   the job had nothing to do (no subscription, no skus asked);
//   refused   it cannot be trusted or never came completely: the reason is on the status screen. An
//             incomplete set must never reach a job: a missing page would read as «not sold», «not in
//             stock», «not charged». Where the job itself gives up on a later page, the pages before
//             it are in core, as on the API path, and the marts follow them.
// The newer answer wins. A history window that comes late fills the days nobody had. Then every newer
// unit of its job is loaded once more from ops.ingest_batch, in the order of fetching and once for
// all the windows of a pass, so that core is as if everything had come in order. Only then the marts
// follow, on the windows and on every other day a row was on or went to. (A guard on every row would
// need the time of fetching in core and in every job; this way they stay as they are.)
// Rows on any day may get another product (ozon-sku.ts). The marts of these days are queued by the
// job that links them, as on the API path, and a pass ends with that queue.
import { runNextBackfill } from '../backfill.ts';
import { writeCursor } from '../db/index.ts';
import { probeError, type ErrorCode } from '../errors.ts';
import { log } from '../log.ts';
import { runJob, type RunResult, type WorkerDeps } from '../runner.ts';
import { ozonAccrualTypes } from '../sources/ozon/schemas.ts';
import { addDays, mskDate } from '../time.ts';
import { ensureNoOtherCabinet } from './cabinet.ts';
import { isComplete, legacyUnits, type Beat } from './legacy.ts';
import { isObject, OutboxReader, type BatchMeta } from './outbox.ts';
import { ozonClients, refusingFetch, tapeFetch, virtualClock } from './replay.ts';
import {
  addMovedDays, beginPutBack, beginUnit, bytesOf, daysInCore, dropUnused, endUnit, importBatches, keepRefusals, loadBatches, markWriting, newerLost, newestApplied,
  refusalsNotShown, saveNotBack, saveUnit, shownRun, unitRows, waitingSince, writtenOver,
  type Outcome, type UnitReason, type UnitRow,
} from './store.ts';
import { check, JOB_MODE, JOB_ORDER, mergeDays, rowsOf, STOCK_SKUS, TYPES_JOB, unitsOf, type Page, type Unit } from './units.ts';

const HEARTBEAT = 'relay.heartbeat';
/** Answers that have not all arrived by then will not come. */
const WAIT_MS = 24 * 60 * 60_000;
const MAX_ATTEMPTS = 5;
/** A unit that could not be put back so often is tried again at this distance: it is never given up. */
const PUT_BACK_MS = 60 * 60_000;
/**
 * Largest unit, unpacked, for the 1200 MB heap of the worker (deploy/shared/compose.yml). Measured at
 * these sizes: 770 MB of heap for postings, read page by page, 890 MB for analytics, held as a whole
 * (187 MB of it run out of memory). 90 days of 1000 products are 30 MB of analytics, 60 000 orders 160 MB.
 */
const maxBytes = (job: string): number => (job.startsWith('ozon.postings') ? 160 : 100) * 1024 * 1024;
/** Oldest day of a window: the marts of a date from a broken clock would take hours. */
const MAX_DAYS_BACK = 3 * 366;
/** Failures of the worker's own side: the same unit may go through a minute later. */
const RETRY: ReadonlySet<ErrorCode> = new Set(['db_error', 'timeout', 'cancelled', 'internal']);
const LOCK = 'mpdash.ingest';
const MART_DAYS = 31;
/** Jobs of a window of days: the next regular window covers the same days again. */
const WINDOW_JOBS: ReadonlySet<string> = new Set(['ozon.postings_fbo', 'ozon.postings_fbs', 'ozon.analytics', 'ozon.returns', 'ozon.reviews']);
/** The other jobs find their products by sku or id. */
const WITHOUT_PRODUCTS: ReadonlySet<string> = new Set([TYPES_JOB, 'ozon.key_expiry', 'ozon.products']);

/** Run code of a refused unit; the status screen shows the reason's own words (0031, 0033). */
const REASON_CODE: Readonly<Record<UnitReason, ErrorCode>> = {
  incomplete: 'bad_response',
  unproven: 'bad_response',
  missing_batches: 'timeout',
  request_mismatch: 'bad_response',
  bad_answer: 'bad_response',
  too_big: 'bad_response',
  no_types: 'bad_response',
  no_products: 'bad_response',
  forbidden: 'auth_failed',
  keys_missing: 'auth_failed',
  keys_invalid: 'auth_failed',
  failed: 'internal',
  not_back: 'internal',
};

/** The dependencies of an ingest worker: no Ozon key, no way to Ozon, no Ozon job of its own. */
export function ingestDeps(base: Omit<WorkerDeps, 'ozon' | 'ozonPerf'>, accountKey: string): WorkerDeps {
  return { ...base, ...ozonClients(refusingFetch), ozonAccountKey: () => accountKey, ozonIngest: true };
}

export class Ingest {
  private readonly deps: WorkerDeps;
  private readonly outbox: OutboxReader;
  /** Units of the heartbeats already read. */
  private readonly beats = new WeakMap<BatchMeta, Beat & { units: Unit[] }>();
  /** Units without a manifest whose end these keys do not prove: not read again until another page comes. */
  private readonly unproven = new Map<string, string>();
  /** What is stored of the units of this pass. */
  private known = new Map<string, UnitRow>();
  /** Units that need no look any more. */
  private readonly done = new Set<string>();
  private stopped = false;

  constructor(deps: WorkerDeps, dir: string) {
    this.deps = deps;
    this.outbox = new OutboxReader(dir);
  }

  stop(): void {
    this.stopped = true;
  }

  /** One look at the outbox. True when something was settled (another look may settle more). */
  async pass(): Promise<boolean> {
    const lock = await this.deps.sql.reserve();
    try {
      const got = await lock<{ ok: boolean }[]>`select pg_try_advisory_lock(hashtext(${LOCK})) as ok`;
      if (!got[0]?.ok) return false;
      try {
        return await this.locked();
      } finally {
        await lock`select pg_advisory_unlock(hashtext(${LOCK}))`;
      }
    } finally {
      lock.release();
    }
  }

  private async locked(): Promise<boolean> {
    const { sql } = this.deps;
    await ensureNoOtherCabinet(sql, this.deps.ozonAccountKey?.() ?? '');
    // From now on a day without an ad report is unknown, not free of spend (ops.ozon_ads_unknown).
    await writeCursor(sql, 'ozon', 'ingest', 0, {});
    const units = await this.openUnits();
    let settled = 0;
    const refused: { unit: Unit; reason: UnitReason }[] = [];
    /** Runs of this pass that stand for the units waiting for products, one per job. */
    const waiting = new Map<string, number>();
    for (const open of units) {
      if (this.stopped) return false;
      const { unit, o } = await this.attempt(open, () => this.take(open));
      if (o.status === 'refused' && o.runId === undefined) {
        // Recorded below: a run of its own, after the runs of this pass, so that they do not hide it.
        refused.push({ unit, reason: o.reason ?? 'failed' });
        continue;
      }
      if (o.status === 'waiting' && o.reason === 'no_products' && !this.known.get(unit.key)?.run_id) {
        o.runId = waiting.get(unit.job) ?? (await this.record(unit, 'skipped', null));
        waiting.set(unit.job, o.runId);
      }
      await saveUnit(sql, unit, o, this.deps.now());
      if (o.status === 'waiting') continue;
      settled += 1;
      this.note(unit, o);
    }
    const late = (await this.expired()).filter((x) => !refused.some((r) => r.unit.key === x.unit.key));
    settled += await this.refuse([...refused, ...late]);
    // The answers of units that wait to be put back are still needed, however long that takes.
    if (await this.follow()) await dropUnused(sql);
    while (!this.stopped && (await runNextBackfill(this.deps, 'mart.recompute'))?.status === 'ok') {
      // until no month is left that can be computed now
    }
    return settled > 0;
  }

  /**
   * Work on one unit with a border around it: what goes wrong is its own failure, and the units after
   * it go on. Only a database that cannot be written to ends the pass.
   */
  private async attempt(unit: Unit, work: () => Promise<Outcome>): Promise<{ unit: Unit; o: Outcome }> {
    const { sql } = this.deps;
    let n: number;
    try {
      n = await beginUnit(sql, unit, this.deps.now());
    } catch (e) {
      if (!isBadValue(e)) throw e;
      // Its own fields cannot be stored: the refusal is noted without them.
      return { unit: { ...unit, keys: [], scope: '', fetchedAt: this.deps.now() }, o: { status: 'refused', reason: 'bad_answer' } };
    }
    if (n > MAX_ATTEMPTS) return { unit, o: { status: 'refused', reason: 'failed' } };
    let o: Outcome;
    try {
      o = await work();
    } catch (e) {
      probeError(e);
      o = isBadValue(e) ? { status: 'refused', reason: 'bad_answer' } : { status: 'waiting', reason: 'failed', attempt: true };
    }
    if (!o.attempt) await endUnit(sql, unit);
    else if (n >= MAX_ATTEMPTS) o = { ...o, status: 'refused' };
    return { unit, o };
  }

  /** Units of all heartbeats in the outbox that are not settled, in the order they are applied. */
  private async openUnits(): Promise<Unit[]> {
    try {
      this.outbox.scan();
    } catch (e) {
      log('ingest.unreadable');
      throw e;
    }
    const all = this.outbox.all();
    const beats = all.filter((b) => b.dataset === HEARTBEAT).flatMap((b) => this.heartbeat(b) ?? []);
    const units = [...beats.flatMap((b) => b.units), ...legacyUnits(all, beats)];
    return this.inOrder(new Map(units.filter((u) => !this.done.has(u.key)).map((u) => [u.key, u])));
  }

  /** Null while its answer is not completely there. */
  private heartbeat(meta: BatchMeta): (Beat & { units: Unit[] }) | null {
    const known = this.beats.get(meta);
    if (known) return known;
    const text = this.outbox.read(meta.key)?.text;
    if (text === undefined) return null;
    const payload = parse(text);
    const beat = { meta, manifest: isObject(payload) && Array.isArray(payload.units), units: unitsOf(meta, payload) ?? [] };
    this.beats.set(meta, beat);
    return beat;
  }

  private async inOrder(seen: Map<string, Unit>): Promise<Unit[]> {
    const { sql } = this.deps;
    this.known = await unitRows(sql, [...seen.keys()]);
    for (const r of this.known.values()) {
      if (r.status === 'waiting') continue;
      this.done.add(r.unit_key);
      seen.delete(r.unit_key);
    }
    const rank = (u: Unit): number => JOB_ORDER.indexOf(u.job);
    const units = [...seen.values()].sort((a, b) => a.fetchedAt.getTime() - b.fetchedAt.getTime() || rank(a) - rank(b));
    // The dictionary first, whenever it came. In an empty cabinet the products too: the others wait
    // for them (take).
    const first = (u: Unit): boolean => u.job === TYPES_JOB;
    const products = (await this.hasProducts()) ? undefined : units.find((u) => u.job === 'ozon.products' && u.complete);
    return [...units.filter(first), ...(products ? [products] : []), ...units.filter((u) => !first(u) && u !== products)];
  }

  private async hasProducts(): Promise<boolean> {
    return (await this.deps.sql`select 1 from core.product where marketplace = 'ozon' limit 1`).length > 0;
  }

  /** Settles one unit, or says what it waits for. Nothing is written before every check passed. */
  private async take(u: Unit): Promise<Outcome> {
    const { sql } = this.deps;
    const newest = await newestApplied(sql, u.job, u.scope);
    const replaced = newest !== null && u.fetchedAt.getTime() < newest.at.getTime();
    // A history window was asked for its own days: it is applied whenever it comes, and the newer
    // units of these days after it (follow). A date of the ledger has one state, and the newer
    // answer holds it.
    if (replaced && !(u.mode === 'backfill' && WINDOW_JOBS.has(u.job))) return { status: 'stale' };
    if (u.refusal) return { status: 'refused', reason: u.refusal };
    if (u.forbidden && u.job === 'ozon.reviews') {
      const day = mskDate(u.fetchedAt);
      return this.run(u, [], { params: { from: day, to: day } }, {});
    }
    if (!u.complete) return { status: 'refused', reason: 'incomplete' };
    // Without a manifest nobody says that no page will come any more.
    const pagesOf = u.keys.join(' ');
    if (u.legacy && this.unproven.get(u.key) === pagesOf) return { status: 'waiting', reason: 'incomplete' };
    if ((await importBatches(sql, this.outbox, u.keys)) > 0) return { status: 'waiting', reason: 'missing_batches' };

    const early = !WITHOUT_PRODUCTS.has(u.job) && !(await this.hasProducts());
    // Checked once, then it only waits: its answers are not read again every minute.
    if (early && this.known.get(u.key)?.reason === 'no_products') return { status: 'waiting', reason: 'no_products' };
    if ((await bytesOf(sql, u.keys)) > maxBytes(u.job)) return { status: 'refused', reason: 'too_big' };
    const batches = await loadBatches(sql, u.keys);
    if (u.legacy && !isComplete(u.job, batches)) {
      this.unproven.set(u.key, pagesOf);
      return { status: 'waiting', reason: 'incomplete' };
    }
    const c = check(u, batches);
    if ('refuse' in c) {
      const status = c.refuse === 'no_products' ? 'skipped' : c.refuse === 'incomplete' && u.legacy ? 'waiting' : 'refused';
      return { status, reason: c.refuse };
    }
    if (u.job === TYPES_JOB) return typesOf(c.pages) ? { status: 'applied' } : { status: 'refused', reason: 'bad_answer' };
    const fetched = mskDate(u.fetchedAt);
    if (c.from !== null && (c.from > fetched || c.from < addDays(fetched, -MAX_DAYS_BACK))) return { status: 'refused', reason: 'request_mismatch' };
    const to = c.to !== null && c.to > fetched ? fetched : c.to;
    // The job would drop the figures of unknown skus and leave the orders without their product.
    if (early) return { status: 'waiting', reason: 'no_products' };
    // What is newer must be there to be put back over this one.
    if (WINDOW_JOBS.has(u.job) && (await newerLost(sql, u))) return { status: 'stale' };
    let types: string | undefined;
    if (u.job === 'ozon.finance') {
      // Without the dictionary a charge would get a made-up category.
      const latest = await newestApplied(sql, TYPES_JOB, '');
      if (latest) await importBatches(sql, this.outbox, latest.keys);
      types = latest ? (await loadBatches(sql, latest.keys))[0]?.text : undefined;
      if (types === undefined) return { status: 'waiting', reason: 'no_types' };
    }
    let params = c.params;
    if (STOCK_SKUS[u.job] !== undefined) {
      const asked = new Set(params.skus);
      const cards = await this.cards();
      // Without a manifest: the skus of the latest product cards are the ones a whole set asks about.
      if (u.legacy && !(cards && [...cards.values()].flat().every((s) => asked.has(s)))) return { status: 'waiting', reason: 'incomplete' };
      // What the cabinet has no more is asked about no more: for the job it is asked and not in stock.
      for (const s of await this.leftSkus(cards)) asked.add(s);
      if (await this.notAsked(u, asked)) return { status: 'refused', reason: 'incomplete' };
      params = { ...params, skus: [...asked] };
    }
    if (c.from !== null && to !== null) await markWriting(sql, u, c.from, to);
    return this.run(u, c.pages, { params, from: c.from, to }, types === undefined ? {} : { types });
  }

  /** Runs the job on the unit: the clock stands at the time of fetching. */
  private async run(
    u: Unit,
    pages: readonly Page[],
    c: { params?: object; from?: string | null; to?: string | null },
    tape: { types?: string },
  ): Promise<Outcome> {
    const fetch = tapeFetch({ pages, forbidden: u.forbidden, ...tape });
    const at = (): Date => u.fetchedAt;
    const { from, to } = c;
    // The days the rows are on now and the ones they are on afterwards, whatever becomes of the job.
    const moved = async (): Promise<void> => {
      if (from && to) await addMovedDays(this.deps.sql, u, (await daysInCore(this.deps.sql, u.job, pages)).filter((d) => d < from || d > to));
    };
    await moved();
    const r = await runJob({ ...this.deps, ...ozonClients(fetch, virtualClock(u.fetchedAt)), now: at, finishedAt: at }, u.job, JOB_MODE[u.mode], c.params ?? {});
    await moved();
    const o = outcome(u, r, { from: from ?? null, to: to ?? null });
    // The job ended before the last page: without a run of its own the refusal gets an error run.
    return (o.status === 'loaded' || o.status === 'applied') && fetch.unread() ? { status: 'refused', reason: 'incomplete' } : o;
  }

  /**
   * True when the job would zero a stock the collector has not asked about. Ozon's warehouses are
   * added up over the skus of a product, so every sku counts; the seller's own stock is one number per
   * product, whichever of its skus is asked. A product with no sku asked can lose only a row of the
   * same day: the job does not touch its older ones.
   */
  private async notAsked(u: Unit, asked: ReadonlySet<string>): Promise<boolean> {
    const own = u.job === 'ozon.stocks_fbs';
    const rows = await this.deps.sql`
      with sku as (
        select r.product_id, r.ref_value = any(${[...asked]}::text[]) as asked
        from core.product_ref r join core.product p on p.id = r.product_id and p.marketplace = 'ozon'
        where r.ref_type = 'ozon_sku')
      select 1
      from (select product_id, bool_or(asked) as in_part from sku group by product_id having not case when ${own}::boolean then bool_or(asked) else bool_and(asked) end) p
      join lateral (select max(m.snapshot_date) as d from core.stock_snapshot m
                    where m.product_id = p.product_id and m.seller_warehouse = ${own}::boolean) l on true
      join core.stock_snapshot s on s.product_id = p.product_id and s.seller_warehouse = ${own}::boolean and s.snapshot_date = l.d
      where (p.in_part or s.snapshot_date = ${mskDate(u.fetchedAt)})
        and (s.available <> 0 or coalesce(s.in_way_from_client, 0) <> 0 or coalesce(s.reserved, 0) <> 0)
      limit 1`;
    return rows.length > 0;
  }

  /** Skus by product id of the latest product list (none for a product whose card did not come); null: its answers are gone. */
  private async cards(): Promise<Map<string, string[]> | null> {
    const { sql } = this.deps;
    const out = new Map<string, string[]>();
    const latest = await newestApplied(sql, 'ozon.products', '');
    if (!latest) return out;
    if ((await importBatches(sql, this.outbox, latest.keys)) > 0) return null;
    for (const b of await loadBatches(sql, latest.keys)) {
      for (const i of rowsOf(parse(b.text), 'items')) {
        if (!isObject(i)) continue;
        const card = b.dataset === 'seller.product_info';
        const id = String(card ? i.id : i.product_id);
        out.set(id, [...(out.get(id) ?? []), ...(card ? skusOfCard(i) : [])]);
      }
    }
    return out;
  }

  /** Known skus the cabinet has no more: the product is not in the list, or its card names others. */
  private async leftSkus(cards: ReadonlyMap<string, readonly string[]> | null): Promise<string[]> {
    if (!cards || cards.size === 0) return [];
    const refs = await this.deps.sql<{ sku: string; id: string }[]>`
      select r.ref_value as sku, p.external_id as id
      from core.product_ref r join core.product p on p.id = r.product_id and p.marketplace = 'ozon'
      where r.ref_type = 'ozon_sku'`;
    return refs.flatMap(({ sku, id }) => {
      const now = cards.get(id);
      return now === undefined || (now.length > 0 && !now.includes(sku)) ? [sku] : [];
    });
  }

  /** Units that have waited too long, whether their heartbeat is still there or not. */
  private async expired(): Promise<{ unit: Unit; reason: UnitReason }[]> {
    const rows = await waitingSince(this.deps.sql, new Date(this.deps.now().getTime() - WAIT_MS));
    // Only a set without a manifest waits as incomplete: nobody can tell «not changed» from «not sent».
    return rows.map((r) => ({ reason: r.reason === 'incomplete' ? 'unproven' : (r.reason ?? 'missing_batches'), unit: unitOfRow(r) }));
  }

  /** A run that stands for units no job has run on: the status screen shows the reason of the units. */
  private async record(unit: Unit, status: 'partial' | 'error' | 'skipped', error: ErrorCode | null): Promise<number> {
    const job = unit.job === TYPES_JOB ? 'ozon.finance' : unit.job;
    const ins = await this.deps.sql<{ id: string }[]>`
      insert into ops.sync_run (source, job, mode, status, error, finished_at)
      values ('ozon', ${job}, ${JOB_MODE[unit.mode]}, ${status}, ${error}, now())
      returning id`;
    return Number(ins[0]?.id ?? 0);
  }

  /**
   * One run per job stands for the units refused in this pass. A unit whose data was replaced by a
   * newer one in the same pass is only stale: the seller has nothing to do about it.
   */
  private async refuse(list: readonly { unit: Unit; reason: UnitReason }[]): Promise<number> {
    const { sql } = this.deps;
    const runs = new Map<string, number>();
    const newestFirst = [...list].sort((a, b) => b.unit.fetchedAt.getTime() - a.unit.fetchedAt.getTime());
    for (const { unit, reason } of newestFirst) {
      const newest = unit.mode === 'backfill' && WINDOW_JOBS.has(unit.job) ? null : await newestApplied(sql, unit.job, unit.scope);
      let o: Outcome = { status: 'stale', reason };
      if (!newest || newest.at.getTime() <= unit.fetchedAt.getTime()) {
        const job = unit.job === TYPES_JOB ? 'ozon.finance' : unit.job;
        let runId = runs.get(job);
        if (runId === undefined) {
          // A day of the ledger that was not read to the end is a partial run, as on the API path;
          // a set that cannot be proven whole is no error either.
          const partial = reason === 'unproven' || (unit.job === 'ozon.finance' && reason === 'incomplete');
          runId = await this.record(unit, partial ? 'partial' : 'error', partial ? null : REASON_CODE[reason]);
          runs.set(job, runId);
        }
        o = { status: 'refused', reason, runId };
      }
      await saveUnit(sql, unit, o, this.deps.now());
      this.note(unit, o);
    }
    return list.length;
  }

  /**
   * What follows the jobs: newer units an older one has written over are loaded once more, then the
   * marts of all touched days. Whatever stops it, the next pass goes on from what is stored. A job
   * that cannot put a unit back waits with its marts, and the others go on. True when none waits.
   */
  private async follow(): Promise<boolean> {
    const { sql } = this.deps;
    const waiting: string[] = [];
    for (const job of WINDOW_JOBS) if (!(await this.putBackAll(job))) waiting.push(job);
    if (this.stopped) return false;
    await this.refuse((await refusalsNotShown(sql, waiting)).map((r) => ({ unit: unitOfRow(r), reason: r.reason ?? 'failed' })));
    const rows = await sql<{ unit_key: string; day_from: string; day_to: string; moved: string[] }[]>`
      select unit_key, day_from::text, day_to::text, moved_days::text[] as moved from ops.ingest_unit
      where status in ('loaded', 'refused', 'stale') and day_from is not null and job <> all(${waiting}::text[])`;
    const days = rows.flatMap((r) => [{ from: r.day_from, to: r.day_to }, ...r.moved.map((d) => ({ from: d, to: d }))]);
    for (const w of mergeDays(days, MART_DAYS)) {
      if (this.stopped || (await runJob(this.deps, 'mart.recompute', 'hourly', w)).status !== 'ok') return waiting.length === 0;
    }
    if (rows.length > 0) {
      await sql`
        update ops.ingest_unit set updated_at = now(), moved_days = '{}',
          status = case when status = 'loaded' then 'applied' else status end,
          day_from = case when status = 'loaded' then day_from end,
          day_to = case when status = 'loaded' then day_to end
        where status in ('loaded', 'refused', 'stale') and unit_key = any(${rows.map((r) => r.unit_key)}::text[])`;
    }
    return waiting.length === 0;
  }

  /** False while a unit of the job is not back: the ones after it must follow it, not go before. */
  private async putBackAll(job: string): Promise<boolean> {
    const { sql } = this.deps;
    for (;;) {
      if (this.stopped) return false;
      const row = await writtenOver(sql, job);
      if (!row) return true;
      await keepRefusals(sql, job);
      const due = row.reason !== 'not_back' || row.attempts < MAX_ATTEMPTS || row.updated_at.getTime() <= this.deps.now().getTime() - PUT_BACK_MS;
      if (due && (await this.putBack(row))) continue;
      // On the screen until it is back, also over the runs of newer units.
      const shown = await unitRows(sql, [row.unit_key]).then((m) => m.get(row.unit_key));
      if (shown?.reason !== 'not_back' || Number(shown.run_id) !== (await shownRun(sql, job))) {
        await saveNotBack(sql, row.unit_key, await this.record(unitOfRow(row), 'error', REASON_CODE.not_back));
      }
      return false;
    }
  }

  /** Loads an applied unit once more. False when it has to be tried again. */
  private async putBack(row: UnitRow): Promise<boolean> {
    const { sql } = this.deps;
    const u = unitOfRow(row);
    const days = { from: row.day_from ?? '', to: row.day_to ?? '' };
    await beginPutBack(sql, u, this.deps.now());
    let o: Outcome;
    try {
      if ((await importBatches(sql, this.outbox, u.keys)) > 0) o = { status: 'waiting', reason: 'missing_batches' };
      else {
        const c = check(u, await loadBatches(sql, u.keys));
        o = 'refuse' in c ? { status: 'waiting', reason: c.refuse } : await this.run(u, c.pages, { params: c.params, ...days }, {});
      }
    } catch (e) {
      probeError(e);
      o = { status: 'waiting', reason: 'failed' };
    }
    if (o.status !== 'loaded') {
      if (o.runId) await saveNotBack(sql, u.key, o.runId);
      log('ingest.unit', { job: u.job, unit_status: 'waiting', unit_reason: o.reason ?? 'not_back' });
      return false;
    }
    // After everything else: a start that did not come to its end is made once more.
    await saveUnit(sql, u, o, this.deps.now());
    await markWriting(sql, u, days.from, days.to);
    this.note(u, o);
    return true;
  }

  private note(u: Unit, o: Outcome): void {
    if (o.status !== 'waiting') {
      this.done.add(u.key);
      this.unproven.delete(u.key);
    }
    log('ingest.unit', { job: u.job, unit_status: o.status, ...(o.reason ? { unit_reason: o.reason } : {}) });
  }
}

/** Postgres can never hold such a value (errors of class 22), or it is none at all (a date out of range). */
function isBadValue(e: unknown): boolean {
  return e instanceof RangeError || (e instanceof Error && e.name === 'PostgresError' && 'code' in e && String(e.code).startsWith('22'));
}

/** A unit from its row. It has passed the check of its own collector; the one that asks less will do. */
function unitOfRow(r: UnitRow): Unit {
  return {
    key: r.unit_key, job: r.job, scope: r.scope, mode: r.mode, fetchedAt: r.fetched_at, keys: r.keys,
    complete: true, forbidden: false, refusal: null, legacy: true,
  };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function skusOfCard(card: Record<string, unknown>): string[] {
  const sources = Array.isArray(card.sources) ? card.sources.map((s) => (isObject(s) ? s.sku : null)) : [];
  return [card.sku, ...sources].filter((s) => s !== null && s !== undefined && s !== 0 && s !== '').map(String);
}

function typesOf(pages: readonly Page[]): boolean {
  const t = ozonAccrualTypes.safeParse(pages[0]?.json);
  return t.success && t.data.accrual_types.length > 0;
}

/** What the run of a job says about its unit. */
function outcome(u: Unit, r: RunResult, days: { from: string | null; to: string | null }): Outcome {
  const run = { runId: r.runId };
  if (r.lockBusy) return { status: 'waiting' };
  if (r.status === 'skipped') return { status: 'skipped', reason: u.forbidden ? 'forbidden' : 'no_products', ...run };
  // The answer was read and stored; that the key has expired is what it says.
  if (r.error === 'key_expired') return { status: 'applied', ...run };
  if (r.error !== null) {
    if (!RETRY.has(r.error)) return { status: 'refused', reason: 'bad_answer', ...run };
    return { status: 'waiting', reason: 'failed', attempt: true, ...run };
  }
  if (r.status === 'partial' && u.job === 'ozon.finance') return { status: 'refused', reason: 'incomplete', ...run };
  return days.from === null ? { status: 'applied', ...run } : { status: 'loaded', ...run, ...days };
}
