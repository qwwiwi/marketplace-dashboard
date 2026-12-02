// Minimal Bot API client over fetch: JSON in, `result` out. The request URL holds the token,
// so no error of fetch and no text of the answer leaves this file: only method, HTTP status
// and retry_after.
import { z } from 'zod';

const API_BASE = 'https://api.telegram.org';
const DEFAULT_TIMEOUT_MS = 15_000;

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface BotApi {
  call(method: string, params?: Record<string, unknown>, options?: CallOptions): Promise<unknown>;
}

export class BotApiError extends Error {
  readonly method: string;
  /** error_code / HTTP status; null when there was no usable answer. */
  readonly status: number | null;
  /** Seconds Telegram asks to wait (429). */
  readonly retryAfter: number | null;

  constructor(method: string, status: number | null, retryAfter: number | null = null) {
    super(`Bot API ${method} failed (${status ?? 'no answer'})`);
    this.name = 'BotApiError';
    this.method = method;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const Answer = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error_code: z.number().int().optional(),
  parameters: z.object({ retry_after: z.number().int().positive().optional() }).optional(),
});

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function createBotApi(token: string, fetchImpl: FetchLike = fetch): BotApi {
  return {
    async call(method, params = {}, options = {}) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      let status: number | null = null;
      let body: unknown;
      try {
        const res = await fetchImpl(`${API_BASE}/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params),
          redirect: 'error',
          signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        });
        status = res.status;
        body = await res.json();
      } catch {
        throw new BotApiError(method, status);
      }
      const answer = Answer.safeParse(body);
      if (!answer.success) throw new BotApiError(method, status);
      if (!answer.data.ok) {
        throw new BotApiError(method, answer.data.error_code ?? status, answer.data.parameters?.retry_after ?? null);
      }
      return answer.data.result;
    },
  };
}
