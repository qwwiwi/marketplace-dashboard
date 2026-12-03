'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { EDGE_HEADER, edgeAllowed } from '@mpdash/queries/edge';

import { safeNextPath } from '@/lib/auth.ts';
import { edgeSecret } from '@/lib/env.ts';
import { limiterKey, loginLimiter } from '@/lib/login-limit.ts';
import { supabaseForRequest } from '@/lib/session.ts';

export interface LoginState {
  error: string | null;
}

const LoginForm = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(200),
  next: z.string().max(2000).optional(),
});

/** Password login on the server (the browser never talks to GoTrue). Sign-up is closed in GoTrue. */
export async function signIn(_prev: LoginState, form: FormData): Promise<LoginState> {
  const p = LoginForm.safeParse({
    email: form.get('email'),
    password: form.get('password'),
    next: form.get('next') ?? undefined,
  });
  if (!p.success) return { error: 'Введите почту и пароль.' };
  const h = await headers();
  // The proxy matcher skips prefetch requests (next-router-prefetch, purpose: prefetch), so the
  // edge check of the proxy is repeated here, before X-Forwarded-For is trusted.
  if (!edgeAllowed(edgeSecret(), h.get(EDGE_HEADER))) return { error: 'Сервис входа недоступен. Попробуйте позже.' };
  const limiter = loginLimiter();
  // Per client address and per account: guessing one password from many addresses is limited too.
  const keys = [limiterKey(h.get('x-forwarded-for')), `email:${p.data.email.toLowerCase()}`];
  if (!keys.every((k) => limiter.allowed(k, Date.now()))) return { error: 'Слишком много неудачных попыток. Попробуйте через 10 минут.' };
  const client = await supabaseForRequest();
  let failed = false;
  try {
    const { error } = await client.auth.signInWithPassword({ email: p.data.email, password: p.data.password });
    failed = error !== null;
  } catch {
    return { error: 'Сервис входа недоступен. Попробуйте позже.' };
  }
  // One message for unknown user and wrong password.
  if (failed) {
    for (const k of keys) limiter.fail(k, Date.now());
    return { error: 'Неверная почта или пароль.' };
  }
  for (const k of keys) limiter.succeed(k);
  redirect(safeNextPath(p.data.next));
}

export async function signOut(): Promise<void> {
  const client = await supabaseForRequest();
  try {
    await client.auth.signOut({ scope: 'local' });
  } catch {
    // The cookie is cleared by signOut even if GoTrue is unreachable.
  }
  redirect('/login');
}
