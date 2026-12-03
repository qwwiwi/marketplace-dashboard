'use client';

// The wheel of own dates: day, month and year
// columns that snap to a row; the row under the band is the chosen one. A swipe, a tap on a row
// and the arrow keys choose; a day after today cannot be chosen.
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';

import { clampDay, type DayParts, daysIn, FIRST_YEAR, partsOf } from '@/lib/wheel-date.ts';

/** Height of a row, as in the stylesheet. */
const ROW = 32;
/** A scroll that rests this long has ended, ms (iOS has no `scrollend` everywhere). */
const REST_MS = 140;

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

interface Row {
  value: number;
  label: string;
  off: boolean;
}

function Column({ label, rows, value, onPick }: { label: string; rows: Row[]; value: number; onPick: (v: number) => void }) {
  const list = useRef<HTMLOListElement>(null);
  const rest = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The column is being scrolled: its position is the finger's, not ours. */
  const moving = useRef(false);
  const id = useId();
  const chosen = Math.max(0, rows.findIndex((r) => r.value === value));
  const latest = useRef(chosen);
  latest.current = chosen;

  // A value set from outside the column (a tap, a key, a shorter month) moves the list. A
  // scrolling column is left alone: the effect runs a frame late, and a write to scrollTop
  // would stop the momentum of an iPhone. A passive effect on purpose: it runs after the
  // layout effect that opens the dialog; a closed one cannot be scrolled.
  useEffect(() => {
    const el = list.current;
    if (el && !moving.current && Math.round(el.scrollTop / ROW) !== chosen) el.scrollTop = chosen * ROW;
  }, [chosen]);
  useEffect(() => () => clearTimeout(rest.current), []);

  const pick = (i: number): void => {
    const row = rows[i];
    if (row && !row.off && i !== chosen) onPick(row.value);
  };
  const scrolled = (): void => {
    const el = list.current;
    if (!el) return;
    moving.current = true;
    pick(Math.round(el.scrollTop / ROW));
    clearTimeout(rest.current);
    // Resting away from the chosen row (one that cannot be chosen): back to it.
    rest.current = setTimeout(() => {
      moving.current = false;
      if (Math.round(el.scrollTop / ROW) !== latest.current) el.scrollTo({ top: latest.current * ROW, behavior: 'smooth' });
    }, REST_MS);
  };
  /** A tap or a key ends the scroll: the list goes to the new row at once. */
  const choose = (i: number): void => {
    clearTimeout(rest.current);
    moving.current = false;
    pick(i);
  };
  const key = (e: KeyboardEvent): void => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    choose(chosen + (e.key === 'ArrowUp' ? -1 : 1));
  };

  return (
    <ol ref={list} role="listbox" aria-label={label} aria-activedescendant={`${id}-${value}`} tabIndex={0} onScroll={scrolled} onKeyDown={key}>
      {rows.map((r, i) => (
        <li
          key={r.value}
          id={`${id}-${r.value}`}
          role="option"
          aria-selected={i === chosen}
          aria-disabled={r.off || undefined}
          // How far from the chosen row: the rows tilt away from it.
          data-pos={Math.max(-3, Math.min(3, i - chosen))}
          data-haptic={r.off ? undefined : 'selection'}
          onClick={() => choose(i)}
        >
          {r.label}
        </li>
      ))}
    </ol>
  );
}

/** Mount anew (`key`) to show another date: the day a short month cut off is remembered inside. */
export function DateWheel({ value, today, onChange }: { value: string; today: string; onChange: (iso: string) => void }) {
  // What the user asked for: 31 stays 31 while the months pass under the finger.
  const [wanted, setWanted] = useState<DayParts>(() => partsOf(value));
  const shown = partsOf(value);
  const now = partsOf(today);
  const set = (change: Partial<DayParts>): void => {
    const next = { ...wanted, ...change };
    setWanted(next);
    onChange(clampDay(next, today));
  };
  const days = Array.from({ length: daysIn(shown.y, shown.m) }, (_, i) => ({
    value: i + 1,
    label: String(i + 1),
    off: shown.y === now.y && shown.m === now.m && i + 1 > now.d,
  }));
  const months = MONTHS.map((label, i) => ({ value: i + 1, label, off: shown.y === now.y && i + 1 > now.m }));
  // One year past today, greyed out.
  const years = Array.from({ length: Math.max(now.y, shown.y) - FIRST_YEAR + 2 }, (_, i) => ({
    value: FIRST_YEAR + i,
    label: String(FIRST_YEAR + i),
    off: FIRST_YEAR + i > now.y,
  }));
  return (
    <div className="wheel">
      <Column label="День" rows={days} value={shown.d} onPick={(d) => set({ d })} />
      <Column label="Месяц" rows={months} value={shown.m} onPick={(m) => set({ m })} />
      <Column label="Год" rows={years} value={shown.y} onPick={(y) => set({ y })} />
    </div>
  );
}
