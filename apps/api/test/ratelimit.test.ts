// SlidingWindow eviction: when the id table is full, a flood of new ids must not
// push out an id that is at its limit (a blocked address) while other entries can go.
import { describe, expect, it } from 'vitest';

import { SlidingWindow } from '../src/ratelimit.ts';

describe('SlidingWindow', () => {
  it('a full table drops expired and under-limit ids first, a blocked id stays blocked', () => {
    const w = new SlidingWindow(2, 60_000, 3);
    w.hit('blocked', 0);
    w.hit('blocked', 0);
    expect(w.check('blocked', 1).ok).toBe(false);
    for (let i = 0; i < 50; i += 1) w.hit(`flood-${i}`, 1 + i);
    expect(w.check('blocked', 100).ok).toBe(false);
    // Expired windows go first: after a minute the blocked id is free anyway.
    expect(w.check('blocked', 60_001).ok).toBe(true);
  });

  it('release gives back exactly one reserved event', () => {
    const w = new SlidingWindow(2, 60_000);
    expect(w.take('a', 5).ok).toBe(true);
    expect(w.take('a', 5).ok).toBe(true);
    expect(w.take('a', 6).ok).toBe(false);
    w.release('a', 5);
    expect(w.take('a', 7).ok).toBe(true);
    expect(w.take('a', 8).ok).toBe(false);
  });
});
