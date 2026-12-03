// Haptics: which vibration each action gets in Telegram and in Android browsers, the throttle,
// and every case where nothing must happen.
import { describe, expect, it } from 'vitest';

import {
  clickHapticKind,
  createHaptics,
  expectResult,
  forgetExpectedResults,
  haptic,
  type HapticKind,
  type HapticsEnv,
  isExpectedResult,
  MIN_GAP_MS,
  RESULT_TTL_MS,
  takeExpectedResult,
  VIBRATE_PATTERNS,
} from '../src/lib/haptics.ts';

const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36';
const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
const DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const KINDS: HapticKind[] = ['selection', 'light', 'success', 'error', 'warning'];

interface FakeOptions {
  telegram?: { platform: string; initData?: string; version?: number } | null;
  userAgent?: string;
  vibrate?: boolean;
  reducedMotion?: boolean;
}

/** Environment with a manual clock and a log of every effect. */
function fake(o: FakeOptions = {}) {
  const log: string[] = [];
  const timers: { at: number; run: () => void }[] = [];
  let time = 10_000;
  const tg = o.telegram
    ? {
        platform: o.telegram.platform,
        initData: o.telegram.initData ?? '',
        isVersionAtLeast: (v: string) => (o.telegram?.version ?? 8) >= Number(v),
        ready: () => {},
        expand: () => {},
        HapticFeedback: {
          selectionChanged: () => log.push('tg:selection'),
          impactOccurred: (s: string) => log.push(`tg:impact:${s}`),
          notificationOccurred: (t: string) => log.push(`tg:notification:${t}`),
        },
      }
    : null;
  const env: HapticsEnv = {
    window: () => (tg ? { Telegram: { WebApp: tg } } : {}),
    userAgent: () => o.userAgent ?? ANDROID,
    vibrate: () => (o.vibrate === false ? null : (p) => log.push(`vibrate:${JSON.stringify(p)}`)),
    reducedMotion: () => o.reducedMotion ?? false,
    now: () => time,
    later: (run, ms) => {
      const t = { at: time + ms, run };
      timers.push(t);
      return () => {
        const i = timers.indexOf(t);
        if (i >= 0) timers.splice(i, 1);
      };
    },
  };
  const advance = (ms: number) => {
    time += ms;
    for (const t of timers.filter((x) => x.at <= time)) {
      timers.splice(timers.indexOf(t), 1);
      t.run();
    }
  };
  return { env, log, advance };
}

describe('haptics map', () => {
  it.each([
    ['selection', 'tg:selection'],
    ['light', 'tg:impact:light'],
    ['success', 'tg:notification:success'],
    ['error', 'tg:notification:error'],
    ['warning', 'tg:notification:warning'],
  ] as const)('Telegram: %s -> %s, no second vibration', (kind, effect) => {
    const f = fake({ telegram: { platform: 'android' } });
    createHaptics(f.env)(kind);
    expect(f.log).toEqual([effect]);
  });

  it('Telegram on iOS uses HapticFeedback too', () => {
    const f = fake({ telegram: { platform: 'ios' }, userAgent: IOS, vibrate: false });
    createHaptics(f.env)('light');
    expect(f.log).toEqual(['tg:impact:light']);
  });

  it.each(KINDS)('Android browser: %s -> its vibrate pattern', (kind) => {
    const f = fake();
    createHaptics(f.env)(kind);
    expect(f.log).toEqual([`vibrate:${JSON.stringify(VIBRATE_PATTERNS[kind])}`]);
  });

  it('patterns are short and all different', () => {
    const total = (p: number | readonly number[]) => (typeof p === 'number' ? p : p.reduce((a, b) => a + b, 0));
    for (const k of KINDS) expect(total(VIBRATE_PATTERNS[k])).toBeLessThanOrEqual(250);
    expect(new Set(KINDS.map((k) => JSON.stringify(VIBRATE_PATTERNS[k]))).size).toBe(KINDS.length);
  });

  it('the script of telegram.org in a normal browser (platform unknown) is not Telegram', () => {
    const f = fake({ telegram: { platform: 'unknown' } });
    createHaptics(f.env)('light');
    expect(f.log).toEqual([`vibrate:${JSON.stringify(VIBRATE_PATTERNS.light)}`]);
  });

  it('a Telegram client older than 6.1 falls back to vibrate', () => {
    const f = fake({ telegram: { platform: 'android', version: 6 } });
    createHaptics(f.env)('selection');
    expect(f.log).toEqual([`vibrate:${JSON.stringify(VIBRATE_PATTERNS.selection)}`]);
  });
});

// A tap on the bottom menu.
describe('the strong tap of the bottom menu', () => {
  const tap = (o: FakeOptions) => {
    const f = fake(o);
    createHaptics(f.env)('heavy');
    return f.log;
  };

  it.each(['ios', 'android'])('Mini App on %s: impactOccurred(heavy), no second vibration', (platform) => {
    expect(tap({ telegram: { platform } })).toEqual(['tg:impact:heavy']);
  });

  it('in a browser: vibrate(20) wherever the Vibration API is', () => {
    expect(tap({})).toEqual(['vibrate:20']);
    expect(tap({ userAgent: DESKTOP })).toEqual(['vibrate:20']);
    expect(tap({ telegram: { platform: 'unknown' } })).toEqual(['vibrate:20']);
  });

  it('is silent without the Vibration API and with reduced motion', () => {
    expect(tap({ userAgent: IOS, vibrate: false })).toEqual([]);
    expect(tap({ reducedMotion: true })).toEqual([]);
    expect(tap({ reducedMotion: true, telegram: { platform: 'ios' } })).toEqual([]);
  });
});

describe('throttle', () => {
  it('is at least 80 ms', () => {
    expect(MIN_GAP_MS).toBeGreaterThanOrEqual(80);
  });

  it('drops a tap that comes too soon and lets the next one through', () => {
    const f = fake({ telegram: { platform: 'android' } });
    const h = createHaptics(f.env);
    h('selection');
    f.advance(MIN_GAP_MS - 1);
    h('selection');
    h('light');
    expect(f.log).toEqual(['tg:selection']);
    f.advance(1);
    h('light');
    expect(f.log).toEqual(['tg:selection', 'tg:impact:light']);
  });

  it('delays an outcome that comes too soon instead of losing it; the latest outcome wins', () => {
    const f = fake({ telegram: { platform: 'android' } });
    const h = createHaptics(f.env);
    h('light');
    f.advance(20);
    h('success');
    f.advance(10);
    h('error');
    expect(f.log).toEqual(['tg:impact:light']);
    f.advance(MIN_GAP_MS - 31);
    expect(f.log).toEqual(['tg:impact:light']);
    f.advance(1);
    expect(f.log).toEqual(['tg:impact:light', 'tg:notification:error']);
    // The delayed one starts a new window.
    f.advance(MIN_GAP_MS - 1);
    h('selection');
    expect(f.log).toHaveLength(2);
  });
});

describe('throttle with a late timer', () => {
  it('a tap does not slip in ahead of a pending outcome', () => {
    const f = fake({ telegram: { platform: 'android' } });
    let time = 0;
    const queued: (() => void)[] = [];
    f.env.now = () => time;
    f.env.later = (run) => {
      queued.push(run);
      return () => {};
    };
    const h = createHaptics(f.env);
    h('light');
    time = 20;
    h('success');
    // The window is over, the timer has not run yet.
    time = MIN_GAP_MS + 5;
    h('selection');
    queued.forEach((run) => run());
    expect(f.log).toEqual(['tg:impact:light', 'tg:notification:success']);
  });
});

describe('no-op', () => {
  it.each([
    ['iOS Safari', { userAgent: IOS, vibrate: false }],
    ['iOS with a vibrate function', { userAgent: IOS }],
    ['desktop Chrome, which has navigator.vibrate', { userAgent: DESKTOP }],
    ['Android without the Vibration API', { vibrate: false }],
    ['reduced motion in a browser', { reducedMotion: true }],
    ['reduced motion in Telegram', { reducedMotion: true, telegram: { platform: 'ios' } }],
    ['Telegram Desktop', { userAgent: DESKTOP, telegram: { platform: 'tdesktop', version: 6 } }],
  ] as [string, FakeOptions][])('%s', (_name, options) => {
    const f = fake(options);
    const h = createHaptics(f.env);
    for (const k of KINDS) {
      h(k);
      f.advance(MIN_GAP_MS);
    }
    expect(f.log).toEqual([]);
  });

  it('never throws: server rendering and a failing Telegram call', () => {
    expect(() => haptic('success')).not.toThrow();
    const f = fake();
    f.env.window = () => ({
      Telegram: {
        WebApp: {
          platform: 'android',
          isVersionAtLeast: () => true,
          ready: () => {},
          expand: () => {},
          HapticFeedback: {
            selectionChanged: () => {
              throw new Error('boom');
            },
            impactOccurred: () => {},
            notificationOccurred: () => {},
          },
        },
      },
    });
    expect(() => createHaptics(f.env)('selection')).not.toThrow();
  });
});

describe('clicks and results', () => {
  it('takes the declared kind and ignores everything else', () => {
    expect(clickHapticKind('selection', false)).toBe('selection');
    expect(clickHapticKind('light', false)).toBe('light');
    expect(clickHapticKind('warning', false)).toBe('warning');
    expect(clickHapticKind(null, false)).toBeNull();
    expect(clickHapticKind('heavy', false)).toBe('heavy');
    expect(clickHapticKind('success', false)).toBeNull();
    expect(clickHapticKind('toString', false)).toBeNull();
  });

  it('a submit that the browser validation will block is an error', () => {
    expect(clickHapticKind('light', true)).toBe('error');
    expect(clickHapticKind('selection', true)).toBe('error');
    expect(clickHapticKind(null, true)).toBeNull();
  });

  it('a server result vibrates once and only after a submit (not on reload or back)', () => {
    expect(takeExpectedResult('form')).toBe(false);
    expectResult('form');
    expect(takeExpectedResult('form')).toBe(true);
    expect(takeExpectedResult('form')).toBe(false);
  });

  it('a submit that never got its result expires and is forgotten on «back»', () => {
    expectResult('form', 1_000);
    expect(takeExpectedResult('form', 1_000 + RESULT_TTL_MS)).toBe(true);
    expectResult('form', 1_000);
    expect(takeExpectedResult('form', 1_001 + RESULT_TTL_MS)).toBe(false);
    expectResult('form');
    expectResult('login');
    forgetExpectedResults();
    expect(takeExpectedResult('form') || takeExpectedResult('login')).toBe(false);
  });

  it('waiting for the login is not consumed by a saved form, and the other way round', () => {
    expectResult('login');
    expect(takeExpectedResult('form')).toBe(false);
    expect(takeExpectedResult('login')).toBe(true);
    expect(isExpectedResult('login') && isExpectedResult('form')).toBe(true);
    expect(isExpectedResult('other') || isExpectedResult(null)).toBe(false);
  });
});
