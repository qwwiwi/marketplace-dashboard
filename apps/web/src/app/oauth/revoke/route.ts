// Token revocation by its holder (RFC 7009, `mpdash logout`): handler in lib/device-flow.ts.
import { deviceDb } from '@/lib/db.ts';
import { deviceLimiters, revokeEndpoint } from '@/lib/device-flow.ts';
import { edgeSecret, publicUrls } from '@/lib/env.ts';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  return revokeEndpoint(req, { db: deviceDb(), publicUrl: publicUrls().web, mcpUrl: publicUrls().mcp, edgeSecret: edgeSecret(), limiters: deviceLimiters() });
}
