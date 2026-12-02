// What the bot answers to one update. Private chats only. Access is the allow list from the
// environment: the bot never grants it, it only tells the admins that somebody asks. An allowed
// user may ask for a one-time login link for a normal browser (docs/web/README.md); the link is
// signed by `loginLink`, sent as a spoiler, never logged.
import { z } from 'zod';

import type { BotTexts } from '@mpdash/queries/brand';

import { log } from './log.ts';
import { SlidingWindow } from './ratelimit.ts';
import { type BotApi, BotApiError } from './telegram.ts';

const REQUEST_ACCESS = 'access:request';
const LOGIN_LINK = 'login:link';

const HOUR_MS = 60 * 60_000;
// One user: 8 actions per 20 s. Access requests: one per user and hour, 20 per hour in total,
// so that a crowd of accounts cannot flood the admins.
const USER_LIMIT = 8;
const USER_WINDOW_MS = 20_000;
const REQUESTS_PER_HOUR = 20;
// Login links: 3 per user in 10 minutes (each one is valid 10 minutes).
const LINKS_PER_WINDOW = 3;
const LINK_WINDOW_MS = 10 * 60_000;

const User = z.object({
  id: z.number().int().positive(),
  is_bot: z.boolean(),
  first_name: z.string(),
  last_name: z.string().optional(),
  username: z.string().optional(),
});
type User = z.infer<typeof User>;

const Chat = z.object({ id: z.number().int(), type: z.string() });

const Update = z.object({
  message: z.object({ chat: Chat, from: User.optional(), text: z.string().optional() }).optional(),
  callback_query: z
    .object({ id: z.string(), from: User, data: z.string().optional(), message: z.object({ chat: Chat }).optional() })
    .optional(),
});

export interface HandlerDeps {
  api: BotApi;
  /** Texts and button labels of brand.json. */
  texts: BotTexts;
  webUrl: string;
  allowed: ReadonlySet<number>;
  admins: ReadonlySet<number>;
  now: () => number;
  /** Full URL of a new one-time login link for this Telegram id (holds a secret token). */
  loginLink: (telegramId: number) => string;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A name from Telegram as one short line: no line breaks, control or direction characters. */
function oneLine(value: string): string {
  const clean = value.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const chars = Array.from(clean);
  return chars.length > 64 ? `${chars.slice(0, 64).join('')}…` : clean;
}

function adminText(title: string, user: User): string {
  const name = oneLine([user.first_name, user.last_name].filter(Boolean).join(' '));
  const username = user.username ? `@${oneLine(user.username)}` : 'нет';
  return `${title}\nИмя: ${name || 'нет'}\nUsername: ${username}\nTelegram ID: ${user.id}`;
}

/** /link, /link@botname. */
function isLinkCommand(text: string): boolean {
  return /^\/link(@\w+)?$/.test(text.trim());
}

/** /start, /start payload, /start@botname. */
function isStart(text: string): boolean {
  return /^\/start(@\w+)?(\s|$)/.test(text);
}

export function createHandler(deps: HandlerDeps): (update: unknown) => Promise<void> {
  const { api, texts, allowed, admins, now } = deps;
  const perUser = new SlidingWindow(USER_LIMIT, USER_WINDOW_MS);
  const perRequester = new SlidingWindow(1, HOUR_MS);
  const allRequests = new SlidingWindow(REQUESTS_PER_HOUR, HOUR_MS);
  const perLinkUser = new SlidingWindow(LINKS_PER_WINDOW, LINK_WINDOW_MS);

  const keyboard = {
    keyboard: [[{ text: texts.buttonStart }, { text: texts.buttonAccess }]],
    resize_keyboard: true,
    is_persistent: true,
  };

  async function send(chatId: number, text: string, markup?: Record<string, unknown>): Promise<void> {
    await api.call('sendMessage', { chat_id: chatId, text, ...(markup ? { reply_markup: markup } : {}) });
  }

  /** The access status with the button that fits it. */
  async function sendStatus(userId: number): Promise<void> {
    if (allowed.has(userId)) {
      await send(userId, texts.open, {
        inline_keyboard: [[{ text: texts.buttonOpen, web_app: { url: deps.webUrl } }], [{ text: texts.buttonLink, callback_data: LOGIN_LINK }]],
      });
    } else {
      await send(userId, texts.closed, { inline_keyboard: [[{ text: texts.buttonRequest, callback_data: REQUEST_ACCESS }]] });
    }
  }

  /** True when at least one admin got the request. */
  async function notifyAdmins(user: User): Promise<boolean> {
    const text = adminText(texts.adminRequest, user);
    let delivered = 0;
    for (const admin of admins) {
      try {
        await send(admin, text);
        delivered += 1;
      } catch (error) {
        // 403: this admin has not started the bot yet or has blocked it.
        const status = error instanceof BotApiError ? (error.status ?? undefined) : undefined;
        log('bot.admin_notify_failed', { user_id: admin, status });
      }
    }
    return delivered > 0;
  }

  async function requestAccess(user: User): Promise<void> {
    if (allowed.has(user.id)) return sendStatus(user.id);
    const at = now();
    if (!perRequester.allowed(user.id, at)) return send(user.id, texts.pending);
    // One shared key: the limit of all requesters together. A failed delivery counts too.
    if (admins.size === 0 || !allRequests.take(0, at)) {
      log('bot.access_request_dropped', { user_id: user.id, code: admins.size === 0 ? 'no_admins' : 'hourly_limit' });
      return send(user.id, texts.failed);
    }
    const delivered = await notifyAdmins(user);
    if (delivered) perRequester.add(user.id, at);
    log('bot.access_request', { user_id: user.id, code: delivered ? 'sent' : 'not_delivered' });
    await send(user.id, delivered ? texts.requested : texts.failed);
  }

  /** One-time login link for a normal browser: allowed users only, hidden as a spoiler. */
  async function sendLoginLink(userId: number): Promise<void> {
    if (!allowed.has(userId)) return sendStatus(userId);
    if (!perLinkUser.take(userId, now())) return send(userId, texts.linkTooMany);
    const url = deps.loginLink(userId);
    await api.call('sendMessage', {
      chat_id: userId,
      text: `${escapeHtml(texts.linkTitle)}\n<tg-spoiler>${escapeHtml(url)}</tg-spoiler>\n${escapeHtml(texts.linkNote)}`,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      // No forwarding or saving of this message in Telegram.
      protect_content: true,
    });
    log('bot.login_link', { user_id: userId, code: 'sent' });
  }

  /** Stops the spinner of the button. Telegram refuses old queries: not a reason to stop. */
  async function answerPress(id: string, text?: string): Promise<void> {
    try {
      await api.call('answerCallbackQuery', { callback_query_id: id, ...(text ? { text } : {}) });
    } catch {
      log('bot.callback_answer_failed');
    }
  }

  return async function handle(update: unknown): Promise<void> {
    const parsed = Update.safeParse(update);
    if (!parsed.success) return;
    const { message, callback_query: press } = parsed.data;

    if (press) {
      if (press.message?.chat.type !== 'private' || press.from.is_bot) return;
      if (!perUser.take(press.from.id, now())) return answerPress(press.id, texts.tooFast);
      await answerPress(press.id);
      if (press.data === LOGIN_LINK) {
        log('bot.update', { user_id: press.from.id, action: 'login_link' });
        return sendLoginLink(press.from.id);
      }
      if (press.data !== REQUEST_ACCESS) return;
      log('bot.update', { user_id: press.from.id, action: 'access_request' });
      return requestAccess(press.from);
    }

    if (!message || message.chat.type !== 'private') return;
    const { from, text } = message;
    if (!from || from.is_bot || text === undefined) return;
    // Over the limit: silence, so that a flood is not answered with a flood.
    if (!perUser.take(from.id, now())) return;

    if (text === texts.buttonStart || isStart(text)) {
      log('bot.update', { user_id: from.id, action: 'start' });
      // Two messages: one message carries either the reply keyboard or the inline button.
      await send(from.id, texts.greeting, keyboard);
      return sendStatus(from.id);
    }
    if (isLinkCommand(text)) {
      log('bot.update', { user_id: from.id, action: 'login_link' });
      return sendLoginLink(from.id);
    }
    if (text === texts.buttonAccess) {
      log('bot.update', { user_id: from.id, action: 'my_access' });
      return sendStatus(from.id);
    }
    log('bot.update', { user_id: from.id, action: 'other' });
    return send(from.id, texts.hint, keyboard);
  };
}
