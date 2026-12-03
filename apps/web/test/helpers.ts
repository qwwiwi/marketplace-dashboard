// Helpers of the web tests: the REST API test fixture (same database, same seed) plus a cookie
// jar that behaves like the Next.js cookie store for @supabase/ssr.
// Brings the ProvidedContext type of the shared global setup (inject('pg')).
import type {} from '../../api/test/global-setup.ts';
import type { CookieJar } from '../src/lib/supabase.ts';

export { closeDb, get, NOW, OWNER, OWNER_ID, SELLER_ID, seed, seedKeys, type TestDb, testApi, testDb } from '../../api/test/helpers.ts';

export interface SetCookie {
  name: string;
  value: string;
  options: Record<string, unknown>;
}

export class Jar implements CookieJar {
  readonly store = new Map<string, string>();
  readonly writes: SetCookie[] = [];
  getAll() {
    return [...this.store.entries()].map(([name, value]) => ({ name, value }));
  }
  setAll(list: SetCookie[]) {
    for (const c of list) {
      this.writes.push(c);
      if (c.value === '' || c.options.maxAge === 0) this.store.delete(c.name);
      else this.store.set(c.name, c.value);
    }
  }
}

export const SELLER = 'seller@test.invalid';
export const STRANGER = 'stranger@test.invalid';

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Same bytes, other string: flips a spare low bit of the last base64url character. */
export function respell(token: string): string {
  const last = token.at(-1) ?? 'A';
  return `${token.slice(0, -1)}${B64URL[B64URL.indexOf(last) ^ 1]}`;
}
