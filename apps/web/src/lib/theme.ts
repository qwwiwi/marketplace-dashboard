// Theme of the cabinet: html.dark, the choice in localStorage. The script below runs before the
// first paint (root layout, with the CSP nonce) so a dark page never flashes light.

export const THEME_KEY = 'mpdash-theme';
/** Fired on window after the theme changed (charts redraw in the new colours). */
export const THEME_EVENT = 'mpdash-theme';

/** Stored choice: 'dark' | 'light', or null when the user never switched. */
export function storedTheme(): 'dark' | 'light' | null {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'dark' || v === 'light' ? v : null;
  } catch {
    return null;
  }
}

/** Inline script of the root layout: stored choice, else the system scheme. */
export const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem(${JSON.stringify(THEME_KEY)});var d=t?t==='dark':matchMedia('(prefers-color-scheme: dark)').matches;if(d)document.documentElement.classList.add('dark')}catch(e){}})();`;

/** The choice of «Настройки»: «Системная» is the absence of a stored choice. */
export type ThemeChoice = 'system' | 'light' | 'dark';

/** Dark or light for a choice: «system» is Telegram's colorScheme in the Mini App, else the browser's. */
export function isDark(choice: ThemeChoice, telegramScheme: unknown, systemDark: boolean): boolean {
  if (choice !== 'system') return choice === 'dark';
  if (telegramScheme === 'dark' || telegramScheme === 'light') return telegramScheme === 'dark';
  return systemDark;
}

type ThemeStorage = Pick<Storage, 'setItem' | 'removeItem'>;

/** Keeps the choice; the storage is read lazily: in private mode even that may throw. */
export function storeTheme(choice: ThemeChoice, storage: () => ThemeStorage = () => localStorage): void {
  try {
    if (choice === 'system') storage().removeItem(THEME_KEY);
    else storage().setItem(THEME_KEY, choice);
  } catch {
    // private mode: the choice lasts for this page only
  }
}
