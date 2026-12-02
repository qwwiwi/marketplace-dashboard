// Telegram Mini App: the script, detection and start-up (docs/web/README.md). window.Telegram
// comes from a third-party script, so it is read as `unknown` behind type guards. Inside
// Telegram the login page sends initData to POST /login/telegram, where the server checks
// Telegram's signature (lib/tg-initdata.ts); the browser trusts nothing of it.

/** The file the CSP allows (a source expression cannot carry a query string). */
export const TELEGRAM_SCRIPT_PATH = 'https://telegram.org/js/telegram-web-app.js';
/** `?65` is the version in the snippet of https://core.telegram.org/bots/webapps (28.11.2026). */
export const TELEGRAM_SCRIPT_SRC = `${TELEGRAM_SCRIPT_PATH}?65`;

// --surface of globals.css; the page background comes from brand.json. The design is light only, so the
// page does not follow Telegram theme params; Telegram's chrome is painted to match the page.
const SURFACE = '#ffffff';

export interface TelegramWebApp {
  platform?: unknown;
  initData?: unknown;
  HapticFeedback?: unknown;
  isVersionAtLeast: (version: string) => boolean;
  ready: () => void;
  expand: () => void;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  setBottomBarColor?: (color: string) => void;
  disableVerticalSwipes?: () => void;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null;
}

export function hasMethods(value: Record<string, unknown>, names: readonly string[]): boolean {
  return names.every((name) => typeof value[name] === 'function');
}

function isWebApp(value: unknown): value is TelegramWebApp {
  return isRecord(value) && hasMethods(value, ['isVersionAtLeast', 'ready', 'expand']);
}

/**
 * Telegram.WebApp when the page runs inside Telegram, else null. The script also defines the
 * object in a normal browser, there with platform "unknown" and empty initData.
 */
export function telegramWebApp(win: unknown): TelegramWebApp | null {
  if (!isRecord(win) || !isRecord(win.Telegram)) return null;
  const app = win.Telegram.WebApp;
  if (!isWebApp(app)) return null;
  const platform = typeof app.platform === 'string' && app.platform !== '' && app.platform !== 'unknown';
  const initData = typeof app.initData === 'string' && app.initData !== '';
  return platform || initData ? app : null;
}

/** Tells Telegram the page is ready, opens it to full height, paints the chrome. */
export function initMiniApp(app: TelegramWebApp, background: string): void {
  app.ready();
  app.expand();
  // Versions: background since 6.1, a hex header colour since 6.9, the bottom bar since 7.10.
  if (app.isVersionAtLeast('6.1')) app.setBackgroundColor?.(background);
  if (app.isVersionAtLeast('6.9')) app.setHeaderColor?.(SURFACE);
  if (app.isVersionAtLeast('7.10')) app.setBottomBarColor?.(background);
  // An accidental swipe down must not close the app (Bot API 7.7).
  if (app.isVersionAtLeast('7.7')) app.disableVerticalSwipes?.();
}

/**
 * Signed initData of this Mini App launch: Telegram.WebApp.initData once Telegram's script ran,
 * else null. The URL fragment is never read here (a link from anywhere can carry one); the
 * server also requires the same-browser nonce cookie of /login (lib/tg-nonce.ts).
 */
export function initDataOf(win: unknown): string | null {
  if (!isRecord(win) || !isRecord(win.Telegram) || !isRecord(win.Telegram.WebApp)) return null;
  const d = win.Telegram.WebApp.initData;
  return typeof d === 'string' && d !== '' ? d : null;
}
