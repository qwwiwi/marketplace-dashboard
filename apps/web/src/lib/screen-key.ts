// Cache key of a screen answer. Many answers depend on «today» (period=today, «yesterday» of a
// week, live orders of the unfinished day), and the TTL cache is a few tens of seconds: without
// the Moscow date in the key an entry made at 23:59:50 would answer «Сегодня» after midnight
// with yesterday's data. The date is that of `now` in Europe/Moscow, the same one the queries
// use (mskDate), so the key changes exactly when the meaning of «today» changes.
import { mskDate } from '@mpdash/queries';

/** Loader name + Moscow date + JSON of its arguments: same key, same answer. */
export function screenKey(name: string, args: unknown, now: Date = new Date()): string {
  return `${name}@${mskDate(now)}:${JSON.stringify(args)}`;
}
