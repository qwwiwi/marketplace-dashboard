// Telegram Mini App: the script, detection and start-up (docs/web/README.md). window.Telegram
// comes from a third-party script, so it is read as `unknown` behind type guards. Inside
// Telegram the login page sends initData to POST /login/telegram, where the server checks
// Telegram's signature (lib/tg-initdata.ts); the browser trusts nothing of it.

/** The file the CSP allows (a source expression cannot carry a query string). */
export const TELEGRAM_SCRIPT_PATH = 'https://telegram.org/js/telegram-web-app.js';
/** `?65` is the version in the snippet of https://core.telegram.org/bots/webapps (28.11.2026). */
export const TELEGRAM_SCRIPT_SRC = `${TELEGRAM_SCRIPT_PATH}?65`;

// The app's own colours (globals.css: --side of the header, --bg of the page), light and dark:
// Telegram's chrome is painted to match the theme of the page. The light background may be
// another one of brand.json (pageBackground).
export const CHROME = {
  light: { header: '#fafafa', background: '#f6f6f6' },
  dark: { header: '#171718', background: '#111112' },
} as const;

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
  colorScheme?: unknown;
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

/** Fired on window once Telegram's script started the Mini App. */
export const TELEGRAM_READY_EVENT = 'mpdash-telegram-ready';

export interface TelegramBackButton {
  show: () => void;
  hide: () => void;
  onClick: (handler: () => void) => void;
  offClick: (handler: () => void) => void;
}

function isBackButton(value: unknown): value is TelegramBackButton {
  return isRecord(value) && hasMethods(value, ['show', 'hide', 'onClick', 'offClick']);
}

/** Telegram's back button in the app's header (Bot API 6.1), null outside Telegram. */
export function backButtonOf(win: unknown): TelegramBackButton | null {
  const app: (TelegramWebApp & { BackButton?: unknown }) | null = telegramWebApp(win);
  return app && app.isVersionAtLeast('6.1') && isBackButton(app.BackButton) ? app.BackButton : null;
}

/** --bg of the page as it is now: brand.json may set another light one. */
export function pageBackground(): string | undefined {
  const value = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  return /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
}

/** Paints Telegram's header, background and bottom bar in the colours of the theme. */
export function paintChrome(app: TelegramWebApp, dark: boolean, background?: string): void {
  const theme = dark ? CHROME.dark : CHROME.light;
  const c = { header: theme.header, background: background ?? theme.background };
  // Versions: background since 6.1, a hex header colour since 6.9, the bottom bar since 7.10.
  if (app.isVersionAtLeast('6.1')) app.setBackgroundColor?.(c.background);
  if (app.isVersionAtLeast('6.9')) app.setHeaderColor?.(c.header);
  if (app.isVersionAtLeast('7.10')) app.setBottomBarColor?.(c.background);
}

/** Tells Telegram the page is ready, opens it to full height, paints the chrome. */
export function initMiniApp(app: TelegramWebApp, dark = false, background?: string): void {
  app.ready();
  app.expand();
  paintChrome(app, dark, background);
  // An accidental swipe down must not close the app (Bot API 7.7).
  if (app.isVersionAtLeast('7.7')) app.disableVerticalSwipes?.();
}

/**
 * Theme of the first Mini App start: Telegram's colorScheme unless the user already chose one
 * in the cabinet (stored); null = keep what the page has.
 */
export function miniAppTheme(app: TelegramWebApp, stored: 'dark' | 'light' | null): 'dark' | 'light' | null {
  if (stored) return null;
  return app.colorScheme === 'dark' || app.colorScheme === 'light' ? app.colorScheme : null;
}

/** After a theme switch inside Telegram: the chrome follows the page (no-op in a browser). */
export function paintTelegram(win: unknown): void {
  const app = telegramWebApp(win);
  if (app && typeof document !== 'undefined') paintChrome(app, document.documentElement.classList.contains('dark'), pageBackground());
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
