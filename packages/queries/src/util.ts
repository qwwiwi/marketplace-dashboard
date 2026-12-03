// Small shared helpers: numeric conversion, Moscow calendar dates, query-string friendly
// Zod fields (the same schema accepts JSON values from MCP and strings from a query string).
import { z } from 'zod';

import { MARKETPLACES, perMarketplace } from './marketplaces.ts';

/** numeric/bigint columns come from postgres.js as strings; null stays null. */
export function num(v: string | number | bigint | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Same as num() for columns that are never null (coalesced in SQL). */
export function num0(v: string | number | bigint | null | undefined): number {
  return num(v) ?? 0;
}

export function iso(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return (v instanceof Date ? v : new Date(v)).toISOString();
}

const MSK_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Moscow',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Calendar date (YYYY-MM-DD) in Moscow at the given instant. */
export function mskDate(at: Date): string {
  return MSK_DATE.format(at);
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Inclusive length of [from, to] in days. */
export function daysInclusive(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/** Date for SQL comparison with `date` columns (postgres.js returns date as Date at UTC midnight). */
export function dayOf(v: Date | string): string {
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function isRealDate(s: string): boolean {
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

export const IsoDate = z
  .string()
  // Years 2000..2099: the previous period of a 366-day range still stays in Postgres' range.
  .regex(/^20\d{2}-\d{2}-\d{2}$/, { message: 'date YYYY-MM-DD between 2000 and 2099' })
  .refine(isRealDate, { message: 'not a calendar date' })
  .meta({ description: 'Calendar date YYYY-MM-DD (Moscow time), years 2000..2099', example: '2026-11-20' });

const toBool = (v: unknown): unknown => (v === 'true' ? true : v === 'false' ? false : v);
// Up to 16 digits: Number.MAX_SAFE_INTEGER has 16; larger 16-digit values fail .max() of the
// field (they round to a number above it), longer strings stay strings and fail as non-numbers.
const toInt = (v: unknown): unknown => (typeof v === 'string' && /^-?\d{1,16}$/.test(v) ? Number(v) : v);

/** Boolean field: JSON true/false or the strings "true"/"false". */
export function boolParam() {
  return z.preprocess(toBool, z.boolean());
}

/** Integer field: JSON number or a decimal string. */
export function intParam(min: number, max: number) {
  return z.preprocess(toInt, z.number().int().min(min).max(max));
}

/** Comma-separated list ("a,b") or a JSON array, each item from the allowed set. */
export function listParam<const T extends readonly [string, ...string[]]>(allowed: T) {
  const split = (v: unknown): unknown =>
    typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter((s) => s.length > 0) : v;
  return z.preprocess(split, z.array(z.enum(allowed)).min(1).max(allowed.length));
}

/** «wb – Wildberries, ozon – Ozon»: the values of this installation. */
export const MARKETPLACE_VALUES = perMarketplace({ wb: 'wb – Wildberries', ozon: 'ozon – Ozon' }, ', ');

/** Only the marketplaces of this installation (marketplaces.ts); the type keeps both. */
export const Marketplace = z.enum(MARKETPLACES).meta({ description: `Marketplace: ${MARKETPLACE_VALUES}` });
export type Marketplace = z.infer<typeof Marketplace>;

/** z.object shape with the same schema under every key (typed, no casts at call sites). */
export function sameShape<const K extends readonly string[], S extends z.ZodType>(keys: K, s: S): { [P in K[number]]: S } {
  const out: Record<string, S> = {};
  for (const k of keys) out[k] = s;
  return out as { [P in K[number]]: S };
}

// Nullable reference: renders as anyOf [$ref, null] in OpenAPI 3.1 (.nullable() on a schema
// with an id renders as allOf, which rejects null).
export function orNull<S extends z.ZodType>(s: S) {
  return z.union([s, z.null()]);
}
