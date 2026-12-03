// How a journal event (app.api_event, 0025) reads on «Подключения и API»: a short title, where it
// happened, the status colour. Pure functions (test/agent-prompt.test.ts).
import type { ApiEventRow } from '@mpdash/queries';

const TITLES: Record<Exclude<ApiEventRow['kind'], 'request'>, string> = {
  'device.start': 'Запрос на подключение',
  'device.code_wrong': 'Введён неверный код',
  'device.locked': 'Ввод кода заблокирован на 10 минут',
  'device.approved': 'Подключение разрешено',
  'device.denied': 'Подключение отклонено',
  'token.issued': 'Ключ выдан устройству',
  'token.revoked': 'Устройство отключено',
};

const SURFACES: Record<ApiEventRow['surface'], string> = { rest: 'REST API', mcp: 'MCP', oauth: 'вход', web: 'кабинет' };

export function eventTitle(e: Pick<ApiEventRow, 'kind' | 'endpoint'> & { detail?: string | null }): string {
  const lost = /^journal_dropped:([0-9]{1,9})$/.exec(e.detail ?? '')?.[1];
  if (e.kind === 'request' && lost) return `Не записано в журнал запросов этого устройства: ${lost} (очередь записи была переполнена)`;
  if (e.kind === 'request') return e.endpoint ?? 'запрос';
  if (e.kind === 'device.denied' && e.detail === 'cancelled') return 'Разрешение отменено до выдачи ключа';
  return TITLES[e.kind];
}

export function surfaceLabel(s: ApiEventRow['surface']): string {
  return SURFACES[s];
}

/** Badge class: 2xx/3xx good, 401/403 bad, other 4xx/5xx warn; events without status – none. */
export function statusClass(status: number | null, detail: string | null): '' | 'good' | 'warn' | 'bad' {
  if (status === null) return '';
  if (status === 401 || status === 403) return 'bad';
  if (status >= 400) return 'warn';
  return detail ? 'warn' : 'good';
}

/** Who the row is about: the device, else the user who acted. */
export function eventWho(e: Pick<ApiEventRow, 'clientName' | 'actor'>): string {
  return e.clientName ?? e.actor ?? '–';
}

/** Outcome of «Отменить» shown on «Подключения и API» (`?cancel=`), or null. */
export function cancelNotice(sp: Record<string, string | string[] | undefined>): { text: string; error: boolean } | null {
  const v = Array.isArray(sp.cancel) ? sp.cancel[0] : sp.cancel;
  if (v === 'cancelled') return { text: 'Вход отменён: устройство получит отказ, ключ не будет выдан.', error: false };
  if (v === 'gone') return { text: 'Отменить уже нельзя: устройство успело получить ключ или вход истёк. Если ключ выдан – нажмите «Отключить» в карточке устройства.', error: true };
  if (v === 'busy') return { text: 'Сервис входа сейчас занят – нажмите «Отменить» ещё раз через минуту.', error: true };
  if (v === 'forbidden') return { text: 'Эта учётная запись не может отменять входы. Войдите в кабинет заново.', error: true };
  return null;
}

/** ?device=<uuid>&before=<id> of the journal: anything malformed is ignored. */
export function journalParams(sp: Record<string, string | string[] | undefined>): { device: string | null; before: string | null } {
  const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);
  const d = one(sp.device);
  const b = one(sp.before);
  return {
    device: d && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(d) ? d.toLowerCase() : null,
    before: b && /^[1-9][0-9]{0,17}$/.test(b) ? b : null,
  };
}
