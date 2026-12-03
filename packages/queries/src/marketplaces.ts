// Which marketplaces this installation has: the one setting MPDASH_MARKETPLACES (`wb,ozon` by
// default, `ozon` or `wb`), read once when the process starts. Every part asks here – worker, queries,
// REST, MCP, bot and web; there is no other condition on the setting. No dependencies: the
// worker imports this file by its path.
import { setting } from '#marketplaces-setting';

export const ALL_MARKETPLACES = ['wb', 'ozon'] as const;
export type MarketplaceId = (typeof ALL_MARKETPLACES)[number];

/** Throws on an empty or unknown value: an installation with a typo must not start. */
export function parseMarketplaces(value: string | undefined): readonly MarketplaceId[] {
  if (value === undefined) return ALL_MARKETPLACES;
  const parts = value.split(',').map((s) => s.trim());
  const found = ALL_MARKETPLACES.filter((m) => parts.includes(m));
  if (found.length === 0 || found.length !== parts.length) {
    throw new Error(`${setting.name}: ${JSON.stringify(value)} is not allowed; use wb,ozon (both, the default), ozon or wb`);
  }
  return found;
}

/** The marketplaces of this installation, in the fixed order. */
export const MARKETPLACES: readonly MarketplaceId[] = parseMarketplaces(setting.value);

export const hasMarketplace = (m: MarketplaceId): boolean => MARKETPLACES.includes(m);

/** The only marketplace; null when the installation has both. */
export const ONLY_MARKETPLACE: MarketplaceId | null = MARKETPLACES.length === 1 ? (MARKETPLACES[0] ?? null) : null;

/** The parts of a text that are about a marketplace of this installation, joined. */
export function perMarketplace(texts: Partial<Record<MarketplaceId, string>>, separator = ''): string {
  return MARKETPLACES.flatMap((m) => texts[m] ?? []).join(separator);
}

/** «Wildberries и Ozon», «Ozon»: the names in a text. */
export const marketplaceNames = (separator: string): string => perMarketplace({ wb: 'Wildberries', ozon: 'Ozon' }, separator);
/** «WB и Ozon», «Ozon»: the same, as the screens name them. */
export const marketplaceShortNames = (separator: string): string => perMarketplace({ wb: 'WB', ozon: 'Ozon' }, separator);

/** An object with a field per marketplace: only those of this installation (the type keeps both, as by default). */
export function byMarketplace<T>(value: (m: MarketplaceId) => T): Record<MarketplaceId, T> {
  return Object.fromEntries(MARKETPLACES.map((m) => [m, value(m)])) as Record<MarketplaceId, T>;
}

/** ops.sync_run.source and ops.key_status.source -> its marketplace. */
const SOURCES: Readonly<Record<string, MarketplaceId>> = { wb: 'wb', ozon: 'ozon', ozon_perf: 'ozon' };
/** Service jobs that are about one marketplace only. */
const JOBS: Readonly<Record<string, MarketplaceId>> = { 'ops.check_keys': 'wb', 'qa.wb_finance_week': 'wb' };

/** The marketplace a source or a job of it belongs to; null – to none (marts, checks, service). */
export const marketplaceOfJob = (source: string, job = ''): MarketplaceId | null => JOBS[job] ?? SOURCES[source] ?? null;

/** Whether this installation runs and shows the job (or the source). */
export function jobEnabled(source: string, job = ''): boolean {
  const m = marketplaceOfJob(source, job);
  return m === null || hasMarketplace(m);
}

/**
 * One marketplace: the sources data_fresh_at counts – its own and the marts, the runs that bring
 * data. A check or a service run (qa, ops) is no data, and a stored one does not say which
 * marketplaces it looked at. null – both marketplaces: every source.
 */
export const FRESHNESS_SOURCES: readonly string[] | null = ONLY_MARKETPLACE ? [...Object.keys(SOURCES).filter((s) => jobEnabled(s)), 'mart'] : null;
