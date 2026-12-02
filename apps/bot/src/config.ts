// Environment of the bot. The token comes from a 0600 secret file (MPDASH_BOT_TOKEN overrides it
// for a local run) and never appears in an error or a log.
import { readFileSync } from 'node:fs';

import { z } from 'zod';

const TOKEN = /^[0-9]{3,20}:[A-Za-z0-9_-]{30,100}$/;

/** Comma-separated Telegram user ids; empty = nobody. */
const TgIds = z
  .string()
  .default('')
  .transform((value, ctx) => {
    const ids = new Set<number>();
    for (const part of value.split(',').map((p) => p.trim()).filter((p) => p !== '')) {
      const id = Number(part);
      if (!/^[1-9][0-9]*$/.test(part) || !Number.isSafeInteger(id)) {
        ctx.addIssue({ code: 'custom', message: 'expected comma-separated Telegram user ids' });
        return z.NEVER;
      }
      ids.add(id);
    }
    return ids;
  });

const Env = z.object({
  MPDASH_BOT_TOKEN: z.string().optional(),
  MPDASH_BOT_TOKEN_FILE: z.string().default('/run/secrets/telegram-bot.token'),
  // Telegram opens a Mini App only over https.
  MPDASH_WEB_URL: z.string().url().startsWith('https://'),
  MPDASH_BOT_ALLOWED_TG_IDS: TgIds,
  MPDASH_BOT_ADMIN_TG_IDS: TgIds,
  // Touched after every successful getUpdates; the compose healthcheck reads its age.
  MPDASH_BOT_HEARTBEAT_FILE: z.string().default('/tmp/bot-heartbeat'),
});

export interface BotConfig {
  token: string;
  webUrl: string;
  allowed: ReadonlySet<number>;
  admins: ReadonlySet<number>;
  heartbeatFile: string;
}

function readToken(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new Error(`cannot read the token file ${file}`);
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  const parsed = Env.safeParse(env);
  // One line per problem: the variable and what is wrong, never its value.
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const e = parsed.data;
  const token = (e.MPDASH_BOT_TOKEN || readToken(e.MPDASH_BOT_TOKEN_FILE)).trim();
  if (!TOKEN.test(token)) throw new Error('the bot token has an unexpected format');
  return {
    token,
    webUrl: e.MPDASH_WEB_URL,
    allowed: e.MPDASH_BOT_ALLOWED_TG_IDS,
    admins: e.MPDASH_BOT_ADMIN_TG_IDS,
    heartbeatFile: e.MPDASH_BOT_HEARTBEAT_FILE,
  };
}
