import type { z } from 'zod';

import { WorkerError } from '../../errors.ts';
import { HttpClient, type Clock, type FetchFn, type HttpRequest, type HttpResponse } from '../http.ts';
import { schemaDetail } from '../schema-detail.ts';
import { WB_BUCKETS, WB_ROUTES } from './endpoints.ts';

export interface WbApi {
  http: HttpClient;
  /** Request + Zod validation. data is null for 204 (end of finance pagination). */
  call<S extends z.ZodType>(schema: S, req: HttpRequest): Promise<{ data: z.output<S> | null; res: HttpResponse }>;
}

export interface WbApiOptions {
  /** Returns the WB token; read lazily from the secret file, never logged. */
  key: () => string;
  /** Other secrets of the worker, removed from a kept error answer (http.ts, error-detail.ts). */
  secrets?: () => readonly string[];
  fetch?: FetchFn;
  clock?: Clock;
  random?: () => number;
}

export function createWbApi(o: WbApiOptions): WbApi {
  const http = new HttpClient({
    source: 'wb',
    routes: WB_ROUTES,
    buckets: WB_BUCKETS,
    headers: () => ({ Authorization: o.key() }),
    ...(o.secrets ? { secrets: o.secrets } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.clock ? { clock: o.clock } : {}),
    ...(o.random ? { random: o.random } : {}),
  });
  return {
    http,
    async call(schema, req) {
      const res = await http.request(req);
      if (res.status === 204) return { data: null, res };
      const parsed = schema.safeParse(res.json);
      // Zod messages may quote values of the response: only paths, codes and types are kept.
      if (!parsed.success) throw new WorkerError('bad_response', res.status, schemaDetail(parsed.error, res.json));
      return { data: parsed.data, res };
    },
  };
}
