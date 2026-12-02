// Sliding window in memory: at most `limit` hits per key within `windowMs`. A restart forgets.
export class SlidingWindow {
  private readonly hits = new Map<number, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(limit: number, windowMs: number, maxKeys = 10_000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  private recent(key: number, now: number): number[] {
    return (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
  }

  allowed(key: number, now: number): boolean {
    return this.recent(key, now).length < this.limit;
  }

  add(key: number, now: number): void {
    const list = [...this.recent(key, now), now];
    // Re-inserted, so the first key of the map is the one idle for the longest time.
    this.hits.delete(key);
    this.hits.set(key, list);
    if (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next();
      if (!oldest.done) this.hits.delete(oldest.value);
    }
  }

  /** allowed + add in one step. */
  take(key: number, now: number): boolean {
    if (!this.allowed(key, now)) return false;
    this.add(key, now);
    return true;
  }
}
