// Why an answer failed its Zod schema, safe for ops.sync_run.error_detail: issue paths (array
// indexes folded into `[]`), issue codes, expected types from the schema and the JSON type that
// arrived, the number of failing rows and the first failing row index. Never a value of the
// answer, never a message of Zod (messages may quote input), never an unknown object key.
import type { z } from 'zod';

import { DETAIL_MAX } from './error-detail.ts';

type Issue = z.core.$ZodIssue;
type Segment = PropertyKey;

interface Leaf {
  path: readonly Segment[];
  code: string;
  expected: string | null;
}

/** What a single issue says the schema wanted; only schema-side facts, no input. */
function expectedOf(i: Issue): string | null {
  switch (i.code) {
    case 'invalid_type':
      return i.expected;
    case 'invalid_format':
      return `string(${i.format})`;
    case 'too_small':
      return `${i.origin} >= ${String(i.minimum)}`;
    case 'too_big':
      return `${i.origin} <= ${String(i.maximum)}`;
    default:
      return null;
  }
}

function depth(leaves: readonly Leaf[]): number {
  return Math.max(-1, ...leaves.map((l) => l.path.length));
}

/**
 * Flattens unions: the branch that got deepest into the input is the one meant (an array of
 * rows rather than the {data: [...]} wrapper). Branches that fail at the same depth – one
 * field with several accepted types – become one invalid_union leaf listing what each accepts.
 */
function flatten(issues: readonly Issue[], prefix: readonly Segment[]): Leaf[] {
  const out: Leaf[] = [];
  for (const i of issues) {
    const path = [...prefix, ...i.path];
    if (i.code !== 'invalid_union' || i.errors.length === 0) {
      out.push({ path, code: i.code, expected: expectedOf(i) });
      continue;
    }
    const branches = i.errors.map((b) => flatten(b, path));
    const best = Math.max(...branches.map(depth));
    const deepest = branches.filter((b) => depth(b) === best);
    if (deepest.length === 1 && best > path.length) {
      out.push(...(deepest[0] ?? []));
      continue;
    }
    const accepted = [...new Set(deepest.flat().map((l) => l.expected ?? l.code))];
    out.push({ path, code: 'invalid_union', expected: accepted.join('|') });
  }
  return out;
}

const NAME = /^[A-Za-z_$][A-Za-z0-9_$-]{0,39}$/;

/** `$.data[].penalty`: indexes as `[]`, digit keys (record ids) as `{}`, anything else odd as `?`. */
function pathKey(path: readonly Segment[]): string {
  let s = '$';
  for (const seg of path) {
    if (typeof seg === 'number') s += '[]';
    else if (typeof seg === 'string' && /^\d+$/.test(seg)) s += '.{}';
    else if (typeof seg === 'string' && NAME.test(seg)) s += `.${seg}`;
    else s += '.?';
  }
  return s;
}

function at(input: unknown, path: readonly Segment[]): unknown {
  let v = input;
  for (const seg of path) {
    if (v === null || typeof v !== 'object') return undefined;
    v = (v as Record<PropertyKey, unknown>)[seg];
  }
  return v;
}

/** The JSON type of what arrived – the type only. */
function typeOf(v: unknown): string {
  if (v === undefined) return 'missing';
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

interface Group {
  key: string;
  rows: Set<number>;
  first: number | null;
}

/** One line for error_detail, at most DETAIL_MAX characters. */
export function schemaDetail(error: z.ZodError, input: unknown): string {
  const leaves = flatten(error.issues, []);
  const groups = new Map<string, Group>();
  const failing = new Set<number>();
  let total: number | null = null;
  for (const l of leaves) {
    const rowAt = l.path.findIndex((seg) => typeof seg === 'number');
    const row = rowAt >= 0 ? (l.path[rowAt] as number) : null;
    if (row !== null) {
      failing.add(row);
      const list = at(input, l.path.slice(0, rowAt));
      if (Array.isArray(list)) total = list.length;
    }
    const expected = l.expected === null ? '' : ` expected ${l.expected}`;
    const key = `${pathKey(l.path)} ${l.code}${expected} got ${typeOf(at(input, l.path))}`;
    const g = groups.get(key) ?? { key, rows: new Set<number>(), first: null };
    if (row !== null) {
      g.rows.add(row);
      g.first = g.first === null ? row : Math.min(g.first, row);
    }
    groups.set(key, g);
  }
  const head =
    failing.size > 0
      ? `schema: ${failing.size} of ${total ?? '?'} rows fail, ${leaves.length} issues`
      : `schema: ${leaves.length} issues`;
  const parts = [...groups.values()]
    .sort((a, b) => b.rows.size - a.rows.size || (a.first ?? 0) - (b.first ?? 0))
    .map((g) => (g.first === null ? g.key : `${g.key} rows ${g.rows.size} first ${g.first}`));
  let out = head;
  for (const p of parts) {
    if (out.length + 2 + p.length > DETAIL_MAX) break;
    out += `; ${p}`;
  }
  return out.slice(0, DETAIL_MAX);
}
