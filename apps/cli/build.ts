// Builds the downloadable CLI: apps/cli/src/mpdash.ts with the types stripped (Node's own
// module.stripTypeScriptTypes, no bundler, no dependency) -> apps/web/src/lib/cli-source.ts. The
// cabinet serves it as /cli/mpdash.mjs with its own name and addresses in it
// (apps/web/src/lib/cli-file.ts, docs/api/cli-login.md).
//
//   node apps/cli/build.ts           write the file
//   node apps/cli/build.ts --check   exit 1 when the committed file differs (scripts/check.sh)
import { readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';

const src = join(import.meta.dirname, 'src', 'mpdash.ts');
const out = join(import.meta.dirname, '..', 'web', 'src', 'lib', 'cli-source.ts');

export function build(): string {
  const ts = readFileSync(src, 'utf8');
  const [shebang = '', ...rest] = ts.split('\n');
  const js = stripTypeScriptTypes(rest.join('\n'), { mode: 'strip' });
  const lines = [shebang, '// Built from apps/cli/src/mpdash.ts by apps/cli/build.ts.', ...js.split('\n')];
  return [
    '// Generated from apps/cli/src/mpdash.ts by apps/cli/build.ts – do not edit.',
    'export const CLI_SOURCE = [',
    ...lines.map((l) => `  ${JSON.stringify(l.trimEnd())},`),
    "].join('\\n');",
    '',
  ].join('\n');
}

// Experimental API in Node 22: silence only its own warning.
process.removeAllListeners('warning');
const text = build();
if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(out, 'utf8');
  } catch {
    current = '';
  }
  if (current !== text) {
    console.error('apps/web/src/lib/cli-source.ts differs from apps/cli/src/mpdash.ts: run node apps/cli/build.ts');
    process.exit(1);
  }
  console.log('apps/web/src/lib/cli-source.ts matches apps/cli/src/mpdash.ts');
} else {
  writeFileSync(out, text);
  console.log(`wrote ${out}`);
}
