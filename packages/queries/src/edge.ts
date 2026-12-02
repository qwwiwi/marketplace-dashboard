// Edge secret of the shared host: Caddy adds `X-Mpdash-Edge: <MPDASH_EDGE_SECRET>` to every proxied
// request; api, mcp and web answer 404 to anything without it, so a local process that reaches
// the 127.0.0.1 port directly cannot bypass Caddy or forge X-Forwarded-For. Not part of the
// package barrel: the web proxy imports `@mpdash/queries/edge` without the database layer.
import { timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

export const EDGE_HEADER = 'x-mpdash-edge';

/** MPDASH_EDGE_SECRET: unset – check disabled; set (also empty) – must be 32-256 letters or digits, else the start fails. */
export const EdgeSecret = z
  .string()
  .regex(/^[A-Za-z0-9]{32,256}$/, { message: 'MPDASH_EDGE_SECRET: 32-256 letters or digits' })
  .optional();

/** true when the check is disabled or the header equals the secret (constant time, never logged). */
export function edgeAllowed(secret: string | undefined, header: string | null | undefined): boolean {
  if (secret === undefined) return true;
  if (typeof header !== 'string') return false;
  const want = Buffer.from(secret, 'utf8');
  const got = Buffer.from(header, 'utf8');
  return got.length === want.length && timingSafeEqual(got, want);
}
