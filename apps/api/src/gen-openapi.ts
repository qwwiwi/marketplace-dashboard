// Writes docs/rest-api/openapi.yaml, or with --check exits 1 when the committed file differs
// from the generation (scripts/check.sh).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openapiYaml } from './openapi.ts';

const target = join(import.meta.dirname, '..', '..', '..', 'docs', 'rest-api', 'openapi.yaml');
const yaml = await openapiYaml();

if (process.argv.includes('--check')) {
  const committed = existsSync(target) ? readFileSync(target, 'utf8') : '';
  if (committed !== yaml) {
    process.stderr.write('docs/rest-api/openapi.yaml differs from the generation: npm run openapi --workspace @mpdash/api\n');
    process.exit(1);
  }
  process.stdout.write('openapi.yaml matches the generation\n');
} else {
  writeFileSync(target, yaml);
  process.stdout.write(`wrote ${target}\n`);
}
