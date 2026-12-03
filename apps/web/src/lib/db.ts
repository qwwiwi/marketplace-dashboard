// mpdash_app pools per server process. postgres.js errors may contain connection details:
// they are never logged or shown (pages show a generic error).
import 'server-only';

import { connect, type Sql } from '@mpdash/queries';

import { loadDbConfig } from './env.ts';

/**
 * Connections of the OAuth endpoints of the device login (/oauth/device/code, /oauth/token,
 * /oauth/revoke): anonymous callers, so a pool of their own – a flood of them can never take a
 * connection of the cabinet's pool. mpdash_app has a
 * limit of 10 connections: MPDASH_DB_POOL (at most 7) + 2 here + the key CLI.
 */
export const DEVICE_DB_POOL = 2;

const holder = globalThis as typeof globalThis & { __mpdashWebDb?: Sql; __mpdashDeviceDb?: Sql };

/** The cabinet's pool (pages, server actions, /device). */
export function db(): Sql {
  if (!holder.__mpdashWebDb) {
    const c = loadDbConfig();
    holder.__mpdashWebDb = connect({ ...c, applicationName: 'mpdash-web' });
  }
  return holder.__mpdashWebDb;
}

/** The device login's own pool (route handlers under /oauth only). */
export function deviceDb(): Sql {
  if (!holder.__mpdashDeviceDb) {
    const c = loadDbConfig();
    holder.__mpdashDeviceDb = connect({ ...c, max: DEVICE_DB_POOL, applicationName: 'mpdash-web-device' });
  }
  return holder.__mpdashDeviceDb;
}
