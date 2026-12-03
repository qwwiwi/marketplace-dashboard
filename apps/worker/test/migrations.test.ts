// db/migrations: the ledger (ops.schema_migration) is keyed by file name and the files run in
// name order, so two branches with the same number would both apply in an order nobody
// chose. Numbers must be unique and without gaps, and docs/MIGRATIONS.md must list
// exactly the files and name the next free number. A number taken by a branch that is not
// merged yet may be missing only while the table names it as reserved.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const DIR = join(ROOT, 'db', 'migrations');
const DOC = join(ROOT, 'docs', 'MIGRATIONS.md');

const files = readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const numbers = files.map((f) => f.slice(0, 4));
/** Rows «| `NNNN` | зарезервирован | ...» of the table: no file here yet. */
const reserved = (): string[] => [...readFileSync(DOC, 'utf8').matchAll(/^\| `(\d{4})` \| зарезервирован \|/gm)].map((m) => m[1] ?? '');
const pad = (n: number): string => String(n).padStart(4, '0');

describe('db/migrations numbering', () => {
  it('every file is NNNN_name.sql and no number is used twice', () => {
    for (const f of files) expect(f).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
    const dupes = numbers.filter((n, i) => numbers.indexOf(n) !== i);
    expect(dupes).toEqual([]);
  });

  it('numbers run from 0001 without gaps, apart from the reserved ones', () => {
    // A reservation ends when its file arrives: a number is never both.
    expect(reserved().filter((n) => numbers.includes(n))).toEqual([]);
    const all = [...numbers, ...reserved()].sort();
    expect(all).toEqual(all.map((_n, i) => pad(i + 1)));
  });

  it('the header comment of a file names its own number', () => {
    for (const f of files) {
      const first = readFileSync(join(DIR, f), 'utf8').split('\n', 1)[0] ?? '';
      expect(first.startsWith(`-- ${f.slice(0, 4)}`), f).toBe(true);
    }
  });

  it('docs/MIGRATIONS.md lists exactly these files and the next free number', () => {
    const doc = readFileSync(DOC, 'utf8');
    const listed = [...doc.matchAll(/^\| `(\d{4})` \| `([^`]+)` \|/gm)].map((m) => [m[1], m[2]]);
    expect(listed).toEqual(files.map((f) => [f.slice(0, 4), f]));
    const next = /^Следующий свободный номер: `(\d{4})`/m.exec(doc)?.[1];
    expect(next).toBe(pad(files.length + reserved().length + 1));
  });
});
