// Opening a marketplace page and copying an article.
import { isRecord, telegramWebApp } from './telegram.ts';

/**
 * Opens an https page outside the Mini App (Telegram.WebApp.openLink, Bot API 6.1); false – not
 * inside Telegram or no such method: the plain link does it.
 */
export function openOutside(win: unknown, url: string): boolean {
  const app: unknown = telegramWebApp(win);
  if (!url.startsWith('https://') || !isRecord(app) || typeof app.openLink !== 'function') return false;
  (app.openLink as (u: string) => void).call(app, url);
  return true;
}

export interface CopyEnv {
  /** navigator.clipboard.writeText, absent in old WebViews and outside https. */
  write: ((text: string) => Promise<void>) | null;
  /** The selection-based copy of old WebViews; false when it did nothing. */
  fallback: (text: string) => boolean;
}

/** true once the text is in the clipboard. */
export async function copyText(env: CopyEnv, text: string): Promise<boolean> {
  if (env.write) {
    try {
      await env.write(text);
      return true;
    } catch {
      // Permission refused: try the old way.
    }
  }
  try {
    return env.fallback(text);
  } catch {
    return false;
  }
}
