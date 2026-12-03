'use server';

import { headers } from 'next/headers';

import { addressBucket, decideDevice, formatUserCode, lookupUserCode } from '@mpdash/queries';
import { EDGE_HEADER, edgeAllowed } from '@mpdash/queries/edge';

import { db } from '@/lib/db.ts';
import { edgeSecret } from '@/lib/env.ts';
import { clientKey } from '@/lib/login-limit.ts';
import { getViewer } from '@/lib/session.ts';

export interface DeviceView {
  id: string;
  /** «123 456»: shown on the decision screen to compare with the terminal / the agent. */
  code: string;
  clientName: string;
  scope: string;
  requestIp: string | null;
  createdAt: string;
  expiresAt: string;
}

export type DeviceState =
  | { step: 'enter'; code: string; error: string | null }
  | { step: 'confirm'; device: DeviceView; nonce: string; yourIp: string; sameAddress: boolean; error: string | null }
  | { step: 'done'; outcome: 'approved' | 'denied'; clientName: string };

const s = (v: FormDataEntryValue | null): string => (typeof v === 'string' ? v : '');

/**
 * One action for the three steps of /device: the code (lookup, wrong codes counted), then
 * «Разрешить» / «Отклонить» with the nonce of the lookup (the CSRF token, bound to this user and
 * this GoTrue id in the database). The allowed-user rule is checked on every step, here and in
 * SQL (0025). Approving always needs the «я запустил этот вход сам» box.
 */
export async function deviceStep(prev: DeviceState, form: FormData): Promise<DeviceState> {
  const h = await headers();
  // The proxy matcher skips prefetch-marked requests: the edge check is repeated here, before
  // X-Forwarded-For is trusted for the address buckets.
  if (!edgeAllowed(edgeSecret(), h.get(EDGE_HEADER))) return { step: 'enter', code: '', error: 'Сервис недоступен. Попробуйте позже.' };
  const viewer = await getViewer();
  if (viewer.kind !== 'allowed') {
    return { step: 'enter', code: '', error: 'Эта учётная запись не может подключать устройства. Войдите в кабинет заново.' };
  }
  const ip = clientKey(h.get('x-forwarded-for'));
  const op = s(form.get('op'));
  if (op === 'lookup') {
    const code = s(form.get('code')).slice(0, 40);
    const r = await lookupUserCode(db(), { userCode: code, actor: viewer.email, actorId: viewer.userId, ip });
    if (r.ok) {
      const d = r.device;
      return {
        step: 'confirm',
        nonce: r.nonce,
        yourIp: ip,
        // Same rule as app.device_decide: compared by bucket (IPv4, IPv6 /64).
        sameAddress: d.requestIp !== null && addressBucket(d.requestIp) === addressBucket(ip),
        error: null,
        device: { id: d.id, code: formatUserCode(d.userCode), clientName: d.clientName, scope: d.scope, requestIp: d.requestIp, createdAt: d.createdAt.toISOString(), expiresAt: d.expiresAt.toISOString() },
      };
    }
    const error =
      r.error === 'busy'
        ? 'Сервис входа сейчас занят. Повторите через минуту.'
        : r.error === 'locked'
        ? 'Слишком много неверных кодов. Подождите 10 минут и попробуйте снова.'
        : r.error === 'forbidden'
          ? 'Эта учётная запись не может подключать устройства.'
          : r.error === 'unbound'
            ? 'Учётная запись ещё не привязана к входу кабинета – попросите владельца привязать её, затем введите код снова.'
          : 'Код не найден или устарел. Проверьте цифры или запустите вход на устройстве заново.';
    return { step: 'enter', code, error };
  }
  if ((op === 'approve' || op === 'deny') && prev.step === 'confirm') {
    const ack = form.get('ack') === 'on';
    const o = await decideDevice(db(), {
      id: s(form.get('id')),
      nonce: s(form.get('nonce')),
      actor: viewer.email,
      actorId: viewer.userId,
      approve: op === 'approve',
      ip,
      ack,
    });
    if (o === 'approved' || o === 'denied') return { step: 'done', outcome: o, clientName: prev.device.clientName };
    if (o === 'ack_required') return { ...prev, error: 'Сверьте код и отметьте, что вход запустили вы сами или ваш агент, – или нажмите «Отклонить».' };
    // A lock not free within 1 s (0025): nothing changed, the nonce stays – press again.
    if (o === 'busy') return { ...prev, error: 'Сервис входа сейчас занят. Нажмите ещё раз через минуту.' };
    const error = o === 'expired' ? 'Код истёк. Запустите вход на устройстве заново.' : 'Запрос устарел или уже обработан. Введите код ещё раз.';
    return { step: 'enter', code: '', error };
  }
  return { step: 'enter', code: '', error: 'Введите код с экрана устройства.' };
}
