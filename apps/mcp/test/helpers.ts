// Test helpers: the fixture database of the REST tests (apps/api/test/helpers.ts seed, same
// throwaway Postgres), a local signing key standing in for GoTrue's JWKS, token minting and a
// JSON-RPC client over the real HTTP layer.
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWK, type JWTPayload, SignJWT } from 'jose';

import { inject } from 'vitest';

import { connect } from '@mpdash/queries';

import { withDeviceKeys } from '../src/device.ts';
import { createMcpApp, type McpDeps } from '../src/app.ts';
import { createTokenVerifier } from '../src/auth.ts';
import { setLogSink } from '../src/log.ts';

export { closeDb, issueDeviceKey, NOW, OWNER, seedKeys, type TestDb } from '../../api/test/helpers.ts';
import { NOW, seed as apiSeed, type TestDb, testDb as apiTestDb } from '../../api/test/helpers.ts';

/** Fixture of the REST tests plus the MCP side (0018): the test OAuth client, sub of the users. */
export async function seed(admin: TestDb['admin']): Promise<void> {
  await apiSeed(admin);
  await admin`delete from app.mcp_client`;
  await admin`insert into app.mcp_client (client_id, name) values (${CLIENT_ID}, 'Test client')`;
  // GoTrue user ids of the fixture users (app.allowed_user.auth_user_id, 0018).
  await admin`update app.allowed_user set auth_user_id = ${OWNER_ID}::uuid where email = 'owner@test.invalid'`;
  await admin`update app.allowed_user set auth_user_id = ${SELLER_ID}::uuid where email = 'seller@test.invalid'`;
}

/** The fixture DB of the REST tests; `read` is the MCP server's own role mpdash_mcp (0018). */
export function testDb(): TestDb {
  const pg = inject('pg');
  const base = apiTestDb();
  void base.read.end();
  const read = connect({ host: pg.host, port: pg.port, database: 'postgres', user: 'mpdash_mcp', password: inject('mcpPassword'), max: 4 });
  return { ...base, read };
}

export const ISSUER = 'https://mpdash.example.com/auth/v1';
export const RESOURCE = 'https://mpdash-mcp.example.com/mcp';
export const OWNER_ID = '11111111-1111-4111-8111-111111111111';
export const SELLER_ID = '22222222-2222-4222-8222-222222222222';
export const STRANGER_ID = '33333333-3333-4333-8333-333333333333';
export const CLIENT_ID = '9a8b7c6d-5e4f-4a2b-8c0d-9e8f7a6b5c4d';
// Key of the journal pseudonyms (MPDASH_MCP_LOG_KEY_FILE in production).
export const LOG_KEY = 'test-journal-key-0123456789abcdef0123';

export interface Signer {
  jwks: ReturnType<typeof createLocalJWKSet>;
  /** The public key as published in a JWKS document. */
  jwk: JWK;
  sign: (claims: JWTPayload, opts?: { alg?: 'ES256'; expSec?: number }) => Promise<string>;
}

/** ES256 key pair like GOTRUE_JWT_KEYS; `sign` makes a GoTrue-shaped OAuth access token. */
export async function signer(): Promise<Signer> {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'ES256', use: 'sig' };
  const jwks = createLocalJWKSet({ keys: [jwk] });
  return {
    jwks,
    jwk,
    sign: async (claims, opts = {}) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({ role: 'authenticated', aal: 'aal1', session_id: 'sess', is_anonymous: false, ...claims })
        .setProtectedHeader({ alg: 'ES256', kid: 'test-key', typ: 'JWT' })
        .setIssuedAt(now)
        .setExpirationTime(now + (opts.expSec ?? 3600))
        .sign(privateKey);
    },
  };
}

/** Claims of a valid OAuth token of the owner; override any of them. */
export function ownerClaims(over: JWTPayload = {}): JWTPayload {
  return { iss: ISSUER, aud: RESOURCE, sub: OWNER_ID, email: 'owner@test.invalid', client_id: CLIENT_ID, ...over };
}

export function testMcp(
  db: TestDb,
  s: Signer,
  over: Partial<McpDeps> & { allowedUsers?: string[] } = {},
): { app: ReturnType<typeof createMcpApp>; logs: string[] } {
  const logs: string[] = [];
  setLogSink((l) => logs.push(l));
  const { allowedUsers, ...rest } = over;
  const app = createMcpApp({
    read: db.read,
    now: () => NOW,
    restOrigin: 'https://mpdash.example.com',
    resource: RESOURCE,
    issuer: ISSUER,
    docsUrl: 'https://mpdash.example.com/api/docs',
    trustProxy: true,
    logKey: LOG_KEY,
    // As main.ts composes it: device keys (0025), else OAuth tokens.
    verify: withDeviceKeys({
      db: db.read,
      allowedUsers: allowedUsers ?? [OWNER_ID, SELLER_ID],
      oauth: createTokenVerifier({
        jwks: s.jwks,
        issuer: ISSUER,
        audience: RESOURCE,
        allowedUsers: allowedUsers ?? [OWNER_ID, SELLER_ID],
        db: db.read,
      }),
    }),
    ...rest,
  });
  return { app, logs };
}

export interface Rpc {
  status: number;
  headers: Headers;
  body: unknown;
}

let rpcId = 0;

export async function post(
  app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> },
  token: string | null,
  message: Record<string, unknown>,
  opts: { method?: string; ip?: string; path?: string; headers?: Record<string, string> } = {},
): Promise<Rpc> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-06-18',
    'x-forwarded-for': opts.ip ?? '203.0.113.9',
    ...(opts.headers ?? {}),
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const method = opts.method ?? 'POST';
  const res = await app.request(opts.path ?? '/mcp', {
    method,
    headers,
    ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, ...message }) } : {}),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, body };
}

export interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

function isToolResult(v: unknown): v is ToolResult {
  return typeof v === 'object' && v !== null && 'content' in v && Array.isArray(v.content);
}

/** tools/call and its result (throws on a JSON-RPC error). */
export async function callTool(
  app: Parameters<typeof post>[0],
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  const r = await post(app, token, { method: 'tools/call', params: { name, arguments: args } });
  const b = r.body;
  if (r.status !== 200 || typeof b !== 'object' || b === null || !('result' in b) || !isToolResult(b.result)) {
    throw new Error(`tools/call ${name}: HTTP ${r.status} ${JSON.stringify(b).slice(0, 500)}`);
  }
  return b.result;
}

/** structuredContent of a successful call, as a typed shape chosen by the test. */
export async function data<T>(app: Parameters<typeof post>[0], token: string, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = await callTool(app, token, name, args);
  if (r.isError) throw new Error(`${name} failed: ${r.content[0]?.text ?? ''}`);
  return r.structuredContent as T;
}
