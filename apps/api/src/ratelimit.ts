// Sliding-window limiter (docs/architecture.md 5.2): at most `limit` events per `windowMs`
// per id. In memory: the API runs as one process; a restart forgets the windows. The number
// of tracked ids is capped so a flood of distinct ids (IPs) cannot grow memory without bound.

export interface LimitResult {
  ok: boolean;
  /** Seconds until the oldest event leaves the window (for Retry-After). */
  retryAfter: number;
}

export class SlidingWindow {
  private readonly hits = new Map<string, number[]>();
  readonly limit: number;
  readonly windowMs: number;
  private readonly maxIds: number;

  constructor(limit: number, windowMs: number, maxIds = 10_000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxIds = maxIds;
  }

  private live(id: string, now: number): number[] {
    const list = (this.hits.get(id) ?? []).filter((t) => t > now - this.windowMs);
    if (list.length === 0) this.hits.delete(id);
    else this.hits.set(id, list);
    return list;
  }

  private retry(list: number[], now: number): number {
    const oldest = list[0] ?? now;
    return Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
  }

  /** Is the id over its limit right now (without counting a new event)? */
  check(id: string, now: number): LimitResult {
    const list = this.live(id, now);
    return list.length >= this.limit ? { ok: false, retryAfter: this.retry(list, now) } : { ok: true, retryAfter: 0 };
  }

  /** Counts an event; refused (and not counted) when the window is full. */
  take(id: string, now: number): LimitResult {
    const list = this.live(id, now);
    if (list.length >= this.limit) return { ok: false, retryAfter: this.retry(list, now) };
    this.record(id, list, now);
    return { ok: true, retryAfter: 0 };
  }

  /** Counts an event even past the limit (failed authorisations). */
  hit(id: string, now: number): void {
    this.record(id, this.live(id, now), now);
  }

  /** Gives back one event counted at `at` (a reservation that turned out not to count). */
  release(id: string, at: number): void {
    const list = this.hits.get(id);
    if (!list) return;
    const i = list.lastIndexOf(at);
    if (i < 0) return;
    list.splice(i, 1);
    if (list.length === 0) this.hits.delete(id);
  }

  /**
   * Frees room for a new id: expired windows first, then the least recently seen id under its
   * limit; an id at its limit (a blocked address) goes only when every id is at its limit, so
   * a flood of new ids cannot unblock it. Runs only when the table is full.
   */
  private evict(now: number): void {
    for (const [k, list] of this.hits) {
      const last = list[list.length - 1];
      if (last === undefined || last <= now - this.windowMs) this.hits.delete(k);
    }
    if (this.hits.size < this.maxIds) return;
    // Map keeps insertion order; record() re-sets an id, moving it to the end.
    for (const [k, list] of this.hits) {
      // Lists are sorted: skip the expired head instead of allocating a filtered copy.
      let stale = 0;
      while (stale < list.length && (list[stale] ?? 0) <= now - this.windowMs) stale += 1;
      if (list.length - stale < this.limit) {
        this.hits.delete(k);
        return;
      }
    }
    const first = this.hits.keys().next();
    if (!first.done) this.hits.delete(first.value);
  }

  private record(id: string, list: number[], now: number): void {
    if (!this.hits.has(id) && this.hits.size >= this.maxIds) this.evict(now);
    list.push(now);
    this.hits.delete(id);
    this.hits.set(id, list);
  }
}
