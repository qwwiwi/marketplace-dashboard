'use client';

import { useActionState, useEffect } from 'react';

import { haptic } from '@/lib/haptics.ts';

import { issueKey, type IssueState } from './actions.ts';

export function IssueKeyForm({ maxDays }: { maxDays: number }) {
  const [state, action, pending] = useActionState<IssueState, FormData>(issueKey, { key: null, prefix: null, error: null });
  useEffect(() => {
    if (state.key) haptic('success');
    else if (state.error) haptic('error');
  }, [state]);
  return (
    <div className="form">
      <form action={action} className="form-row">
        <label className="field">
          Имя ключа
          <input type="text" name="name" required maxLength={100} placeholder="Например, агент отчётов" />
        </label>
        <label className="field">
          Срок, дней
          <input type="number" name="days" required min={1} max={maxDays} defaultValue={maxDays} />
        </label>
        <button type="submit" className="btn" disabled={pending} data-haptic="light">
          Создать ключ
        </button>
      </form>
      {state.error ? (
        <p className="err-msg" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.key ? (
        <div className="notice" role="status">
          <p>
            Ключ <b>{state.prefix}…</b> создан. Скопируйте его сейчас – полностью он больше не будет показан.
          </p>
          <p className="secret">{state.key}</p>
        </div>
      ) : null}
    </div>
  );
}
