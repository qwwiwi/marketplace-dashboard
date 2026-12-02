// bot service: the Telegram bot of the cabinet, long polling (no webhook, no port).
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { brand } from '@mpdash/queries/brand';
import { mintLoginToken } from '@mpdash/queries/login-link';

import { loadConfig } from './config.ts';
import { createHandler } from './handler.ts';
import { log } from './log.ts';
import { runBot } from './runner.ts';
import { BotApiError, createBotApi } from './telegram.ts';

const stop = new AbortController();
process.on('SIGTERM', () => stop.abort());
process.on('SIGINT', () => stop.abort());

try {
  const config = loadConfig();
  const api = createBotApi(config.token);
  // Counts only: who is on the lists stays in the environment.
  log('bot.start', { action: 'allowed', count: config.allowed.size });
  log('bot.start', { action: 'admins', count: config.admins.size });
  await runBot({
    api,
    webUrl: config.webUrl,
    texts: brand.bot,
    handle: createHandler({
      api,
      webUrl: config.webUrl,
      texts: brand.bot,
      allowed: config.allowed,
      admins: config.admins,
      now: Date.now,
      // Signed with a key derived from the bot token; the web app checks it and uses it once.
      loginLink: (id) => `${config.webUrl}/login/link?t=${mintLoginToken(config.token, id, Math.floor(Date.now() / 1000))}`,
    }),
    signal: stop.signal,
    onPoll: () => writeFileSync(config.heartbeatFile, `${new Date().toISOString()}\n`),
    // Rejects only when stopped, and then the loop ends by itself.
    sleep: (ms, signal) => delay(ms, undefined, { signal }).catch(() => undefined),
  });
  log('bot.stop');
} catch (error) {
  if (error instanceof BotApiError) {
    log('bot.fatal', { method: error.method, status: error.status ?? undefined, code: 'bot_api' });
  } else {
    // Configuration errors name the variable or the file, never a value of the token.
    log('bot.fatal', { code: error instanceof Error ? error.message : 'unknown' });
  }
  process.exit(1);
}
