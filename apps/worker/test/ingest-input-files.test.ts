// The files of the outbox (src/ingest/outbox.ts): regular files of a sane size, two that belong together.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { OutboxReader } from '../src/ingest/outbox.ts';
import { setLogSink } from '../src/log.ts';
import { Outbox } from './golden-outbox.ts';
import { NOW } from './helpers.ts';

let root: string;
let outbox: Outbox;
let keys: string[];
beforeEach(() => {
  setLogSink(() => undefined);
  root = mkdtempSync(join(tmpdir(), 'of'));
  outbox = new Outbox(join(root, 'outbox'));
  keys = [1, 2].map((n) => outbox.add({ dataset: 'seller.roles', path: '/v1/roles', request: {}, payload: { n }, at: NOW, runId: 'x', seq: n }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const file = (name: string): string => join(outbox.dir, name);
/** What can be read of the two batches. */
function texts(): (string | null)[] {
  const r = new OutboxReader(outbox.dir);
  r.scan();
  return keys.map((k) => r.read(k)?.text ?? null);
}

it('reads both files of a batch', () => {
  expect(texts()).toEqual(['{"n":1}', '{"n":2}']);
});

it.each(['1.json', '1.gz'])('%s as a symbolic link is not followed', (name) => {
  renameSync(file(name), join(root, 'elsewhere'));
  symlinkSync(join(root, 'elsewhere'), file(name));
  expect(texts()).toEqual([null, '{"n":2}']);
});

it.each(['1.json', '1.gz'])('%s as a FIFO does not hang the worker', (name) => {
  rmSync(file(name));
  execFileSync('mkfifo', [file(name)]);
  // In a process of its own: a read that hangs cannot be timed out in this one.
  const code = `
    import { OutboxReader } from ${JSON.stringify(new URL('../src/ingest/outbox.ts', import.meta.url).href)};
    const r = new OutboxReader(${JSON.stringify(outbox.dir)});
    r.scan();
    console.log('READ ' + JSON.stringify(${JSON.stringify(keys)}.map((k) => r.read(k)?.text ?? null)));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 10_000, encoding: 'utf8' });
  expect(out).toContain(`READ ${JSON.stringify([null, '{"n":2}'])}`);
}, 20_000);

it.each(['1.json', '1.gz'])('%s larger than any answer is not read into memory', (name) => {
  truncateSync(file(name), 1024 ** 3); // sparse: no space on the disk
  const before = process.resourceUsage().maxRSS;
  expect(texts()).toEqual([null, '{"n":2}']);
  expect((process.resourceUsage().maxRSS - before) / 1024).toBeLessThan(200);
});

it('an answer that is not the one of the checksum', () => {
  writeFileSync(file('1.gz'), gzipSync('{"n":3}'));
  expect(texts()).toEqual([null, '{"n":2}']);
});
