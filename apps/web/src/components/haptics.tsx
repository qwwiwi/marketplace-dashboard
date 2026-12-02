'use client';

import { useEffect } from 'react';

import {
  clickHapticKind,
  expectResult,
  forgetExpectedResults,
  haptic,
  isExpectedResult,
  takeExpectedResult,
  type ExpectedResult,
} from '@/lib/haptics.ts';

/**
 * One click listener for the whole app: server components only mark elements with
 * `data-haptic`. "click" does not fire when a finger scrolls over an element.
 */
export function HapticsListener() {
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return;
      const el = event.target.closest('[data-haptic]');
      if (!el) return;
      const form = el instanceof HTMLButtonElement && el.type === 'submit' ? el.form : null;
      const invalid = form !== null && !form.noValidate && form.matches(':invalid');
      const kind = clickHapticKind(el.getAttribute('data-haptic'), invalid);
      if (!kind) return;
      const result = el.getAttribute('data-haptic-result');
      if (!invalid && isExpectedResult(result)) expectResult(result);
      haptic(kind);
    };
    document.addEventListener('click', onClick, true);
    // Capture: runs before the router renders the page "back" leads to.
    window.addEventListener('popstate', forgetExpectedResults, true);
    return () => {
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('popstate', forgetExpectedResults, true);
    };
  }, []);
  return null;
}

/**
 * Success or error of a submit that ends in a server render. `token` changes with every render
 * on the server, so a second save with the same message vibrates again.
 */
export function ResultHaptic({ expects, kind, token }: { expects: ExpectedResult; kind: 'success' | 'error'; token?: number }) {
  useEffect(() => {
    if (takeExpectedResult(expects)) haptic(kind);
  }, [expects, kind, token]);
  return null;
}
