// Unix socket of the deploy: the socket must never exist with wider rights than
// 0660, not even between bind() and chmod.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { listenUnix } from '../src/listen.ts';

describe('listenUnix', () => {
  it('N7: the socket is created with mode 0660 (umask before listen), the process umask is restored', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-sock-'));
    const path = join(dir, 'mcp.sock');
    const server = createServer();
    const before = process.umask();
    let atBind = -1;
    // Registered first, so it runs before the chmod of listenUnix: the mode right after bind().
    server.once('listening', () => {
      atBind = statSync(path).mode & 0o777;
    });
    try {
      await listenUnix(server, path);
      expect(atBind.toString(8)).toBe('660');
      expect((statSync(path).mode & 0o777).toString(8)).toBe('660');
      expect(process.umask()).toBe(before);
    } finally {
      await new Promise((ok) => server.close(ok));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
