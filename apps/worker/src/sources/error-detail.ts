// The error answer of a marketplace, made safe to keep in ops.sync_run.error_detail:
// secrets removed, one line, at most DETAIL_MAX characters. The text is still untrusted data.

/** Same limit as the check constraint sync_run_error_detail (db/migrations/0016). */
export const DETAIL_MAX = 1_000;
const READ_MAX = 8 * 1_024;
/** Dropped from the end of a cut body: longer than any key, so no half of a secret stays. */
const CUT_TAIL = 2 * 1_024;
const REDACTED = '[redacted]';

/** The first READ_MAX bytes of the body; the rest is not downloaded. */
async function readPrefix(res: Response): Promise<{ text: string; cut: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { text: '', cut: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (size > READ_MAX) {
        cut = true;
        await reader.cancel();
        break;
      }
    }
  } catch {
    cut = true; // a broken connection: keep what has arrived
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks).subarray(0, READ_MAX));
  return { text, cut };
}

/** A whole secret shorter than this is not searched (an empty string matches anywhere). */
const SECRET_MIN = 4;
/** Parts of a secret (JWT segments, the token after «Bearer») shorter than this stay. */
const PART_MIN = 8;

/**
 * Removes every secret that was sent, whole and by its JWT parts – the WB key, the Ozon
 * Client-Id and Api-Key, the Performance token, client_id and client_secret – then
 * Bearer/Basic credentials, the user info of URLs, values of token-like names and any run of
 * 32+ token characters (the same rules as ops.redact_error of 0006).
 */
export function redact(text: string, secrets: readonly string[]): string {
  const values = secrets.flatMap((s) => [s, ...s.split(/[\s.]+/).filter((part) => part.length >= PART_MIN)]);
  let out = text;
  // Longest first: a secret that contains another one is removed whole.
  for (const value of [...new Set(values)].sort((a, b) => b.length - a.length)) {
    if (value.length >= SECRET_MIN) out = out.replaceAll(value, REDACTED);
  }
  return out
    .replace(/\b(bearer|basic)\s+[^\s"',;]+/gi, `$1 ${REDACTED}`)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/"'@]+@/gi, `$1${REDACTED}@`)
    .replace(
      /((?:api[_-]?key|client[_-]?(?:id|secret)|token|secret|password|passwd|authorization)["']?\s*[:=]\s*["']?)(?!\[redacted\]|(?:bearer|basic)\s)[^\s"',;&}]+/gi,
      `$1${REDACTED}`,
    )
    .replace(/[A-Za-z0-9_+=-]{32,}/g, REDACTED);
}

/** Reads and cleans the body of an error answer; null when there is nothing to keep. */
export async function errorDetail(res: Response, secrets: readonly string[]): Promise<string | null> {
  const { text, cut } = await readPrefix(res);
  const kept = cut ? text.slice(0, Math.max(0, text.length - CUT_TAIL)) : text;
  const line = redact(kept, secrets)
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  return line === '' ? null : Array.from(line).slice(0, DETAIL_MAX).join('');
}
