// Bounded request body: read the stream chunk by chunk with a hard byte cap and a
// deadline, so neither a body without Content-Length (chunked) nor a stalled upload is buffered
// or waited for without limit. On overflow or timeout reading stops and the stream is cancelled;
// what the client still sends is never buffered here (the HTTP layer drains or closes it).

export type BodyRead = { ok: true; text: string } | { ok: false; status: 400 | 408 | 413 };

export async function readBody(req: Request, maxBytes: number, timeoutMs: number): Promise<BodyRead> {
  const declared = req.headers.get('content-length');
  if (declared !== null && !(Number(declared) <= maxBytes)) return { ok: false, status: 413 };
  if (req.body === null) return { ok: true, text: '' };
  const reader = req.body.getReader();
  const stop = (): void => {
    reader.cancel().catch(() => {});
  };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      // An upload aborted by the client rejects the read: a client error, not a 500.
      const r = await Promise.race([reader.read(), deadline]).catch(() => 'aborted' as const);
      if (r === 'aborted') {
        stop();
        return { ok: false, status: 400 };
      }
      if (r === 'timeout') {
        stop();
        return { ok: false, status: 408 };
      }
      if (r.done) break;
      total += r.value.byteLength;
      if (total > maxBytes) {
        stop();
        return { ok: false, status: 413 };
      }
      chunks.push(r.value);
    }
  } finally {
    clearTimeout(timer);
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}
