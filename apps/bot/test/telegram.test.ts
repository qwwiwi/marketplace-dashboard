import { describe, expect, it } from 'vitest';

import { BotApiError, createBotApi } from '../src/telegram.ts';

const TOKEN = '123456:TEST-token_0123456789abcdefghij';

describe('Bot API client', () => {
  it('posts JSON to the method URL and returns result', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const api = createBotApi(TOKEN, async (url, init) => {
      seen.push({ url, init });
      return Response.json({ ok: true, result: { id: 1 } });
    });
    await expect(api.call('sendMessage', { chat_id: 1, text: 'x' })).resolves.toEqual({ id: 1 });
    expect(seen[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(seen[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({ chat_id: 1, text: 'x' });
    expect(seen[0]?.init.signal).toBeInstanceOf(AbortSignal);
    expect(seen[0]?.init.redirect).toBe('error');
  });

  it('turns an API refusal into BotApiError with status and retry_after', async () => {
    const api = createBotApi(TOKEN, async () =>
      Response.json({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } }, { status: 429 }),
    );
    await expect(api.call('getUpdates')).rejects.toMatchObject({ method: 'getUpdates', status: 429, retryAfter: 7 });
  });

  it.each([
    ['network error naming the URL', async () => Promise.reject(new TypeError(`fetch failed https://api.telegram.org/bot${TOKEN}/getMe`))],
    ['non-JSON answer', async () => new Response(`<html>${TOKEN}</html>`, { status: 502 })],
    ['refusal echoing the token', async () => Response.json({ ok: false, error_code: 401, description: TOKEN }, { status: 401 })],
  ])('never carries the token in the error: %s', async (_name, fake) => {
    const error: unknown = await createBotApi(TOKEN, fake).call('getMe').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BotApiError);
    const e = error as BotApiError;
    expect(`${e.message} ${e.stack ?? ''} ${JSON.stringify(e)} ${String(e.cause ?? '')}`).not.toContain('TEST-token');
    expect(e.message).toContain('getMe');
  });
});
