import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setLogSink } from '../src/log.ts';
import { runBot } from '../src/runner.ts';
import { BotApiError } from '../src/telegram.ts';
import { BRAND } from './brand.ts';
import { type Call, fakeApi, WEB_URL } from './helpers.ts';

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  setLogSink((l) => lines.push(l));
});
afterEach(() => setLogSink(() => {}));

/** Runs the bot against scripted getUpdates answers; stops after the last one. */
async function run(polls: (() => unknown)[], other: (c: Call) => unknown = () => true, handle?: (u: unknown) => Promise<void>) {
  const stop = new AbortController();
  const handled: unknown[] = [];
  const slept: number[] = [];
  let beats = 0;
  let n = 0;
  const fake = fakeApi((c) => {
    if (c.method !== 'getUpdates' || c.params.limit === 1) return other(c);
    const next = polls[n];
    n += 1;
    if (n >= polls.length) stop.abort();
    return next ? next() : [];
  });
  await runBot({
    api: fake.api,
    texts: { ...BRAND.bot, menuButton: 'Мой магазин' },
    webUrl: WEB_URL,
    handle:
      handle ??
      (async (u) => {
        handled.push(u);
      }),
    signal: stop.signal,
    onPoll: () => {
      beats += 1;
    },
    sleep: async (ms) => {
      slept.push(ms);
      // A loop that never gets further would spin without yielding: end it.
      if (slept.length > 20) stop.abort();
    },
  });
  const polled = fake.calls.filter((c) => c.method === 'getUpdates').map((c) => c.params);
  return { ...fake, handled, slept, beats, polled };
}

describe('startup', () => {
  it('sets the command and the «Кабинет» menu button before polling', async () => {
    const t = await run([() => []]);
    expect(t.calls.slice(0, 5)).toEqual([
      { method: 'getMe', params: {} },
      { method: 'deleteWebhook', params: { drop_pending_updates: false } },
      { method: 'setMyCommands', params: { commands: [{ command: 'start', description: 'Старт' }, { command: 'link', description: 'Ссылка для входа в браузере' }] } },
      { method: 'setChatMenuButton', params: { menu_button: { type: 'web_app', text: 'Мой магазин', web_app: { url: WEB_URL } } } },
      { method: 'getUpdates', params: { timeout: 0, allowed_updates: ['message', 'callback_query'] } },
    ]);
  });

  it('retries the setup after a network error', async () => {
    let failed = false;
    const t = await run([() => []], (c) => {
      if (c.method === 'setMyCommands' && !failed) {
        failed = true;
        throw new BotApiError(c.method, null);
      }
      return true;
    });
    expect(t.calls.filter((c) => c.method === 'setMyCommands')).toHaveLength(2);
    expect(t.calls.filter((c) => c.method === 'setChatMenuButton')).toHaveLength(1);
    expect(t.slept).toEqual([1000]);
  });

  it.each(['setMyCommands', 'setChatMenuButton'])('a refused %s (400) does not keep the bot from polling', async (method) => {
    const t = await run([() => [{ update_id: 1 }], () => []], (c) => {
      if (c.method === method) throw new BotApiError(c.method, 400);
      return true;
    });
    expect(t.calls.filter((c) => c.method === method)).toHaveLength(1);
    expect(t.slept).toEqual([]);
    expect(t.handled).toHaveLength(1);
    expect(lines.join('\n')).toContain('bot.setup_skipped');
  });

  it.each([
    ['setChatMenuButton', 429],
    ['setMyCommands', 502],
    ['deleteWebhook', 400],
  ])('%s answering %i is retried', async (method, status) => {
    let failed = false;
    const t = await run([() => []], (c) => {
      if (c.method === method && !failed) {
        failed = true;
        throw new BotApiError(c.method, status);
      }
      return true;
    });
    expect(t.calls.filter((c) => c.method === method)).toHaveLength(2);
  });

  it.each([401, 404])('stops with an error on %i: the token is wrong', async (status) => {
    await expect(
      run([() => []], (c) => {
        throw new BotApiError(c.method, status);
      }),
    ).rejects.toMatchObject({ status });
  });
});

describe('long polling', () => {
  it('handles each update once, moves the offset and confirms it on stop', async () => {
    const t = await run([() => [{ update_id: 5 }, { update_id: 6 }], () => [{ update_id: 7 }], () => []]);
    expect(t.handled).toEqual([{ update_id: 5 }, { update_id: 6 }, { update_id: 7 }]);
    expect(t.polled.map((p) => [p.offset, p.timeout])).toEqual([
      [undefined, 0],
      [7, 50],
      [8, 50],
      [8, 0],
    ]);
    expect(t.beats).toBe(3);
  });

  it('backs off on errors, honours retry_after, resets after success', async () => {
    const fail = (status: number | null, after: number | null = null) => () => {
      throw new BotApiError('getUpdates', status, after);
    };
    const t = await run([fail(null), fail(409), fail(429, 40), () => [], fail(502), () => []]);
    expect(t.slept).toEqual([1000, 2000, 40_000, 1000]);
    expect(t.beats).toBe(2);
    expect(lines.join('\n')).toContain('409');
  });

  it('caps the backoff at 30 s and treats a non-array answer as an error', async () => {
    const bad = () => ({ nope: true });
    const t = await run([bad, bad, bad, bad, bad, bad, bad, () => []]);
    expect(t.slept).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  });

  it('goes on after a handler error, without logging its message', async () => {
    const seen: unknown[] = [];
    await run([() => [{ update_id: 1 }, { update_id: 2 }], () => []], undefined, async (u) => {
      seen.push(u);
      throw new Error('text of the user');
    });
    expect(seen).toHaveLength(2);
    expect(lines.join('\n')).not.toContain('text of the user');
  });
});
