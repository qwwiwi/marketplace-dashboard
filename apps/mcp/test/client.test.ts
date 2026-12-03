// Interop with the reference MCP client (@modelcontextprotocol/sdk, the client library of the
// MCP Inspector and the base of many clients): discovery from the 401 (WWW-Authenticate ->
// PRM, RFC 9728 validation, resource match), then a full session over Streamable HTTP with a
// bearer token – initialize, tools/list, tools/call. No network: fetch goes to app.request.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { discoverOAuthProtectedResourceMetadata, extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { checkResourceAllowed, resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { closeDb, ISSUER, ownerClaims, RESOURCE, seed, type Signer, signer, type TestDb, testDb, testMcp } from './helpers.ts';

let db: TestDb;
let s: Signer;

beforeAll(async () => {
  db = testDb();
  s = await signer();
  if (db.skip) return;
  await seed(db.admin);
});
afterAll(async () => {
  if (db) await closeDb(db);
});

/** fetch of the client: every request to our origin goes to the Hono app in process. */
function inProcessFetch(app: ReturnType<typeof testMcp>['app']) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== 'https://mpdash-mcp.example.com') throw new Error(`unexpected fetch ${url.origin}`);
    const headers = new Headers(req.headers);
    headers.set('x-forwarded-for', '203.0.113.20');
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
    return app.request(url.pathname + url.search, { method: req.method, headers, ...(body === undefined ? {} : { body }) });
  };
}

describe.skipIf(inject('pg').skip)('reference MCP client', () => {
  it('discovers the authorization server from the 401 like Claude Code / Inspector do', async () => {
    const { app } = testMcp(db, s);
    const f = inProcessFetch(app);
    const unauth = await f(RESOURCE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(unauth.status).toBe(401);
    const params = extractWWWAuthenticateParams(unauth);
    expect(params.resourceMetadataUrl?.href).toBe('https://mpdash-mcp.example.com/.well-known/oauth-protected-resource/mcp');
    expect(params.scope).toBe('openid email');
    // Validated by the SDK's Zod schema of RFC 9728; also found without the header (path-aware well-known).
    for (const opts of [{ resourceMetadataUrl: params.resourceMetadataUrl }, {}]) {
      const prm = await discoverOAuthProtectedResourceMetadata(RESOURCE, opts, f);
      expect(prm.authorization_servers).toEqual([ISSUER]);
      expect(checkResourceAllowed({ requestedResource: resourceUrlFromServerUrl(RESOURCE), configuredResource: prm.resource })).toBe(true);
    }
  });

  it('initialize, tools/list and tools/call over Streamable HTTP with the bearer token', async () => {
    const { app } = testMcp(db, s);
    const token = await s.sign(ownerClaims());
    const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
      fetch: inProcessFetch(app),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: 'interop-test', version: '1.0.0' });
    await client.connect(transport);
    expect(client.getServerVersion()?.name).toBe('mpdash-analytics');
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(14);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    const res = await client.callTool({ name: 'get_sync_status', arguments: {} });
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as { data: { jobs: unknown[] } }).data.jobs.length).toBeGreaterThan(0);
    await client.close();
  });
});
