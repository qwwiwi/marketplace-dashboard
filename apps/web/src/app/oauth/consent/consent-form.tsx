'use client';

import { useActionState, useEffect } from 'react';

import { decide, type DecisionState } from './actions.ts';

export function ConsentForm({ authorizationId, canApprove }: { authorizationId: string; canApprove: boolean }) {
  const [state, action, pending] = useActionState<DecisionState, FormData>(decide, { redirect: null, error: null });
  useEffect(() => {
    // Navigation (not a form submission), so CSP form-action does not need the client's origin.
    if (state.redirect) window.location.assign(state.redirect);
  }, [state.redirect]);

  if (state.redirect) {
    return (
      <p className="notice">
        Готово. Возвращаем вас в приложение. Если ничего не произошло – <a href={state.redirect}>перейдите по ссылке</a>.
      </p>
    );
  }
  return (
    <form action={action} className="form">
      <input type="hidden" name="authorization_id" value={authorizationId} />
      {state.error ? (
        <p className="err-msg" role="alert">
          {state.error}
        </p>
      ) : null}
      <div className="actions">
        <button type="submit" name="action" value="deny" className="btn secondary" disabled={pending}>
          Отказать
        </button>
        {canApprove ? (
          <button type="submit" name="action" value="approve" className="btn" disabled={pending}>
            Разрешить
          </button>
        ) : null}
      </div>
    </form>
  );
}
