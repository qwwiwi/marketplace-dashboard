// Device login of the CLI (RFC 8628, docs/api/cli-login.md): handler in lib/device-flow.ts.
import { deviceDb } from '@/lib/db.ts';
import { deviceCodeEndpoint, deviceLimiters } from '@/lib/device-flow.ts';
import { edgeSecret, publicUrls } from '@/lib/env.ts';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  return deviceCodeEndpoint(req, { db: deviceDb(), publicUrl: publicUrls().web, mcpUrl: publicUrls().mcp, edgeSecret: edgeSecret(), limiters: deviceLimiters() });
}
