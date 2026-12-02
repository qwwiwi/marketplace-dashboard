'use server';

import { submitConsent } from '@/lib/consent.ts';
import { getViewer, supabaseForRequest } from '@/lib/session.ts';

import { gotrueConsentApi } from './api.ts';

export interface DecisionState {
  redirect: string | null;
  error: string | null;
}

/** Approve or deny; the allowed-user rule is checked here again, not only in the page. */
export async function decide(_prev: DecisionState, form: FormData): Promise<DecisionState> {
  const viewer = await getViewer();
  const client = await supabaseForRequest();
  const out = await submitConsent(viewer, form.get('authorization_id'), form.get('action'), gotrueConsentApi(client));
  switch (out.kind) {
    case 'redirect':
      return { redirect: out.url, error: null };
    case 'refused':
      return { redirect: null, error: 'Эта учётная запись не может разрешить доступ.' };
    case 'login':
      return { redirect: null, error: 'Сессия истекла. Обновите страницу и войдите снова.' };
    case 'invalid':
      return { redirect: null, error: 'Неверный запрос авторизации.' };
    case 'error':
      return { redirect: null, error: 'Не удалось завершить авторизацию. Запрос мог устареть – начните подключение заново.' };
  }
}
