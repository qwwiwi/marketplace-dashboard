// A short in-process cache for screen data. The sync worker fills the database about hourly, so
// the same question asked again within seconds has the same answer; the database is asked once
// and the other callers (another tab, a second user, the layout and the page of one request)
// reuse the result. Failures are never kept, concurrent callers share one load, and clear()
// (after a write of the web app itself) drops everything, a load in flight included.

interface Entry<T> {
  at: number;
  value: Promise<T>;
}

export interface TtlCacheOptions {
  ttlMs: number;
  max: number;
  now?: () => number;
}

export class TtlCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(o: TtlCacheOptions) {
    this.ttlMs = o.ttlMs;
    this.max = o.max;
    this.now = o.now ?? Date.now;
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  get(key: string, load: () => Promise<T>): Promise<T> {
    const now = this.now();
    const hit = this.entries.get(key);
    if (hit && now - hit.at < this.ttlMs) return hit.value;
    if (hit) this.entries.delete(key);

    const value = load();
    const entry: Entry<T> = { at: now, value };
    this.entries.set(key, entry);
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    // A failed load is dropped (only if it is still the entry: clear() may have replaced it).
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return value;
  }
}
