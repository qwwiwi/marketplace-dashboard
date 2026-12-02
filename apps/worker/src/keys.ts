// WB token facts read locally from the JWT payload (wildberries.md 0): expiry, category
// bits and the read-only bit. The token and the payload are never printed or stored; only
// the expiry date, the read-only flag and missing category numbers leave this module.
import { readFileSync } from 'node:fs';

import { WorkerError } from './errors.ts';

/** Categories needed for the full export (wildberries.md 0): bit numbers of field `s`. */
export const WB_NEEDED_CATEGORIES = [1, 2, 3, 5, 6, 7, 13] as const;
const READ_ONLY_BIT = 30;

export interface WbKeyInfo {
  expiresAt: Date | null;
  readOnly: boolean | null;
  missingCategories: number[];
}

export function readKeyFile(path: string): string {
  let v: string;
  try {
    v = readFileSync(path, 'utf8').trim();
  } catch {
    throw new WorkerError('internal');
  }
  if (!v) throw new WorkerError('internal');
  return v;
}

export function wbKeyInfo(token: string): WbKeyInfo {
  const part = token.split('.')[1];
  if (!part) throw new WorkerError('internal');
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw new WorkerError('internal');
  }
  if (typeof payload !== 'object' || payload === null) throw new WorkerError('internal');
  const p = payload as Record<string, unknown>;
  const exp = typeof p.exp === 'number' ? new Date(p.exp * 1000) : null;
  const s = typeof p.s === 'number' && Number.isInteger(p.s) ? p.s : null;
  const bit = (n: number): boolean => s !== null && Math.floor(s / 2 ** n) % 2 === 1;
  return {
    expiresAt: exp,
    readOnly: s === null ? null : bit(READ_ONLY_BIT),
    missingCategories: s === null ? [...WB_NEEDED_CATEGORIES] : WB_NEEDED_CATEGORIES.filter((c) => !bit(c)),
  };
}
