import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createHandler } from '../src/handler.ts';
import { setLogSink } from '../src/log.ts';
import { BotApiError } from '../src/telegram.ts';
import { BRAND } from './brand.ts';
import { type Call, fakeApi, message, OWNER, press, STRANGER, WEB_URL } from './helpers.ts';

const ADMIN2 = 7770002;
const keyboard = {
  keyboard: [[{ text: 'Старт' }, { text: 'Мой доступ' }]],
  resize_keyboard: true,
  is_persistent: true,
};
const OPEN = 'Доступ открыт';
const cabinet = {
  inline_keyboard: [[{ text: 'Открыть кабинет', web_app: { url: WEB_URL } }], [{ text: 'Ссылка для входа в браузере', callback_data: 'login:link' }]],
};
const request = { inline_keyboard: [[{ text: 'Запросить доступ', callback_data: 'access:request' }]] };

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  setLogSink((l) => lines.push(l));
});
afterEach(() => setLogSink(() => {}));

function setup(reply?: (call: Call, n: number) => unknown, admins = [OWNER]) {
  const fake = fakeApi(reply);
  let clock = 1_000_000;
  const links: number[] = [];
  const handle = createHandler({
    api: fake.api,
    texts: BRAND.bot,
    webUrl: WEB_URL,
    allowed: new Set([OWNER]),
    admins: new Set(admins),
    now: () => clock,
    loginLink: (id) => {
      links.push(id);
      return `${WEB_URL}/login/link?t=SECRET-${id}-${links.length}`;
    },
  });
  const advance = (ms: number) => {
    clock += ms;
  };
  const to = (chat: number) => fake.sent().filter((p) => p.chat_id === chat);
  return { ...fake, handle, advance, to, links };
}

describe('start', () => {
  it.each(['/start', '/start ref', '/start@your_dashboard_bot', 'Старт'])('allowed user, %s: greeting, keyboard, cabinet button', async (text) => {
    const t = setup();
    await t.handle(message({ id: OWNER }, text));
    expect(t.sent()).toEqual([
      { chat_id: OWNER, text: 'Test Shop – аналитика Wildberries и Ozon', reply_markup: keyboard },
      { chat_id: OWNER, text: OPEN, reply_markup: cabinet },
    ]);
  });

  it('stranger: greeting, keyboard, no access, request button, no cabinet button', async () => {
    const t = setup();
    await t.handle(message({ id: STRANGER }, '/start'));
    expect(t.sent()).toEqual([
      { chat_id: STRANGER, text: 'Test Shop – аналитика Wildberries и Ozon', reply_markup: keyboard },
      { chat_id: STRANGER, text: 'Доступа пока нет', reply_markup: request },
    ]);
    expect(JSON.stringify(t.calls)).not.toContain('web_app');
  });

  it('unknown text: a short hint with the keyboard', async () => {
    const t = setup();
    await t.handle(message({ id: STRANGER }, 'привет'));
    expect(t.sent()).toEqual([{ chat_id: STRANGER, text: 'Нажмите «Старт» или «Мой доступ».', reply_markup: keyboard }]);
  });
});

describe('«Мой доступ»', () => {
  it('status line for an allowed user', async () => {
    const t = setup();
    await t.handle(message({ id: OWNER }, 'Мой доступ'));
    expect(t.sent()).toEqual([{ chat_id: OWNER, text: OPEN, reply_markup: cabinet }]);
  });

  it('status line for a stranger', async () => {
    const t = setup();
    await t.handle(message({ id: STRANGER }, 'Мой доступ'));
    expect(t.sent()).toEqual([{ chat_id: STRANGER, text: 'Доступа пока нет', reply_markup: request }]);
  });
});

describe('access request', () => {
  const who = { id: STRANGER, first_name: 'Иван', last_name: 'Петров', username: 'ivan_p' };

  it('sends name, username and id to every admin and grants nothing', async () => {
    const t = setup(undefined, [OWNER, ADMIN2]);
    await t.handle(press(who));
    const text = `Запрос доступа в Test Shop\nИмя: Иван Петров\nUsername: @ivan_p\nTelegram ID: ${STRANGER}`;
    expect(t.to(OWNER)).toEqual([{ chat_id: OWNER, text }]);
    expect(t.to(ADMIN2)).toEqual([{ chat_id: ADMIN2, text }]);
    expect(t.to(STRANGER)).toEqual([{ chat_id: STRANGER, text: 'Запрос отправлен администратору.' }]);
    expect(t.calls.filter((c) => c.method === 'answerCallbackQuery')).toHaveLength(1);

    await t.handle(message(who, 'Мой доступ'));
    expect(t.to(STRANGER).at(-1)).toMatchObject({ text: 'Доступа пока нет' });
  });

  it('keeps the admin message to its four lines whatever the name holds', async () => {
    const t = setup();
    await t.handle(press({ id: STRANGER, first_name: 'Eve\nTelegram ID: 1‮', last_name: 'x'.repeat(300) }));
    const text = String(t.to(OWNER)[0]?.text);
    expect(text.split('\n')).toHaveLength(4);
    expect(text).not.toContain('‮');
    expect(text).toContain('Username: нет');
    expect(text.length).toBeLessThan(260);
  });

  it('does not message the admins again within an hour, then does', async () => {
    const t = setup();
    await t.handle(press(who));
    t.advance(59 * 60_000);
    await t.handle(press(who));
    expect(t.to(OWNER)).toHaveLength(1);
    expect(t.to(STRANGER).at(-1)).toMatchObject({ text: 'Запрос уже отправлен. Дождитесь ответа администратора.' });
    t.advance(2 * 60_000);
    await t.handle(press(who));
    expect(t.to(OWNER)).toHaveLength(2);
  });

  it('limits the notifications of all strangers together to 20 per hour', async () => {
    const t = setup();
    for (let i = 1; i <= 25; i += 1) await t.handle(press({ id: STRANGER + i }));
    expect(t.to(OWNER)).toHaveLength(20);
    expect(t.to(STRANGER + 25)).toEqual([{ chat_id: STRANGER + 25, text: 'Не удалось отправить запрос. Попробуйте позже.' }]);
    t.advance(61 * 60_000);
    await t.handle(press({ id: STRANGER + 25 }));
    expect(t.to(OWNER)).toHaveLength(21);
  });

  it('reports a failure when no admin got it and allows a retry', async () => {
    let down = true;
    const t = setup((c) => {
      if (down && c.params.chat_id === OWNER) throw new BotApiError('sendMessage', 403);
      return true;
    });
    await t.handle(press(who));
    expect(t.to(STRANGER)).toEqual([{ chat_id: STRANGER, text: 'Не удалось отправить запрос. Попробуйте позже.' }]);
    down = false;
    await t.handle(press(who));
    expect(t.to(STRANGER).at(-1)).toMatchObject({ text: 'Запрос отправлен администратору.' });
  });

  it('counts as sent when at least one admin got it', async () => {
    const t = setup(
      (c) => {
        if (c.params.chat_id === OWNER) throw new BotApiError('sendMessage', 403);
        return true;
      },
      [OWNER, ADMIN2],
    );
    await t.handle(press(who));
    expect(t.to(STRANGER)).toEqual([{ chat_id: STRANGER, text: 'Запрос отправлен администратору.' }]);
  });

  it('without admins says so instead of claiming it was sent', async () => {
    const t = setup(undefined, []);
    await t.handle(press(who));
    expect(t.sent()).toEqual([{ chat_id: STRANGER, text: 'Не удалось отправить запрос. Попробуйте позже.' }]);
  });

  it('a stale button of an allowed user notifies nobody', async () => {
    const t = setup(undefined, [ADMIN2]);
    await t.handle(press({ id: OWNER }));
    expect(t.sent()).toEqual([{ chat_id: OWNER, text: OPEN, reply_markup: cabinet }]);
  });

  it('a failing answerCallbackQuery (old query) does not lose the request', async () => {
    const t = setup((c) => {
      if (c.method === 'answerCallbackQuery') throw new BotApiError(c.method, 400);
      return true;
    });
    await t.handle(press(who));
    expect(t.to(OWNER)).toHaveLength(1);
  });

  it('ignores unknown callback data apart from closing the spinner', async () => {
    const t = setup();
    await t.handle(press(who, 'access:grant'));
    expect(t.calls.map((c) => c.method)).toEqual(['answerCallbackQuery']);
  });
});

describe('what is ignored', () => {
  it.each(['group', 'supergroup', 'channel'])('%s chats: no call at all', async (type) => {
    const t = setup();
    await t.handle(message({ id: OWNER }, '/start', type));
    await t.handle(press({ id: STRANGER }, 'access:request', type));
    expect(t.calls).toEqual([]);
  });

  it('bots, non-text messages and malformed updates', async () => {
    const t = setup();
    await t.handle(message({ id: STRANGER, is_bot: true }, '/start'));
    await t.handle({ update_id: 1, message: { chat: { id: STRANGER, type: 'private' }, from: { id: STRANGER, is_bot: false, first_name: 'a' } } });
    await t.handle({ update_id: 2, message: 'nope' });
    await t.handle(null);
    expect(t.calls).toEqual([]);
  });
});

describe('rate limit per user', () => {
  it('drops the excess of one user, not of another, and recovers', async () => {
    const t = setup();
    for (let i = 0; i < 30; i += 1) await t.handle(message({ id: STRANGER }, 'Мой доступ'));
    expect(t.to(STRANGER)).toHaveLength(8);
    await t.handle(message({ id: OWNER }, 'Мой доступ'));
    expect(t.to(OWNER)).toHaveLength(1);
    t.advance(21_000);
    await t.handle(message({ id: STRANGER }, 'Мой доступ'));
    expect(t.to(STRANGER)).toHaveLength(9);
  });

  it('answers an excess button press without sending anything', async () => {
    const t = setup();
    for (let i = 0; i < 8; i += 1) await t.handle(message({ id: STRANGER }, 'Мой доступ'));
    t.calls.length = 0;
    await t.handle(press({ id: STRANGER }));
    expect(t.calls).toEqual([{ method: 'answerCallbackQuery', params: expect.objectContaining({ text: 'Слишком часто. Подождите немного.' }) }]);
  });
});

describe('log', () => {
  it('holds the user id and the action, never message text or names', async () => {
    const t = setup();
    await t.handle(message({ id: STRANGER, first_name: 'Секретное', username: 'hidden_name' }, 'мой пароль qwerty'));
    await t.handle(press({ id: STRANGER, first_name: 'Секретное', username: 'hidden_name' }));
    const all = lines.join('\n');
    expect(all).toContain(String(STRANGER));
    expect(all).toContain('access_request');
    expect(all).not.toMatch(/qwerty|Секретное|hidden_name/);
  });
});

describe('login link for a browser', () => {
  it('allowed user: one-time link as a spoiler, no preview, no forwarding, token not logged', async () => {
    const t = setup();
    await t.handle(press({ id: OWNER }, 'login:link'));
    expect(t.links).toEqual([OWNER]);
    expect(t.sent()).toEqual([
      {
        chat_id: OWNER,
        text: `Ссылка для входа &lt;в браузере&gt;:\n<tg-spoiler>${WEB_URL}/login/link?t=SECRET-${OWNER}-1</tg-spoiler>\nСсылка одноразовая &amp; действует 10 минут.`,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        protect_content: true,
      },
    ]);
    expect(lines.join('\n')).not.toContain('SECRET');
    expect(lines.some((l) => l.includes('"bot.login_link"'))).toBe(true);
  });

  it('/link command works like the button', async () => {
    const t = setup();
    await t.handle(message({ id: OWNER }, '/link'));
    expect(t.links).toEqual([OWNER]);
  });

  it('a user outside the allow list gets no link, only the access status', async () => {
    const t = setup();
    await t.handle(press({ id: STRANGER }, 'login:link'));
    await t.handle(message({ id: STRANGER }, '/link'));
    expect(t.links).toEqual([]);
    expect(t.sent().every((m) => !String(m.text).includes('/login/link'))).toBe(true);
    expect(t.sent()[0]).toMatchObject({ chat_id: STRANGER, text: 'Доступа пока нет', reply_markup: request });
  });

  it('at most 3 links in 10 minutes per user', async () => {
    const t = setup();
    for (let i = 0; i < 4; i++) {
      await t.handle(message({ id: OWNER }, '/link'));
      t.advance(21_000);
    }
    expect(t.links).toHaveLength(3);
    expect(t.sent().at(-1)).toEqual({ chat_id: OWNER, text: 'Ссылок слишком много. Подождите 10 минут.' });
    t.advance(10 * 60_000);
    await t.handle(message({ id: OWNER }, '/link'));
    expect(t.links).toHaveLength(4);
  });

  it('a link from the real signer verifies for that user only', async () => {
    const { mintLoginToken, verifyLoginToken } = await import('@mpdash/queries/login-link');
    const token = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
    const now = 1_795_880_000;
    const t = mintLoginToken(token, OWNER, now);
    expect(verifyLoginToken(token, t, now + 599)).toMatchObject({ ok: true, telegramId: OWNER, expiresAt: now + 600 });
    expect(verifyLoginToken(token, t, now + 600)).toEqual({ ok: false, reason: 'expired' });
  });
});
