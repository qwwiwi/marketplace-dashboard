// Short in-process cache of screen data (lib/ttl-cache.ts): sync fills the database hourly,
// so a screen may reuse a result for seconds; failures and invalidation are never cached.
import { describe, expect, it } from 'vitest';

import { TtlCache } from '../src/lib/ttl-cache.ts';

function clock(start = 0) {
  let t = start;
  return { now: () => t, tick: (ms: number) => (t += ms) };
}

describe('TtlCache', () => {
  it('runs the loader once for the same key within the TTL, again after it', async () => {
    const c = clock();
    const cache = new TtlCache<number>({ ttlMs: 1000, max: 10, now: c.now });
    let n = 0;
    const load = async () => ++n;
    expect(await cache.get('a', load)).toBe(1);
    c.tick(999);
    expect(await cache.get('a', load)).toBe(1);
    c.tick(2);
    expect(await cache.get('a', load)).toBe(2);
  });

  it('shares one in-flight load between concurrent callers', async () => {
    const cache = new TtlCache<number>({ ttlMs: 1000, max: 10 });
    let n = 0;
    const load = async () => {
      await Promise.resolve();
      return ++n;
    };
    const [x, y] = await Promise.all([cache.get('a', load), cache.get('a', load)]);
    expect([x, y, n]).toEqual([1, 1, 1]);
  });

  it('does not keep a failure', async () => {
    const cache = new TtlCache<number>({ ttlMs: 1000, max: 10 });
    await expect(cache.get('a', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await cache.get('a', async () => 7)).toBe(7);
  });

  it('clear() drops everything; the oldest entry goes when full', async () => {
    const cache = new TtlCache<number>({ ttlMs: 1000, max: 2 });
    await cache.get('a', async () => 1);
    await cache.get('b', async () => 2);
    await cache.get('c', async () => 3);
    expect(cache.size()).toBe(2);
    expect(await cache.get('a', async () => 10)).toBe(10);
    cache.clear();
    expect(cache.size()).toBe(0);
  });

  it('a clear() during a load does not let the stale result back in', async () => {
    const cache = new TtlCache<number>({ ttlMs: 1000, max: 10 });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow = cache.get('a', async () => {
      await gate;
      return 1;
    });
    cache.clear();
    release();
    expect(await slow).toBe(1);
    expect(await cache.get('a', async () => 2)).toBe(2);
  });
});

describe('TtlCache expiry', () => {
  it('drops expired entries on insert, so keys never asked again do not stay for ever', async () => {
    const c = clock();
    const cache = new TtlCache<number>({ ttlMs: 1000, max: 100, now: c.now });
    await cache.get('a', async () => 1);
    await cache.get('b', async () => 2);
    c.tick(1500);
    await cache.get('c', async () => 3);
    // a and b are older than the TTL and nobody asks for them: only the new entry remains.
    expect(cache.size()).toBe(1);
  });

  it('keeps entries that are still fresh when it drops the old ones', async () => {
    const c = clock();
    const cache = new TtlCache<number>({ ttlMs: 1000, max: 100, now: c.now });
    await cache.get('a', async () => 1);
    c.tick(600);
    await cache.get('b', async () => 2);
    c.tick(600);
    await cache.get('c', async () => 3);
    // a is 1200 old (gone), b is 600 old (kept), c is new.
    expect(cache.size()).toBe(2);
    expect(await cache.get('b', async () => 20)).toBe(2);
  });

  it('drops an expired entry that sits behind a fresh one after the clock went back', async () => {
    const c = clock();
    const cache = new TtlCache<number>({ ttlMs: 1000, max: 100, now: c.now });
    c.tick(600);
    await cache.get('a', async () => 1);
    c.tick(-600);
    await cache.get('b', async () => 2);
    c.tick(1200);
    await cache.get('c', async () => 3);
    // At 1200: a is 600 old (kept), b is 1200 old (gone although it sits behind a), c is new.
    expect(cache.size()).toBe(2);
    expect(await cache.get('b', async () => 20)).toBe(20);
  });
});
