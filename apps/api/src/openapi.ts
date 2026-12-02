// OpenAPI 3.1 document of the REST API as YAML (docs/rest-api/openapi.yaml). Built from the
// routes without a database: the pool is created lazily and never connects.
import postgres from 'postgres';
import YAML from 'yaml';

import { createApi } from './app.ts';

export const OPENAPI_HEADER =
  '# Generated from the Zod schemas of @mpdash/queries and apps/api/src/app.ts – do not edit.\n' +
  '# Regenerate: npm run openapi --workspace @mpdash/api; scripts/check.sh fails on a difference.\n';

export async function openapiYaml(): Promise<string> {
  const unused = postgres({ host: '127.0.0.1', max: 1, onnotice: () => {} });
  try {
    const api = createApi({ read: unused, now: () => new Date(0), session: null, trustProxy: false });
    return OPENAPI_HEADER + YAML.stringify(api.openapi(), { lineWidth: 0, aliasDuplicateObjects: false });
  } finally {
    await unused.end({ timeout: 0 });
  }
}
