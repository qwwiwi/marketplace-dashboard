// Unix socket of the deploy (MPDASH_MCP_SOCKET): Caddy reaches it through a shared directory.
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import type { Server } from 'node:net';

export function listenUnix(server: Server, path: string): Promise<void> {
  // A stale socket of a previous run blocks listen(); never remove anything but a socket.
  if (existsSync(path) && lstatSync(path).isSocket()) unlinkSync(path);
  // bind() creates the socket with the umask; 0117 makes it 0660 from the first
  // moment (a chmod after listen leaves a window). The previous umask is restored after bind.
  const prev = process.umask(0o117);
  return new Promise((resolve, reject) => {
    const fail = (e: Error): void => {
      process.umask(prev);
      reject(e);
    };
    server.once('error', fail);
    server.listen(path, () => {
      process.umask(prev);
      server.off('error', fail);
      chmodSync(path, 0o660);
      resolve();
    });
  });
}
