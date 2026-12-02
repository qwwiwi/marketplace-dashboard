// Startup (command list, menu button) and long polling. No webhook, no inbound port.
import { z } from 'zod';

import type { BotTexts } from '@mpdash/queries/brand';

import { log } from './log.ts';
import { type BotApi, BotApiError } from './telegram.ts';

const POLL_SECONDS = 50;
const ALLOWED_UPDATES = ['message', 'callback_query'];
const MIN_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;

const UpdateId = z.object({ update_id: z.number().int() });

export interface RunnerDeps {
  api: BotApi;
  webUrl: string;
  /** Texts and button labels of brand.json. */
  texts: BotTexts;
  handle: (update: unknown) => Promise<void>;
  signal: AbortSignal;
  /** Called after every successful getUpdates (heartbeat). */
  onPoll: () => void;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

function errorFields(error: unknown): { method?: string; status?: number; code: string } {
  if (error instanceof BotApiError) {
    return { method: error.method, status: error.status ?? undefined, code: 'bot_api' };
  }
  // Only the class name: a message may quote data.
  return { code: error instanceof Error ? error.name : 'unknown' };
}

/** 401 / 404 = Telegram does not know the token: retrying cannot help. */
function badToken(error: unknown): boolean {
  return error instanceof BotApiError && (error.status === 401 || error.status === 404);
}

/** The command list and the menu button: if Telegram refuses one for good, the bot still answers. */
function skippable(method: string, error: unknown): boolean {
  const status = error instanceof BotApiError ? error.status : null;
  const refused = status !== null && status >= 400 && status < 500 && status !== 429;
  return refused && (method === 'setMyCommands' || method === 'setChatMenuButton');
}

function delayFor(error: unknown, backoff: number): number {
  const asked = error instanceof BotApiError ? error.retryAfter : null;
  return asked === null ? backoff : Math.max(asked * 1000, backoff);
}

async function setup({ api, webUrl, texts, signal, sleep }: RunnerDeps): Promise<void> {
  const steps: [string, Record<string, unknown>][] = [
    ['getMe', {}],
    // getUpdates answers 409 while a webhook is set. Pending updates are kept.
    ['deleteWebhook', { drop_pending_updates: false }],
    ['setMyCommands', { commands: [{ command: 'start', description: texts.buttonStart }, { command: 'link', description: texts.buttonLink }] }],
    ['setChatMenuButton', { menu_button: { type: 'web_app', text: texts.menuButton, web_app: { url: webUrl } } }],
  ];
  let backoff = MIN_DELAY_MS;
  for (const [method, params] of steps) {
    while (!signal.aborted) {
      try {
        await api.call(method, params, { signal });
        backoff = MIN_DELAY_MS;
        break;
      } catch (error) {
        if (signal.aborted) return;
        if (badToken(error)) throw error;
        if (skippable(method, error)) {
          log('bot.setup_skipped', errorFields(error));
          break;
        }
        log('bot.setup_failed', errorFields(error));
        await sleep(delayFor(error, backoff), signal);
        backoff = Math.min(backoff * 2, MAX_DELAY_MS);
      }
    }
  }
}

export async function runBot(deps: RunnerDeps): Promise<void> {
  const { api, handle, signal, onPoll, sleep } = deps;
  await setup(deps);
  if (signal.aborted) return;
  log('bot.polling');

  let offset: number | undefined;
  // The first call returns at once, so the heartbeat exists right after the start.
  let wait = 0;
  let backoff = MIN_DELAY_MS;
  while (!signal.aborted) {
    let updates: unknown[];
    try {
      const result = await api.call(
        'getUpdates',
        { ...(offset === undefined ? {} : { offset }), timeout: wait, allowed_updates: ALLOWED_UPDATES },
        { signal, timeoutMs: (wait + 10) * 1000 },
      );
      if (!Array.isArray(result)) throw new BotApiError('getUpdates', null);
      updates = result;
    } catch (error) {
      // A poll cut short by the stop is no error.
      if (signal.aborted) break;
      if (badToken(error)) throw error;
      // 409: a second process polls with the same token.
      log('bot.poll_failed', errorFields(error));
      await sleep(delayFor(error, backoff), signal);
      backoff = Math.min(backoff * 2, MAX_DELAY_MS);
      continue;
    }
    wait = POLL_SECONDS;
    backoff = MIN_DELAY_MS;
    onPoll();
    for (const update of updates) {
      const id = UpdateId.safeParse(update);
      if (!id.success) continue;
      offset = id.data.update_id + 1;
      try {
        await handle(update);
      } catch (error) {
        // The update is not repeated: a message that always fails must not block the queue.
        log('bot.handle_failed', errorFields(error));
      }
    }
  }
  if (offset === undefined) return;
  // Confirm what was handled, so a restart does not answer it twice.
  try {
    await api.call('getUpdates', { offset, timeout: 0, limit: 1, allowed_updates: ALLOWED_UPDATES }, { timeoutMs: 5000 });
  } catch (error) {
    log('bot.confirm_failed', errorFields(error));
  }
}
