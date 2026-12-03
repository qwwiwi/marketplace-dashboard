// mcp service: MCP server on a unix socket (MPDASH_MCP_SOCKET, the deploy model of the stack: no
// TCP port on the host) or, for local runs, on MPDASH_MCP_HOST:MPDASH_MCP_PORT. Reads as mpdash_mcp (0018).
import type { AddressInfo } from 'node:net';

import { createAdaptorServer } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';

import { connect, Journal } from '@mpdash/queries';

import { createMcpApp } from './app.ts';
import { createTokenVerifier, remoteJwks } from './auth.ts';
import { dbConfig, loadEnv, readLogKey, resourceMatches } from './config.ts';
import { withDeviceKeys } from './device.ts';
import { listenUnix } from './listen.ts';
import { log } from './log.ts';

const env = loadEnv();
const db = dbConfig(env);
const read = connect({ ...db, applicationName: 'mpdash-mcp' });
// Only a hint in the log: the database may come up later, and a token is checked anyway.
resourceMatches(read, env.MPDASH_MCP_RESOURCE).then(
  (same) => {
    if (!same) log('mcp.config', { code: 'resource_differs_from_hook_audience' });
  },
  () => log('mcp.config', { code: 'resource_not_checked' }),
);

// Journal of API events (app.api_event, 0025): written in the background on a pool of its own
// (1 connection: MPDASH_DB_POOL at most 4 + this one = the limit 5 of mpdash_mcp), never blocks a request.
const journal = Journal.open({ ...db, applicationName: 'mpdash-mcp' }, (code) => log('journal.error', { code }));

const app = createMcpApp({
  read,
  now: () => new Date(),
  restOrigin: new URL(env.MPDASH_MCP_DOCS_URL).origin,
  resource: env.MPDASH_MCP_RESOURCE,
  issuer: env.MPDASH_AUTH_ISSUER,
  docsUrl: env.MPDASH_MCP_DOCS_URL,
  logKey: readLogKey(env.MPDASH_MCP_LOG_KEY_FILE),
  // `mpd_` keys of the device login (`mpdash login`, migration 0025), else OAuth tokens of GoTrue.
  verify: withDeviceKeys({
    db: read,
    allowedUsers: env.MPDASH_MCP_ALLOWED_USERS,
    oauth: createTokenVerifier({
      jwks: remoteJwks(env.MPDASH_AUTH_JWKS_URL),
      issuer: env.MPDASH_AUTH_ISSUER,
      audience: env.MPDASH_MCP_RESOURCE,
      allowedUsers: env.MPDASH_MCP_ALLOWED_USERS,
      db: read,
    }),
  }),
  journal,
  allowedOrigins: env.MPDASH_MCP_ALLOWED_ORIGINS,
  limits: { concurrency: env.MPDASH_DB_POOL },
  edgeSecret: env.MPDASH_EDGE_SECRET,
  trustProxy: (env.MPDASH_MCP_TRUST_PROXY ?? (env.MPDASH_MCP_SOCKET ? '1' : '0')) === '1',
  remoteAddress: (c) => {
    try {
      return getConnInfo(c).remote.address;
    } catch {
      return undefined;
    }
  },
});

const server = createAdaptorServer({ fetch: app.fetch });

if (env.MPDASH_MCP_SOCKET) {
  listenUnix(server, env.MPDASH_MCP_SOCKET).then(
    () => log('mcp.listen', { listen: 'unix' }),
    () => {
      log('mcp.listen', { code: 'listen_failed' });
      process.exit(1);
    },
  );
} else {
  server.listen(env.MPDASH_MCP_PORT, env.MPDASH_MCP_HOST, () => {
    const a = server.address() as AddressInfo;
    log('mcp.listen', { listen: `${a.address}:${a.port}` });
  });
}

const stop = (): void => {
  server.close(() => {
    void journal.end().then(() => read.end({ timeout: 5 })).then(() => process.exit(0));
  });
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
