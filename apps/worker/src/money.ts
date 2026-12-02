// Exact money arithmetic in kopecks (bigint). WB finance sends decimal strings; floats are
// never used for money (architecture 2.1). Values are rounded half away from zero to 0.01.

export function toCents(v: string | null | undefined): bigint {
  if (v === null || v === undefined || v === '') return 0n;
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(v.trim());
  if (!m) throw new RangeError('bad money');
  const neg = m[1] === '-';
  const int = m[2] ?? '0';
  const frac = (m[3] ?? '').padEnd(3, '0');
  let cents = BigInt(int) * 100n + BigInt(frac.slice(0, 2));
  if (Number(frac[2] ?? '0') >= 5) cents += 1n;
  return neg ? -cents : cents;
}

export function fromCents(c: bigint): string {
  const neg = c < 0n;
  const a = neg ? -c : c;
  const s = `${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
  return neg ? `-${s}` : s;
}

/** Decimal string rounded to kopecks; null stays null. */
export function money2(v: string | null | undefined): string | null {
  return v === null || v === undefined ? null : fromCents(toCents(v));
}

/** -|v| as a decimal string (WB return rows: buyer amount and payout are negative). */
export function negAbs(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const c = toCents(v);
  return fromCents(c > 0n ? -c : c);
}
