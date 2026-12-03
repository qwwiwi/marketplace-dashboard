// api service: REST API on a unix socket (MPDASH_API_SOCKET, the deploy model of the stack: no
// TCP port on the host) or, for local runs, on MPDASH_API_HOST:MPDASH_API_PORT. Reads as mpdash_read.
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import type { AddressInfo } from 'node:net';

import { createAdaptorServer } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';

import { connect, Journal } from '@mpdash/queries';

import { createApi } from './app.ts';
import { dbConfig, loadEnv } from './config.ts';
import { log } from './log.ts';
import { createSessionVerifier, remoteAccount, remoteJwks } from './session.ts';

const env = loadEnv();
const db = dbConfig(env, 'mpdash_read');
const read = connect({ ...db, applicationName: 'mpdash-api' });

const session =
  env.MPDASH_AUTH_JWKS_URL && env.MPDASH_AUTH_ISSUER
    ? createSessionVerifier({ jwks: remoteJwks(env.MPDASH_AUTH_JWKS_URL), issuer: env.MPDASH_AUTH_ISSUER, cookieName: env.MPDASH_SESSION_COOKIE, db: read, account: remoteAccount(env.MPDASH_AUTH_JWKS_URL) })
    : null;

// Journal of API events (app.api_event, migration 0025): written in the background on a pool
// of its own (1 connection; mpdash_read may hold 10: MPDASH_DB_POOL at most 8 + this one), so a slow
// journal never holds a connection a request waits for.
const journal = Journal.open({ ...db, applicationName: 'mpdash-api' }, (code) => log('journal.error', { code }));

const { app } = createApi({
  read,
  journal,
  now: () => new Date(),
  session,
  publicUrl: env.MPDASH_AUTH_ISSUER ? new URL(env.MPDASH_AUTH_ISSUER).origin : undefined,
  edgeSecret: env.MPDASH_EDGE_SECRET,
  trustProxy: (env.MPDASH_API_TRUST_PROXY ?? (env.MPDASH_API_SOCKET ? '1' : '0')) === '1',
  remoteAddress: (c) => {
    try {
      return getConnInfo(c).remote.address;
    } catch {
      return undefined;
    }
  },
});

const server = createAdaptorServer({ fetch: app.fetch });

if (env.MPDASH_API_SOCKET) {
  const path = env.MPDASH_API_SOCKET;
  // A stale socket of a previous run blocks listen(); never remove anything but a socket.
  if (existsSync(path) && lstatSync(path).isSocket()) unlinkSync(path);
  server.listen(path, () => {
    chmodSync(path, 0o660);
    log('api.listen', { listen: 'unix' });
  });
} else {
  server.listen(env.MPDASH_API_PORT, env.MPDASH_API_HOST, () => {
    const a = server.address() as AddressInfo;
    log('api.listen', { listen: `${a.address}:${a.port}` });
  });
}

const stop = (): void => {
  server.close(() => {
    void journal.end().then(() => read.end({ timeout: 5 })).then(() => process.exit(0));
  });
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
