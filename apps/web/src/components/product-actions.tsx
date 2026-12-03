'use client';

// The articles of a product, copied by a tap with a «Скопировано» toast and a light vibration,
// and the link to its public page, opened outside the Mini App.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { haptic } from '@/lib/haptics.ts';
import { copyText, openOutside } from '@/lib/market-link.ts';

const TOAST_MS = 1600;

/** execCommand through a hidden field: WebViews without the Clipboard API. */
function selectionCopy(text: string): boolean {
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.className = 'sr-only';
  document.body.append(field);
  field.select();
  field.setSelectionRange(0, text.length);
  const done = document.execCommand('copy');
  field.remove();
  return done;
}

export interface Article {
  /** «артикул», «ID», «SKU». */
  label: string;
  value: string;
}

export function ProductActions({ articles, url, marketplace }: { articles: Article[]; url: string | null; marketplace: 'wb' | 'ozon' }) {
  const [toast, setToast] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async (value: string): Promise<void> => {
    const clipboard = navigator.clipboard;
    const done = await copyText(
      { write: clipboard ? (t) => clipboard.writeText(t) : null, fallback: selectionCopy },
      value,
    );
    haptic(done ? 'light' : 'error');
    setToast(done ? 'Скопировано' : 'Не удалось скопировать');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(null), TOAST_MS);
  };

  return (
    <div className="product-actions">
      {articles.map((a) => (
        <button key={a.label} type="button" className="chip" aria-label={`Скопировать: ${a.label} ${a.value}`} onClick={() => void copy(a.value)}>
          {a.label} {a.value}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M9 9h11v11H9z M5 15H4V4h11v1" />
          </svg>
        </button>
      ))}
      {url ? (
        <a
          className="chip"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          data-haptic="selection"
          onClick={(e) => {
            if (openOutside(window, url)) e.preventDefault();
          }}
        >
          Открыть на {marketplace === 'wb' ? 'WB' : 'Ozon'}
        </a>
      ) : null}
      {toast
        ? createPortal(
            <div className="toast" role="status">
              {toast}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
