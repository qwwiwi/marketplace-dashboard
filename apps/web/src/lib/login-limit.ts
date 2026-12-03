// Limit of failed logins per client address. GoTrue limits by X-Forwarded-For,
// but the web backend calls it from its own container, so GoTrue sees one address for all
// users; this in-process window restores a per-client limit. Caddy sets X-Forwarded-For to the
// client IP (docs/web/README.md, deploy step 3).
import { addressBucket } from '@mpdash/queries/net';

export const MAX_FAILURES = 10;
export const WINDOW_MS = 10 * 60_000;
const MAX_TRACKED = 10_000;

export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly max = MAX_FAILURES,
    private readonly windowMs = WINDOW_MS,
  ) {}

  private recent(key: string, now: number): number[] {
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length === 0) this.failures.delete(key);
    else this.failures.set(key, list);
    return list;
  }

  /** false while the address has `max` failures inside the window. */
  allowed(key: string, now: number): boolean {
    return this.recent(key, now).length < this.max;
  }

  fail(key: string, now: number): void {
    if (this.failures.size >= MAX_TRACKED && !this.failures.has(key)) {
      // Bounded memory: drop the oldest tracked address.
      const first = this.failures.keys().next();
      if (!first.done) this.failures.delete(first.value);
    }
    this.failures.set(key, [...this.recent(key, now), now]);
  }

  /** Counts a request (not only a failure); false – the window is full, nothing counted. */
  take(key: string, now: number): boolean {
    if (!this.allowed(key, now)) return false;
    this.fail(key, now);
    return true;
  }

  /** Gives back one event counted at `at` (a reservation that turned out not to count). */
  release(key: string, at: number): void {
    const list = this.failures.get(key);
    if (!list) return;
    const i = list.lastIndexOf(at);
    if (i < 0) return;
    list.splice(i, 1);
    if (list.length === 0) this.failures.delete(key);
  }

  succeed(key: string): void {
    this.failures.delete(key);
  }
}

/** Client address from X-Forwarded-For (first entry, set by Caddy) or a shared bucket. */
export function clientKey(xff: string | null): string {
  const first = xff?.split(',')[0]?.trim() ?? '';
  return /^[0-9A-Fa-f.:]{2,45}$/.test(first) ? first : 'unknown';
}

/**
 * Limiter key of the client: the bucket of its address (IPv4, IPv6 /64) – the one
 * addressBucket() every limiter of REST, MCP and the web uses. The exact address
 * (clientKey) is only shown and journaled.
 */
export function limiterKey(xff: string | null): string {
  const ip = clientKey(xff);
  return ip === 'unknown' ? ip : addressBucket(ip);
}

const holder = globalThis as typeof globalThis & { __mpdashLoginLimiter?: LoginLimiter };
export function loginLimiter(): LoginLimiter {
  holder.__mpdashLoginLimiter ??= new LoginLimiter();
  return holder.__mpdashLoginLimiter;
}
