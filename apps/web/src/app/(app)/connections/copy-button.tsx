'use client';

import { useState } from 'react';

import { haptic } from '@/lib/haptics.ts';

/** «Скопировать» for the agent prompt; without the clipboard API the text gets selected instead. */
export function CopyButton({ text, target }: { text: string; target: string }) {
  const [done, setDone] = useState<'idle' | 'copied' | 'manual'>('idle');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setDone('copied');
      haptic('success');
    } catch {
      const el = document.getElementById(target);
      if (el) window.getSelection()?.selectAllChildren(el);
      setDone('manual');
    }
  };
  return (
    <div className="copy-row">
      <button type="button" className="btn" onClick={() => void copy()} data-haptic="light">
        {done === 'copied' ? 'Скопировано' : 'Скопировать'}
      </button>
      <span className="small muted" role="status">
        {done === 'manual' ? 'Текст выделен – скопируйте его вручную.' : done === 'copied' ? 'Отправьте текст своему агенту.' : ''}
      </span>
    </div>
  );
}
