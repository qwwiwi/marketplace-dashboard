// Minimal 5-field cron (minute hour day-of-month month day-of-week) evaluated in Moscow time.
// Supports '*', numbers, lists 'a,b', ranges 'a-b' and steps '*/n', 'a-b/n'. Day-of-week 0-6
// (0 = Sunday, 7 is accepted as Sunday). If both day fields are restricted, either may match
// (classic cron). No dependency needed for this subset.
import { mskParts } from './time.ts';

interface Field {
  set: Set<number>;
  any: boolean;
}

const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(src: string, [lo, hi]: [number, number]): Field {
  const set = new Set<number>();
  for (const part of src.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`bad cron field: ${src}`);
    const step = m[4] ? Number(m[4]) : 1;
    let a = lo;
    let b = hi;
    if (m[1] !== '*') {
      a = Number(m[2]);
      b = m[3] !== undefined ? Number(m[3]) : m[4] ? hi : a;
    }
    if (a < lo || b > hi || a > b || step < 1) throw new Error(`bad cron field: ${src}`);
    for (let v = a; v <= b; v += step) set.add(v);
  }
  return { set, any: src === '*' };
}

export interface Cron {
  matches(d: Date): boolean;
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`bad cron: ${expr}`);
  const [mi, h, dom, mon, dow] = parts.map((p, i) => parseField(p, RANGES[i] ?? [0, 0])) as [Field, Field, Field, Field, Field];
  if (dow.set.has(7)) dow.set.add(0);
  return {
    matches(d: Date): boolean {
      const p = mskParts(d);
      if (!mi.set.has(p.minute) || !h.set.has(p.hour) || !mon.set.has(p.month)) return false;
      const domOk = dom.set.has(p.day);
      const dowOk = dow.set.has(p.weekday);
      if (dom.any && dow.any) return true;
      if (dom.any) return dowOk;
      if (dow.any) return domOk;
      return domOk || dowOk;
    },
  };
}
