// /cli/mpdash.mjs: the CLI of this installation – its name, cabinet and MCP address are in the
// file, so `mpdash login` works without flags.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cliFile } from '../src/lib/cli-file.ts';

/** Writes the file, imports it in a fresh node and prints one expression of its exports. */
function evaluate(text: string, expression: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'mpdash-cli-'));
  try {
    const file = join(dir, 'mpdash.mjs');
    writeFileSync(file, text);
    return execFileSync(process.execPath, ['--input-type=module', '-e', `import * as m from ${JSON.stringify(file)}; console.log(${expression})`], { encoding: 'utf8' }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('/cli/mpdash.mjs', () => {
  it('carries the name and the addresses of this installation', () => {
    const text = cliFile({ name: 'Лавка', web: 'https://shop.seller.test', mcp: 'https://mcp.seller.test/mcp' });
    expect(text.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(text).not.toContain('example.com');
    expect(JSON.parse(evaluate(text, 'JSON.stringify([m.BRAND_NAME, m.DEFAULT_URL, m.DEFAULT_MCP_URL])'))).toEqual(['Лавка', 'https://shop.seller.test', 'https://mcp.seller.test/mcp']);
    expect(evaluate(text, 'm.HELP')).toContain('к кабинету Лавка');
  });

  it('a name with quotes, a backslash or $& stays text', () => {
    const name = `O'Shop "1" \\ $& \${process.exit(7)}`;
    expect(evaluate(cliFile({ name, web: 'https://a.test', mcp: 'https://b.test/mcp' }), 'm.BRAND_NAME')).toBe(name);
  });
});
