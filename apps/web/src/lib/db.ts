// One mpdash_app pool per server process. postgres.js errors may contain connection details:
// they are never logged or shown (pages show a generic error).
import 'server-only';

import { connect, type Sql } from '@mpdash/queries';

import { loadDbConfig } from './env.ts';

const holder = globalThis as typeof globalThis & { __mpdashWebDb?: Sql };

export function db(): Sql {
  if (!holder.__mpdashWebDb) {
    const c = loadDbConfig();
    holder.__mpdashWebDb = connect({ ...c, applicationName: 'mpdash-web' });
  }
  return holder.__mpdashWebDb;
}
