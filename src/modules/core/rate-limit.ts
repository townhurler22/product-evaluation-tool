// Fixed-window rate limit shared across instances via core_rate_window (§6.1). One statement.
// SEC-27: if the shared store cannot be reached, the limit falls back to this instance's memory (never fails open,
// never fails the request) and the failure is recorded, which raises an alert (core.alerts, ratelimit.shared).
import { sql } from 'kysely';
import { getDb } from '@/server/db';
import { ApiError } from '@/server/http/errors';
import { recordEvent } from './metrics';

const local = new Map<string, number>();

function tooMany(windowStart: Date, windowSeconds: number): ApiError {
  const retryAfter = Math.ceil((windowStart.getTime() + windowSeconds * 1000 - Date.now()) / 1000);
  return new ApiError('rate_limited', 'Too many requests. Try again shortly.', { retryAfter });
}

export async function hit(key: string, limit: number, windowSeconds: number): Promise<void> {
  const windowStart = new Date(Math.floor(Date.now() / (windowSeconds * 1000)) * windowSeconds * 1000);
  let count: number;
  try {
    const row = await getDb()
      .insertInto('core_rate_window')
      .values({ key, window_start: windowStart, count: 1 })
      .onConflict((oc) => oc.columns(['key', 'window_start']).doUpdateSet({ count: sql`core_rate_window.count + 1` }))
      .returning('count')
      .executeTakeFirstOrThrow();
    count = row.count;
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'shared rate limit unavailable; per-instance fallback', err: String(e) }));
    recordEvent('ratelimit.shared', false);
    const k = `${key}|${windowStart.getTime()}`;
    if (local.size > 50_000) local.clear();
    count = (local.get(k) ?? 0) + 1;
    local.set(k, count);
  }
  if (count > limit) throw tooMany(windowStart, windowSeconds);
}

const perInstance = new Map<string, number>();

/**
 * A per-instance fixed-window limit in memory (SEC-27 rows counted "per instance": staff API, sign-in callback).
 * No database statement. Throws the same 429 as `hit`.
 */
export function localLimit(key: string, limit: number, windowSeconds: number): void {
  const windowStart = new Date(Math.floor(Date.now() / (windowSeconds * 1000)) * windowSeconds * 1000);
  const k = `${key}|${windowStart.getTime()}`;
  if (perInstance.size > 50_000) perInstance.clear();
  const count = (perInstance.get(k) ?? 0) + 1;
  perInstance.set(k, count);
  if (count > limit) throw tooMany(windowStart, windowSeconds);
}

/** Tests: forget every per-instance counter. */
export function resetLocalLimits() { perInstance.clear(); local.clear(); }
