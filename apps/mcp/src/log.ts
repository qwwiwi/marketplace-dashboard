// Structured JSON logs with a closed set of fields (docs/architecture.md 9) and the call journal
// of one `mcp.call` line per tool call – tool, pseudonymous user, OAuth client,
// safe parameters, duration, outcome. Never logged: tokens, Authorization headers,
// e-mails, the user id itself, free text (search words), names and paths as sent by the
// client, tool results, database errors (they may hold values or connection details) – only codes.
import { createHmac } from 'node:crypto';

export type SafeValue = string | number | boolean | string[];

export interface LogFields {
  method?: string;
  route?: string;
  status?: number;
  ms?: number;
  auth?: 'ok' | 'none' | 'invalid' | 'forbidden' | 'limited';
  tool?: string;
  /** Pseudonym of the user: HMAC-SHA256(journal key, sub), 16 hex chars. */
  user_ref?: string;
  client_id?: string;
  params?: Record<string, SafeValue>;
  outcome?: 'ok' | 'error';
  code?: string;
  listen?: string;
}

type Sink = (line: string) => void;
let sink: Sink = (line) => process.stdout.write(`${line}\n`);

export function setLogSink(s: Sink): void {
  sink = s;
}

export function log(event: string, f: LogFields = {}): void {
  sink(JSON.stringify({ ts: new Date().toISOString(), event, ...f }));
}

/** Stable pseudonym of a user id: the owner can recompute it with the key, a log reader cannot invert it. */
export function userRef(key: string, sub: string): string {
  return createHmac('sha256', key).update(sub).digest('hex').slice(0, 16);
}

// Parameters of the tools (validated by Zod) that hold no free text: enums, numbers, dates,
// booleans, ids. Everything else (`q` of list_products, `query` of search, any new field) is
// left out until it is added here. String ids as sent (F5: `id` of fetch, `campaign_id`) are
// written only as keyed hashes, also when the lookup fails: they may hold anything that passes
// their pattern.
const SAFE_PARAMS = new Set([
  'period', 'from', 'to', 'compare', 'marketplace', 'metrics', 'product_id', 'campaign_id', 'id',
  'limit', 'offset', 'sort', 'order', 'status', 'low_only', 'days_threshold', 'rating_max',
]);
const HASHED_PARAMS = new Set(['id', 'campaign_id']);
const SAFE_STRING = /^[A-Za-z0-9_.:-]{1,80}$/;

/** Journal form of a string id: HMAC-SHA256(journal key, "param:" + value), 16 hex chars. */
export function paramRef(key: string, value: string): string {
  return userRef(key, `param:${value}`);
}

function safeValue(v: unknown): SafeValue | undefined {
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return SAFE_STRING.test(v) ? v : undefined;
  if (Array.isArray(v) && v.length <= 50 && v.every((x) => typeof x === 'string' && SAFE_STRING.test(x))) return v.map(String);
  return undefined;
}

/** Journal copy of validated tool arguments: only whitelisted fields with plain values, string ids hashed. */
export function safeParams(args: unknown, key: string): Record<string, SafeValue> {
  const out: Record<string, SafeValue> = {};
  if (typeof args !== 'object' || args === null) return out;
  for (const [k, v] of Object.entries(args)) {
    if (!SAFE_PARAMS.has(k)) continue;
    if (HASHED_PARAMS.has(k)) {
      if (typeof v === 'string') out[k] = paramRef(key, v);
      continue;
    }
    const s = safeValue(v);
    if (s !== undefined) out[k] = s;
  }
  return out;
}
