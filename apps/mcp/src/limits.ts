// Request limits of the MCP endpoint. Everything that costs work – JWT
// signature, a JWKS fetch, the allowlist query, a tool query – runs only after the cheap
// in-memory checks: a global and a per-address window, then the failed-token block of the
// address. The windows count only admitted events (SlidingWindow.take), so a flood of refused
// requests is not accumulated. Work passes two bounded gates (at most N at once, M waiting, the
// rest gets 503 at once), so unverified requests cannot starve authorised ones:
// - the verification lane: checks of tokens not seen valid yet (anyone can send those);
// - the authorised lane: tool runs, and checks of tokens already seen valid (KnownTokens).
// A known token also skips the failed-token block of its address: on a shared egress address
// (ChatGPT, Claude) foreign failures do not lock out a caller whose token already passed. It is
// still verified in full on every request (signature, exp, client, allowlists); being known
// only changes the lane and the block, never the decision.
import { createHash } from 'node:crypto';

export interface Limits {
  /** Requests to /mcp per minute from all addresses together. */
  globalPerMin: number;
  /** Requests to /mcp per minute from one address. */
  perIpPerMin: number;
  /** Failed tokens per minute from one address; past it the address is refused before verify. */
  failuresPerIpPerMin: number;
  /** Requests per minute of one user (after a valid token). */
  perUserPerMin: number;
  /** Authorised lane: tool runs and checks of known tokens at once (DB pool size). */
  concurrency: number;
  /** Authorised lane: requests waiting for a slot; one more gets 503. */
  queue: number;
  /** Verification lane: checks of tokens not seen valid yet, at once. */
  verifyConcurrency: number;
  /** Verification lane: checks waiting for a slot; one more gets 503. */
  verifyQueue: number;
}

export const DEFAULT_LIMITS: Limits = {
  globalPerMin: 600,
  perIpPerMin: 120,
  failuresPerIpPerMin: 10,
  perUserPerMin: 60,
  concurrency: 4,
  queue: 16,
  verifyConcurrency: 2,
  verifyQueue: 16,
};

/**
 * Tokens that passed verification recently (SHA-256 digests, never the token itself), for
 * `ttlMs` (the GoTrue access token lifetime) or until a check of the token fails. Bounded:
 * past `max` the oldest entry is dropped.
 */
export class KnownTokens {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly max: number;

  constructor(ttlMs = 3_600_000, max = 256) {
    this.ttlMs = ttlMs;
    this.max = max;
  }

  private static digest(token: string): string {
    return createHash('sha256').update(token).digest('base64url');
  }

  has(token: string, now: number): boolean {
    const d = KnownTokens.digest(token);
    const until = this.seen.get(d);
    if (until === undefined) return false;
    if (until > now) return true;
    this.seen.delete(d);
    return false;
  }

  add(token: string, now: number): void {
    const d = KnownTokens.digest(token);
    this.seen.delete(d);
    if (this.seen.size >= this.max) {
      const first = this.seen.keys().next();
      if (!first.done) this.seen.delete(first.value);
    }
    this.seen.set(d, now + this.ttlMs);
  }

  delete(token: string): void {
    this.seen.delete(KnownTokens.digest(token));
  }
}

/** Concurrency gate with a bounded wait queue. */
export class Gate {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly max: number;
  private readonly queue: number;

  constructor(max: number, queue: number) {
    this.max = max;
    this.queue = queue;
  }

  /** Runs `fn` in a slot; `{ ok: false }` at once when every slot is busy and the queue is full. */
  async run<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
    if (this.active < this.max) {
      this.active += 1;
    } else if (this.waiting.length < this.queue) {
      // The slot is handed over by release(): `active` stays the same.
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      return { ok: false };
    }
    try {
      return { ok: true, value: await fn() };
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}
