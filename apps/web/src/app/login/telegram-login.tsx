'use client';

import { type ReactNode, useEffect, useState } from 'react';
import { z } from 'zod';

import { haptic } from '@/lib/haptics.ts';
import { initDataOf } from '@/lib/telegram.ts';

/** How long to wait for Telegram's script (it sets Telegram.WebApp.initData). */
const SCRIPT_WAIT_MS = 5000;
const POLL_MS = 100;

const Reply = z.union([
  z.object({ ok: z.literal(true), next: z.string() }),
  z.object({ ok: z.literal(false), reason: z.string(), error: z.string() }),
]);

type State = { kind: 'form' } | { kind: 'pending' } | { kind: 'failed'; reason: string; error: string };

const NETWORK_ERROR = 'Не удалось связаться с сервером. Войдите по почте и паролю или откройте кабинет заново из бота.';

/**
 * Inside Telegram: «Входим через Telegram…» instead of the form, initData goes to the server
 * (POST /login/telegram), success opens the cabinet. On failure the reason is shown and the
 * e-mail form (children) comes back. In a normal browser nothing changes.
 */
export function TelegramLogin({ next, enabled, children }: { next: string; enabled: boolean; children: ReactNode }) {
  const [state, setState] = useState<State>({ kind: 'form' });

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const start = async (initData: string) => {
      setState({ kind: 'pending' });
      try {
        const res = await fetch('/login/telegram', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ initData, next }),
          credentials: 'same-origin',
          cache: 'no-store',
        });
        const r = Reply.safeParse(await res.json().catch(() => null));
        if (stopped) return;
        if (r.success && r.data.ok) {
          window.location.replace(r.data.next);
          return;
        }
        haptic('error');
        setState(r.success && !r.data.ok ? { kind: 'failed', reason: r.data.reason, error: r.data.error } : { kind: 'failed', reason: 'network', error: NETWORK_ERROR });
      } catch {
        if (!stopped) setState({ kind: 'failed', reason: 'network', error: NETWORK_ERROR });
      }
    };
    const first = initDataOf(window);
    if (first) {
      void start(first);
      return () => {
        stopped = true;
      };
    }
    // Telegram's script loads after hydration and then sets Telegram.WebApp.initData.
    const began = Date.now();
    const timer = window.setInterval(() => {
      const d = initDataOf(window);
      if (d || Date.now() - began > SCRIPT_WAIT_MS) window.clearInterval(timer);
      if (d) void start(d);
    }, POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [enabled, next]);

  if (state.kind === 'pending') {
    return (
      <p className="notice" role="status" aria-live="polite">
        Входим через Telegram…
      </p>
    );
  }
  if (state.kind === 'failed') {
    return (
      <>
        {state.reason === 'not_allowed' ? (
          <div className="notice error" role="alert">
            <b>Доступа нет</b>
            <p>{state.error}</p>
          </div>
        ) : (
          <p className="notice error" role="alert">
            {state.error}
          </p>
        )}
        <p className="muted small">Или войдите по почте и паролю:</p>
        {children}
      </>
    );
  }
  return <>{children}</>;
}
