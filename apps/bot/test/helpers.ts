import type { BotApi } from '../src/telegram.ts';

export interface Call {
  method: string;
  params: Record<string, unknown>;
}

export const WEB_URL = 'https://cabinet.example';
export const OWNER = 100000001;
export const STRANGER = 5550001;

/** Fake Bot API: records every call; `reply` may return a result or throw. No network. */
export function fakeApi(reply: (call: Call, n: number) => unknown = () => true) {
  const calls: Call[] = [];
  const api: BotApi = {
    call: async (method, params = {}) => {
      const call = { method, params };
      calls.push(call);
      return reply(call, calls.length);
    },
  };
  const sent = () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.params);
  return { api, calls, sent };
}

let updateId = 100;

export interface Who {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  is_bot?: boolean;
}

const user = (w: Who) => ({ is_bot: false, first_name: 'Иван', ...w });

export function message(who: Who, text: string, chatType = 'private') {
  updateId += 1;
  const chatId = chatType === 'private' ? who.id : -100123;
  return { update_id: updateId, message: { message_id: 1, date: 0, chat: { id: chatId, type: chatType }, from: user(who), text } };
}

export function press(who: Who, data = 'access:request', chatType = 'private') {
  updateId += 1;
  const chatId = chatType === 'private' ? who.id : -100123;
  return {
    update_id: updateId,
    callback_query: { id: `cb${updateId}`, from: user(who), data, message: { message_id: 2, date: 0, chat: { id: chatId, type: chatType } } },
  };
}
