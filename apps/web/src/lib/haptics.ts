// Vibrations of the cabinet: Telegram HapticFeedback inside Telegram, navigator.vibrate in
// Android browsers, nothing elsewhere (iOS Safari, desktop) and nothing with reduced motion.
// Triggered by taps and their results only, never by scrolling.
import { hasMethods, isRecord, telegramWebApp } from './telegram.ts';

export type HapticKind = 'selection' | 'light' | 'success' | 'error' | 'warning';

/** Shortest pause between two vibrations. */
export const MIN_GAP_MS = 80;

/** navigator.vibrate patterns, ms: vibrate, pause, vibrate, … */
export const VIBRATE_PATTERNS: Readonly<Record<HapticKind, number | readonly number[]>> = {
  selection: 8,
  light: 14,
  success: [14, 80, 22],
  warning: [30, 80, 30],
  error: [40, 60, 40, 60, 40],
};

/** Results of an action (and the warning): delayed by the throttle, not dropped. */
const OUTCOMES: ReadonlySet<HapticKind> = new Set<HapticKind>(['success', 'error', 'warning']);

export interface HapticsEnv {
  window: () => unknown;
  userAgent: () => string;
  /** null when the Vibration API is missing. */
  vibrate: () => ((pattern: number | number[]) => void) | null;
  reducedMotion: () => boolean;
  now: () => number;
  /** setTimeout; returns the cancel function. */
  later: (run: () => void, ms: number) => () => void;
}

interface TelegramHaptics {
  selectionChanged: () => void;
  impactOccurred: (style: 'light') => void;
  notificationOccurred: (type: 'success' | 'error' | 'warning') => void;
}

function isTelegramHaptics(value: unknown): value is TelegramHaptics {
  return isRecord(value) && hasMethods(value, ['selectionChanged', 'impactOccurred', 'notificationOccurred']);
}

function telegramHaptics(win: unknown): TelegramHaptics | null {
  const app = telegramWebApp(win);
  if (!app || !app.isVersionAtLeast('6.1')) return null;
  return isTelegramHaptics(app.HapticFeedback) ? app.HapticFeedback : null;
}

function emit(env: HapticsEnv, kind: HapticKind): void {
  const tg = telegramHaptics(env.window());
  if (tg) {
    if (kind === 'selection') tg.selectionChanged();
    else if (kind === 'light') tg.impactOccurred('light');
    else tg.notificationOccurred(kind);
    return;
  }
  if (!/Android/i.test(env.userAgent())) return;
  const pattern = VIBRATE_PATTERNS[kind];
  env.vibrate()?.(typeof pattern === 'number' ? pattern : [...pattern]);
}

export function createHaptics(env: HapticsEnv): (kind: HapticKind) => void {
  let last = Number.NEGATIVE_INFINITY;
  let cancelPending: (() => void) | null = null;

  // A vibration is decoration: a failure here must never break the action behind the tap.
  const fire = (kind: HapticKind) => {
    try {
      if (env.reducedMotion()) return;
      last = env.now();
      emit(env, kind);
    } catch {
      // ignore
    }
  };

  return (kind) => {
    const wait = last + MIN_GAP_MS - env.now();
    if (!OUTCOMES.has(kind)) {
      if (wait <= 0 && !cancelPending) fire(kind);
      return;
    }
    cancelPending?.();
    cancelPending = null;
    if (wait <= 0) {
      fire(kind);
      return;
    }
    cancelPending = env.later(() => {
      cancelPending = null;
      fire(kind);
    }, wait);
  };
}

const browserEnv: HapticsEnv = {
  window: () => (typeof window === 'undefined' ? undefined : window),
  userAgent: () => (typeof navigator === 'undefined' ? '' : navigator.userAgent),
  vibrate: () =>
    typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function' ? (pattern) => void navigator.vibrate(pattern) : null,
  reducedMotion: () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  now: () => Date.now(),
  later: (run, ms) => {
    const id = setTimeout(run, ms);
    return () => clearTimeout(id);
  },
};

export const haptic: (kind: HapticKind) => void = createHaptics(browserEnv);

/** Kinds an element may declare in `data-haptic`. */
const CLICK_KINDS: readonly HapticKind[] = ['selection', 'light', 'warning'];

/** The vibration of a tap on an element with `data-haptic`; an invalid form turns it into an error. */
export function clickHapticKind(declared: string | null, submitsInvalidForm: boolean): HapticKind | null {
  const kind = CLICK_KINDS.find((k) => k === declared) ?? null;
  return kind !== null && submitsInvalidForm ? 'error' : kind;
}

/** What a submit waits for (`data-haptic-result`): the signed-in page, or a saved form. */
export type ExpectedResult = 'login' | 'form';

/** A result that comes later than this belongs to nothing the user remembers tapping. */
export const RESULT_TTL_MS = 30_000;

/** Expected result -> time of the submit. */
const expected = new Map<ExpectedResult, number>();

export function isExpectedResult(value: string | null): value is ExpectedResult {
  return value === 'login' || value === 'form';
}

export function expectResult(result: ExpectedResult, now = Date.now()): void {
  expected.set(result, now);
}

/** true once, soon after expectResult: a reload or a shared link does not vibrate. */
export function takeExpectedResult(result: ExpectedResult, now = Date.now()): boolean {
  const since = expected.get(result);
  expected.delete(result);
  return since !== undefined && now - since <= RESULT_TTL_MS;
}

/** A submit may fail without a result (expired session, network): "back" must not report it. */
export function forgetExpectedResults(): void {
  expected.clear();
}
