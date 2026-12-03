// GET /cli/mpdash.mjs: the CLI for a computer or an AI agent (docs/api/cli-login.md). Public, no
// session; the addresses come from the settings of the server, never from the request.
import { brand } from '@mpdash/queries/brand';

import { cliFile } from '@/lib/cli-file.ts';
import { publicUrls } from '@/lib/env.ts';

// The addresses are read at run time, not at build time.
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return new Response(cliFile({ name: brand.name, ...publicUrls() }), {
    headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
  });
}
