// Per-route metrics (ARC-40, NFR-23, NFR-24) without a telemetry backend (DECISIONS P6).
// Each instance sums requests per route and minute in memory and adds them to core_route_metric with ONE upsert,
// at most every 10 seconds, after a response (so it never adds to a request's statement count or latency).
// Named events (realtime publishes, shared rate-limit store, intake log writes) use the same rows.
import { sql } from 'kysely';
import { getDb } from '@/server/db';
import { afterResponse } from '@/server/after';

/** Upper bounds (ms) of the latency histogram. The last bucket is everything above the last bound. */
export const BUCKET_BOUNDS = [5, 10, 25, 50, 80, 100, 150, 200, 250, 300, 500, 800, 1000, 1500, 2000, 2500, 3000, 5000, 10000, 30000];
const FLUSH_EVERY_MS = 10_000;
const MAX_KEYS = 2_000;

interface Agg { route: string; minute: string; count: number; errors: number; overBudget: number; totalMs: number; buckets: number[] }

const buffer = new Map<string, Agg>();
let lastFlush = Date.now();

const minuteOf = (t: number) => new Date(Math.floor(t / 60_000) * 60_000).toISOString();

export function bucketIndex(ms: number): number {
  const i = BUCKET_BOUNDS.findIndex((b) => ms <= b);
  return i === -1 ? BUCKET_BOUNDS.length : i;
}

function add(route: string, ms: number, error: boolean, overBudget: boolean, now = Date.now()) {
  const minute = minuteOf(now);
  const key = `${route}|${minute}`;
  let a = buffer.get(key);
  if (!a) {
    if (buffer.size >= MAX_KEYS) return; // never grow without bound if the database is away
    a = { route, minute, count: 0, errors: 0, overBudget: 0, totalMs: 0, buckets: new Array(BUCKET_BOUNDS.length + 1).fill(0) };
    buffer.set(key, a);
  }
  a.count += 1;
  if (error) a.errors += 1;
  if (overBudget) a.overBudget += 1;
  a.totalMs += ms;
  a.buckets[bucketIndex(ms)] += 1;
  scheduleFlush(now);
}

/** One request through a route wrapper. Route is the template ("GET /api/fh/ideas/:id"), never a raw URL. */
export function recordRequest(route: string, ms: number, status: number, statements: number, budget: number | undefined) {
  add(route, ms, status >= 500, budget !== undefined && statements > budget);
}

/** A named event: realtime publish, shared rate-limit store, intake log write. */
export function recordEvent(name: string, ok: boolean) { add(name, 0, !ok, false); }

function scheduleFlush(now: number) {
  if (process.env.VITEST) return; // tests call flushMetrics() themselves
  if (now - lastFlush < FLUSH_EVERY_MS) return;
  lastFlush = now;
  afterResponse(flushMetrics);
}

/** Adds the buffer to core_route_metric in one statement. Never throws; on failure the counts are dropped. */
export async function flushMetrics(): Promise<number> {
  if (!buffer.size) return 0;
  const rows = [...buffer.values()];
  buffer.clear();
  try {
    await sql`
      INSERT INTO core_route_metric AS m (route, minute, count, errors, over_budget, total_ms, buckets)
      SELECT x.route, x.minute, x.count, x.errors, x.over_budget, x.total_ms,
             ARRAY(SELECT jsonb_array_elements_text(x.buckets)::int)
      FROM jsonb_to_recordset(${JSON.stringify(rows.map((r) => ({
        route: r.route, minute: r.minute, count: r.count, errors: r.errors, over_budget: r.overBudget, total_ms: r.totalMs, buckets: r.buckets,
      })))}::jsonb) AS x(route text, minute timestamptz, count int, errors int, over_budget int, total_ms float8, buckets jsonb)
      ON CONFLICT (route, minute) DO UPDATE SET
        count = m.count + EXCLUDED.count, errors = m.errors + EXCLUDED.errors, over_budget = m.over_budget + EXCLUDED.over_budget,
        total_ms = m.total_ms + EXCLUDED.total_ms,
        buckets = ARRAY(SELECT coalesce(a, 0) + coalesce(b, 0) FROM unnest(m.buckets, EXCLUDED.buckets) AS t(a, b))`.execute(getDb());
    return rows.length;
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'metrics flush failed', rows: rows.length, err: String(e) }));
    return 0;
  }
}

/** p95 from summed histogram buckets: the upper bound of the bucket holding the 95th percentile (null if empty). */
export function percentileFromBuckets(buckets: number[], p = 95): number | null {
  const total = buckets.reduce((n, x) => n + x, 0);
  if (!total) return null;
  const target = Math.ceil((p / 100) * total);
  let seen = 0;
  for (let i = 0; i < buckets.length; i++) {
    seen += buckets[i];
    if (seen >= target) return i < BUCKET_BOUNDS.length ? BUCKET_BOUNDS[i] : Infinity;
  }
  return Infinity;
}

/** Tests: drop anything buffered. */
export function resetMetricsBuffer() { buffer.clear(); lastFlush = Date.now(); }
