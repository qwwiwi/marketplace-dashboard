'use client';

import { useActionState, useEffect } from 'react';

import { haptic, takeExpectedResult } from '@/lib/haptics.ts';

import { type LoginState, signIn } from './actions.ts';

export function LoginForm({ next }: { next: string }) {
  const [state, action, pending] = useActionState<LoginState, FormData>(signIn, { error: null });
  // Success redirects away: the signed-in page vibrates (ResultHaptic expects="login").
  useEffect(() => {
    if (!state.error) return;
    takeExpectedResult('login');
    haptic('error');
  }, [state]);
  return (
    <form action={action} className="form" noValidate>
      <input type="hidden" name="next" value={next} />
      <label className="field">
        Почта
        <input type="email" name="email" autoComplete="username" required maxLength={320} />
      </label>
      <label className="field">
        Пароль
        <input type="password" name="password" autoComplete="current-password" required maxLength={200} />
      </label>
      {state.error ? (
        <p className="err-msg" role="alert">
          {state.error}
        </p>
      ) : null}
      <button type="submit" className="btn" disabled={pending} data-haptic="light" data-haptic-result="login">
        {pending ? 'Входим…' : 'Войти'}
      </button>
    </form>
  );
}
