// Reader of the outbox: a directory, mounted read-only, with the answers a collector on the
// seller's computer fetched from Ozon. Per batch two files: `<id>.gz` (the answer) and `<id>.json`
// (what was asked, when, by which run). Ids repeat after a restore of the store behind the
// directory, so a batch is known by its idempotency key; payload_sha tells that both files belong
// together. Nothing here is trusted: an unreadable file, or one the database could not keep, is a batch
// that has not arrived.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { z } from 'zod';

import { log } from '../log.ts';

/** Largest unpacked answer; the biggest known pages are a few MB. */
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
/** Largest description of a batch; a request names at most 1000 ids. */
const MAX_META_BYTES = 1024 * 1024;

/** A time of this century: the database and the calendar take every one of them. */
export const isTime = (s: string): boolean => {
  const t = Date.parse(s);
  return t >= Date.UTC(2000, 0, 1) && t < Date.UTC(2100, 0, 1);
};
/** Text Postgres can store: no NUL and no half of a character. */
export const isStorable = (s: string): boolean => !/[\0\p{Surrogate}]/u.test(s);
/** The same for a JSON value, which is not nested without an end either. */
const isStorableJson = (v: unknown, depth = 0): boolean =>
  typeof v === 'string'
    ? isStorable(v)
    : typeof v !== 'object' || v === null || (depth < 50 && Object.entries(v).every(([k, x]) => isStorable(k) && isStorableJson(x, depth + 1)));

const time = z.string().refine(isTime).transform((s) => new Date(s));
const text = z.string().refine(isStorable);

const batchFile = z.looseObject({
  idempotency_key: text.min(1).max(200),
  dataset: text.min(1).max(100),
  endpoint: text.max(500),
  request: z.unknown(),
  fetched_at: time,
  received_at: time,
  run_id: z.union([text, z.number()]).transform(String),
  // The column is an integer.
  seq: z.coerce.number().pipe(z.int32()),
  content_type: z.string().nullish(),
  payload_sha: z.string().regex(/^[0-9a-fA-F]{64}$/),
});

export interface BatchMeta {
  /** File name without its extension. */
  file: string;
  key: string;
  dataset: string;
  /** Path of the request, without method, host and query. */
  path: string;
  /** Body of the request. */
  request: Record<string, unknown>;
  fetchedAt: Date;
  receivedAt: Date;
  runId: string;
  seq: number;
  json: boolean;
  payloadSha: string;
}

export interface Batch extends BatchMeta {
  /** The answer as received. */
  text: string;
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** '/v1/roles' from '/v1/roles', 'POST /v1/roles' or 'https://host/v1/roles?x=1'. */
export function pathOf(endpoint: string): string {
  const s = endpoint.trim().replace(/^[A-Z]+\s+/, '').replace(/^https?:\/\/[^/]+/, '');
  return s.split('?')[0] ?? s;
}

/** The body of the request: an object or its text, bare or as {body: …}. */
function bodyOf(request: unknown): Record<string, unknown> {
  let v = request;
  if (typeof v === 'string') {
    try {
      v = v.trim() === '' ? {} : (JSON.parse(v) as unknown);
    } catch {
      return {};
    }
  }
  if (!isObject(v)) return {};
  if (isObject(v.body) || typeof v.body === 'string') return bodyOf(v.body);
  return v;
}

/** A regular file of at most `max` bytes; a link is not followed and a pipe is not waited for. */
function readRegular(path: string, max: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) throw new Error('not a file of a batch');
    const out = Buffer.alloc(st.size);
    let n = 0;
    while (n < out.length) {
      const got = readSync(fd, out, n, out.length - n, null);
      if (got === 0) break;
      n += got;
    }
    return out.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

export class OutboxReader {
  private readonly dir: string;
  /** By file name; mtime and size tell that a file was written anew. */
  private readonly files = new Map<string, { stamp: string; meta: BatchMeta | null }>();
  private byKey = new Map<string, BatchMeta[]>();

  constructor(dir: string) {
    this.dir = dir;
  }

  /** Reads what is new in the directory and forgets what is gone. Throws when it is not readable. */
  scan(): void {
    const seen = new Set<string>();
    for (const name of readdirSync(this.dir)) {
      const m = /^([1-9]\d*)\.json$/.exec(name);
      if (!m) continue;
      const file = m[1] ?? '';
      let stamp: string;
      try {
        const st = lstatSync(join(this.dir, name));
        stamp = `${st.mtimeMs}:${st.size}`;
      } catch {
        continue; // deleted by the exporter meanwhile
      }
      seen.add(file);
      if (this.files.get(file)?.stamp === stamp) continue;
      this.files.set(file, { stamp, meta: this.readMeta(file) });
    }
    this.byKey = new Map();
    for (const [file, f] of this.files) {
      if (!seen.has(file)) this.files.delete(file);
      else if (f.meta) this.byKey.set(f.meta.key, [...(this.byKey.get(f.meta.key) ?? []), f.meta]);
    }
  }

  all(): BatchMeta[] {
    return [...this.byKey.values()].flat();
  }

  /** The batch with its answer; null when it is not (or not yet) completely there. */
  read(key: string): Batch | null {
    for (const meta of this.byKey.get(key) ?? []) {
      const text = this.readPayload(meta);
      if (text !== null) return { ...meta, text };
    }
    return null;
  }

  private readMeta(file: string): BatchMeta | null {
    let b: z.output<typeof batchFile>;
    let request: Record<string, unknown>;
    try {
      b = batchFile.parse(JSON.parse(readRegular(join(this.dir, `${file}.json`), MAX_META_BYTES).toString('utf8')));
      request = bodyOf(b.request);
      if (!isStorableJson(request)) throw new Error('not a request');
    } catch {
      log('ingest.unreadable', { rows: 1 });
      return null;
    }
    return {
      file,
      key: b.idempotency_key,
      dataset: b.dataset,
      path: pathOf(b.endpoint),
      request,
      fetchedAt: b.fetched_at,
      receivedAt: b.received_at,
      runId: b.run_id,
      seq: b.seq,
      json: /\bjson\b/i.test(b.content_type ?? 'application/json'),
      payloadSha: b.payload_sha.toLowerCase(),
    };
  }

  private readPayload(meta: BatchMeta): string | null {
    try {
      const gz = readRegular(join(this.dir, `${meta.file}.gz`), MAX_PAYLOAD_BYTES);
      const raw = gunzipSync(gz, { maxOutputLength: MAX_PAYLOAD_BYTES });
      // The checksum is of the stored bytes or of the answer itself: either proves the pair.
      if (sha256(raw) !== meta.payloadSha && sha256(gz) !== meta.payloadSha) return null;
      return raw.toString('utf8');
    } catch {
      return null;
    }
  }
}
