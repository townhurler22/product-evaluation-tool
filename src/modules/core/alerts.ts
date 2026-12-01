// Alerts (ARC-42, ING-38, NFR-24, SEC-27) evaluated by the scheduled `core.alerts` job from data the app already
// keeps: core_route_metric (latency, errors, statement budgets, named events), core_job (dead letters),
// core_check_result (reconciliation drift), ing_log and ing_unkeyed_count (intake). Firing alerts are kept in
// core_alert, one open row per key; a newly opened alert emails OWNER_EMAIL through Resend when RESEND_API_KEY is
// set, and is logged as a structured `alert` line otherwise. There is no on-call rota (DECISIONS P6).
import { sql } from 'kysely';
import { getDb } from '@/server/db';
import { latencyBudget } from '@/server/http/latency-budgets';
import { registerJob } from './jobs';
import { mailConfigured, sendEmail } from './mail';
import { flushMetrics, percentileFromBuckets } from './metrics';
import { newId } from './util';

export interface FiringAlert {
  key: string;
  kind: string;
  severity: 'warning' | 'critical';
  message: string;
  details?: Record<string, unknown>;
}

/** Thresholds in one place, so tests and the runbook read the same numbers. */
export const ALERT_RULES = {
  latencyWindowMin: 10, latencyMinRequests: 20,             // ARC-42: p95 over budget for 10 minutes
  errorWindowMin: 10, errorMinRequests: 20, errorRate: 0.01, // ARC-42: error rate above 1%
  budgetWindowMin: 15, budgetMinRequests: 20, budgetShare: 0.05, // NFR-24: p95 statement count above its budget
  realtimeWindowMin: 10, realtimeMinPublishes: 10, realtimeFailRate: 0.05, // ARC-42: publish failures above 5%
  intakeWindowMin: 10, intakeRejections: 20,                // ING-38: > 20 rejected or refused per client in 10 min
  unkeyedPerDay: 1000,                                      // ING-38: > 1,000 unkeyed requests in a day
  failedWindowMin: 60,                                      // ING-38: any failed outcome
  eventFailWindowMin: 10,                                   // SEC-27 / ING-36: shared store or intake log failures
  reconcileMaxAgeHours: 48,                                 // drift from the last nightly run
} as const;

const R = ALERT_RULES;

interface RouteAgg { route: string; count: number; errors: number; over_budget: number; buckets: number[] }
interface MinuteRow extends RouteAgg { minute: Date }

/** Route rows (summed across instances) per route over the last `minutes`, from rows already read. */
export function aggregate(rows: MinuteRow[], minutes: number, now: Date): RouteAgg[] {
  const since = now.getTime() - minutes * 60_000;
  const by = new Map<string, RouteAgg>();
  for (const r of rows) {
    if (new Date(r.minute).getTime() < since) continue;
    let a = by.get(r.route);
    if (!a) { a = { route: r.route, count: 0, errors: 0, over_budget: 0, buckets: [] }; by.set(r.route, a); }
    a.count += Number(r.count); a.errors += Number(r.errors); a.over_budget += Number(r.over_budget);
    r.buckets.forEach((b, i) => { a!.buckets[i] = (a!.buckets[i] ?? 0) + Number(b); });
  }
  return [...by.values()];
}

const isEvent = (route: string) => !route.includes(' /');

/** Evaluates every rule. Read-only. */
export async function evaluateAlerts(now = new Date()): Promise<FiringAlert[]> {
  const db = getDb();
  const out: FiringAlert[] = [];
  const widest = Math.max(R.latencyWindowMin, R.errorWindowMin, R.budgetWindowMin, R.realtimeWindowMin, R.eventFailWindowMin);
  // One read for every route rule, summed per rule window in memory.
  const minuteRows = (await sql<MinuteRow>`
    SELECT route, minute, count, errors, over_budget, buckets FROM core_route_metric
    WHERE minute >= ${new Date(now.getTime() - widest * 60_000)}`.execute(db)).rows;
  const windows = new Map<number, RouteAgg[]>();
  for (const m of [R.latencyWindowMin, R.errorWindowMin, R.budgetWindowMin, R.realtimeWindowMin, R.eventFailWindowMin]) {
    if (!windows.has(m)) windows.set(m, aggregate(minuteRows, m, now));
  }

  // ARC-42: p95 latency over budget for 10 minutes, per route.
  for (const r of windows.get(R.latencyWindowMin)!) {
    if (isEvent(r.route) || r.count < R.latencyMinRequests) continue;
    const p95 = percentileFromBuckets(r.buckets, 95)!;
    const budget = latencyBudget(r.route);
    if (p95 > budget) {
      out.push({ key: `route.latency:${r.route}`, kind: 'route.latency', severity: 'warning',
        message: `${r.route}: p95 ${Number.isFinite(p95) ? `≤ ${p95}` : `> ${30000}`} ms over the last ${R.latencyWindowMin} minutes (budget ${budget} ms)`,
        details: { route: r.route, p95, budget, requests: r.count } });
    }
  }

  // ARC-42: error rate above 1% (all routes together).
  {
    const routes = windows.get(R.errorWindowMin)!.filter((r) => !isEvent(r.route));
    const total = routes.reduce((n, r) => n + r.count, 0), errors = routes.reduce((n, r) => n + r.errors, 0);
    if (total >= R.errorMinRequests && errors / total > R.errorRate) {
      const worst = routes.filter((r) => r.errors).sort((a, b) => b.errors - a.errors).slice(0, 5).map((r) => ({ route: r.route, errors: r.errors, requests: r.count }));
      out.push({ key: 'route.errors', kind: 'route.errors', severity: 'critical',
        message: `Server error rate ${(100 * errors / total).toFixed(1)}% over the last ${R.errorWindowMin} minutes (${errors} of ${total})`,
        details: { errors, total, worst } });
    }
  }

  // NFR-24: a route whose p95 statement count is above its registry budget (more than 5% of requests over).
  for (const r of windows.get(R.budgetWindowMin)!) {
    if (isEvent(r.route) || r.count < R.budgetMinRequests || r.over_budget / r.count <= R.budgetShare) continue;
    out.push({ key: `route.statements:${r.route}`, kind: 'route.statements', severity: 'warning',
      message: `${r.route}: ${r.over_budget} of ${r.count} requests used more statements than the budget registry allows`,
      details: { route: r.route, overBudget: r.over_budget, requests: r.count } });
  }

  // ARC-42: realtime publish failures above 5%.
  {
    const rt = windows.get(R.realtimeWindowMin)!.find((r) => r.route === 'realtime.publish');
    if (rt && rt.count >= R.realtimeMinPublishes && rt.errors / rt.count > R.realtimeFailRate) {
      out.push({ key: 'realtime.publish', kind: 'realtime.publish', severity: 'warning',
        message: `Realtime publish failures ${(100 * rt.errors / rt.count).toFixed(0)}% over the last ${R.realtimeWindowMin} minutes (${rt.errors} of ${rt.count}). Clients fall back to polling.`,
        details: { failures: rt.errors, publishes: rt.count } });
    }
  }

  // SEC-27 / ING-33: shared rate-limit store unreachable; ING-36: intake log write failed.
  for (const r of windows.get(R.eventFailWindowMin)!) {
    if (r.errors && (r.route === 'ratelimit.shared' || r.route === 'intake.log')) {
      out.push({ key: `event.${r.route}`, kind: `event.${r.route}`, severity: 'critical',
        message: r.route === 'ratelimit.shared'
          ? `The shared rate-limit store failed ${r.errors} times in ${R.eventFailWindowMin} minutes; limits fell back to each instance`
          : `Intake log writes failed ${r.errors} times in ${R.eventFailWindowMin} minutes`,
        details: { failures: r.errors } });
    }
  }

  // ARC-31 / ARC-42: dead letters.
  const dead = (await sql<{ kind: string; n: number }>`
    SELECT kind, count(*)::int AS n FROM core_job WHERE state = 'dead' GROUP BY kind ORDER BY kind`.execute(db)).rows;
  if (dead.length) {
    const n = dead.reduce((s, d) => s + Number(d.n), 0);
    out.push({ key: 'jobs.dead', kind: 'jobs.dead', severity: dead.some((d) => d.kind === 'core.erasure') ? 'critical' : 'warning',
      message: `${n} background job${n === 1 ? '' : 's'} failed for good (${dead.map((d) => `${d.kind} ${d.n}`).join(', ')}). Retry or clear them in the admin console.`,
      details: { byKind: Object.fromEntries(dead.map((d) => [d.kind, Number(d.n)])) } });
  }

  // ARC-42: roll-up drift found by reconciliation (the last fh.reconcile run, if recent).
  const checks = (await sql<{ name: string; ok: boolean; details: Record<string, unknown> | null; checked_at: Date }>`
    SELECT name, ok, details, checked_at FROM core_check_result
    WHERE checked_at >= ${new Date(now.getTime() - R.reconcileMaxAgeHours * 3_600_000)}`.execute(db)).rows;
  for (const c of checks) {
    if (c.ok) continue;
    out.push({ key: `check.${c.name}`, kind: 'check.drift', severity: 'warning',
      message: `${c.name} found drift on ${new Date(c.checked_at).toISOString().slice(0, 16).replace('T', ' ')} UTC and repaired it`,
      details: { ...(c.details ?? {}), checkedAt: c.checked_at } });
  }

  // ING-38: per client, more than 20 rejected or refused in 10 minutes; any failed outcome in the last hour.
  const intake = (await sql<{ client_id: string; name: string | null; rejected: number; failed: number }>`
    SELECT l.client_id::text, c.name,
      (count(*) FILTER (WHERE l.outcome IN ('rejected','refused') AND l.created_at >= ${new Date(now.getTime() - R.intakeWindowMin * 60_000)}))::int AS rejected,
      (count(*) FILTER (WHERE l.outcome = 'failed'))::int AS failed
    FROM ing_log l LEFT JOIN ing_client c ON c.id = l.client_id
    WHERE l.created_at >= ${new Date(now.getTime() - Math.max(R.intakeWindowMin, R.failedWindowMin) * 60_000)} AND l.client_id IS NOT NULL
    GROUP BY l.client_id, c.name`.execute(db)).rows;
  for (const i of intake) {
    if (Number(i.rejected) > R.intakeRejections) {
      out.push({ key: `intake.rejections:${i.client_id}`, kind: 'intake.rejections', severity: 'warning',
        message: `Intake client ${i.name ?? i.client_id}: ${i.rejected} rejected or refused requests in ${R.intakeWindowMin} minutes`,
        details: { clientId: i.client_id, count: Number(i.rejected) } });
    }
    if (Number(i.failed) > 0) {
      out.push({ key: `intake.failed:${i.client_id}`, kind: 'intake.failed', severity: 'critical',
        message: `Intake client ${i.name ?? i.client_id}: ${i.failed} request${Number(i.failed) === 1 ? '' : 's'} failed with a server error in the last hour`,
        details: { clientId: i.client_id, count: Number(i.failed) } });
    }
  }
  const unkeyed = (await sql<{ n: number }>`
    SELECT coalesce(sum(count), 0)::int AS n FROM ing_unkeyed_count WHERE day = ${now.toISOString().slice(0, 10)}::date`.execute(db)).rows[0];
  if (Number(unkeyed?.n ?? 0) > R.unkeyedPerDay) {
    out.push({ key: 'intake.unkeyed', kind: 'intake.unkeyed', severity: 'warning',
      message: `${unkeyed.n} intake requests today failed before a client was identified`, details: { count: Number(unkeyed.n) } });
  }
  return out;
}

export interface AlertRunResult { firing: number; opened: string[]; resolved: number; notified: number }

/**
 * Evaluates the rules and syncs core_alert: opens new keys, refreshes open ones, resolves keys that stopped firing,
 * then notifies the owner of newly opened alerts. Idempotent; safe to run at any interval.
 */
export async function runAlertCheck(now = new Date()): Promise<AlertRunResult> {
  await flushMetrics(); // this instance's own buffered counts first
  const firing = await evaluateAlerts(now);
  const db = getDb();
  const payload = JSON.stringify(firing.map((f) => ({ id: newId(), key: f.key, kind: f.kind, severity: f.severity, message: f.message, details: f.details ?? null })));
  const opened = (await sql<{ id: string; key: string; message: string; severity: string }>`
    INSERT INTO core_alert AS a (id, key, kind, severity, message, details)
    SELECT x.id, x.key, x.kind, x.severity, x.message, x.details
    FROM jsonb_to_recordset(${payload}::jsonb) AS x(id uuid, key text, kind text, severity text, message text, details jsonb)
    ON CONFLICT (key) WHERE resolved_at IS NULL DO UPDATE SET
      last_seen_at = now(), message = EXCLUDED.message, details = EXCLUDED.details, severity = EXCLUDED.severity
    RETURNING a.id::text, a.key, a.message, a.severity, (xmax = 0) AS inserted`.execute(db)).rows
    .filter((r) => (r as unknown as { inserted: boolean }).inserted);
  const resolved = await sql`
    UPDATE core_alert SET resolved_at = now()
    WHERE resolved_at IS NULL AND NOT (key = ANY(${firing.map((f) => f.key)}::text[]))`.execute(db);

  let notified = 0;
  const due = (await sql<{ id: string; key: string; message: string; severity: string }>`
    SELECT id::text, key, message, severity FROM core_alert WHERE resolved_at IS NULL AND notified_at IS NULL ORDER BY opened_at`.execute(db)).rows;
  if (due.length) {
    const sent = await notifyOwner(due);
    if (sent) {
      await sql`UPDATE core_alert SET notified_at = now() WHERE id = ANY(${due.map((d) => d.id)}::uuid[])`.execute(db);
      notified = due.length;
    }
  }
  return { firing: firing.length, opened: opened.map((o) => o.key), resolved: Number(resolved.numAffectedRows ?? 0), notified };
}

/** Emails the owner when mail is configured; otherwise one structured log line per alert. Returns true when handled. */
async function notifyOwner(alerts: { key: string; message: string; severity: string }[]): Promise<boolean> {
  const to = process.env.OWNER_EMAIL;
  for (const a of alerts) console.error(JSON.stringify({ level: 'alert', key: a.key, severity: a.severity, msg: a.message }));
  if (!to || !mailConfigured()) return true; // logged above: the log line is the notification
  const origin = process.env.APP_ORIGIN ?? '';
  const text = [
    `${alerts.length} new alert${alerts.length === 1 ? '' : 's'} on the Product Evaluation Tool:`, '',
    ...alerts.map((a) => `- [${a.severity}] ${a.message}`), '',
    `Open the admin console, Health tab: ${origin}/admin`, 'Handling steps: RUNBOOK.md, "Alerts".',
  ].join('\n');
  try {
    return await sendEmail(to, `[PET alert] ${alerts[0].message.slice(0, 80)}${alerts.length > 1 ? ` (+${alerts.length - 1} more)` : ''}`, text);
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'alert email failed', err: String(e) }));
    return false; // retried on the next run
  }
}

/** Background checks report here; the alert job reads the latest result (one row per check name). */
export async function recordCheck(name: string, ok: boolean, details: Record<string, unknown> = {}): Promise<void> {
  await sql`INSERT INTO core_check_result (name, ok, details, checked_at) VALUES (${name}, ${ok}, ${JSON.stringify(details)}::jsonb, now())
    ON CONFLICT (name) DO UPDATE SET ok = EXCLUDED.ok, details = EXCLUDED.details, checked_at = EXCLUDED.checked_at`.execute(getDb());
}

registerJob('core.alerts', async () => { await runAlertCheck(); });

// ── Health overview for the admin console (ARC-40 dashboard, ING-38) ─────────────────────────────────────────
export interface HealthOverview {
  alerts: { id: string; key: string; kind: string; severity: string; message: string; openedAt: string; lastSeenAt: string; resolvedAt: string | null; notifiedAt: string | null }[];
  jobs: { queued: number; running: number; dead: number; doneLastDay: number; oldestQueuedSeconds: number | null };
  intake: { outcomes: { outcome: string; d1: number; d7: number }[]; unkeyedToday: number };
  routes: { route: string; requests: number; errorRate: number; p50: number | null; p95: number | null; avgMs: number; overBudget: number; budgetMs: number }[];
  checks: { name: string; ok: boolean; checkedAt: string }[];
  windowMinutes: number;
}

/** Four statements: alerts and checks, jobs, intake, routes (last hour). */
export async function healthOverview(now = new Date()): Promise<HealthOverview> {
  const db = getDb();
  const WINDOW = 60;
  const { rows: [head] } = await sql<{ alerts: HealthOverview['alerts']; checks: HealthOverview['checks'] }>`
    SELECT
      coalesce((SELECT json_agg(json_build_object('id', a.id, 'key', a.key, 'kind', a.kind, 'severity', a.severity, 'message', a.message,
          'openedAt', a.opened_at, 'lastSeenAt', a.last_seen_at, 'resolvedAt', a.resolved_at, 'notifiedAt', a.notified_at)
          ORDER BY a.resolved_at IS NOT NULL, a.opened_at DESC)
        FROM (SELECT * FROM core_alert WHERE resolved_at IS NULL OR resolved_at > ${new Date(now.getTime() - 7 * 86_400_000)}
              ORDER BY resolved_at IS NOT NULL, opened_at DESC LIMIT 50) a), '[]') AS alerts,
      coalesce((SELECT json_agg(json_build_object('name', name, 'ok', ok, 'checkedAt', checked_at) ORDER BY name) FROM core_check_result), '[]') AS checks`.execute(db);
  const { rows: [jobs] } = await sql<{ queued: number; running: number; dead: number; done_day: number; oldest: number | null }>`
    SELECT (count(*) FILTER (WHERE state = 'queued'))::int AS queued, (count(*) FILTER (WHERE state = 'running'))::int AS running,
      (count(*) FILTER (WHERE state = 'dead'))::int AS dead,
      (count(*) FILTER (WHERE state = 'done' AND finished_at > ${new Date(now.getTime() - 86_400_000)}))::int AS done_day,
      extract(epoch FROM (${now}::timestamptz - min(run_at) FILTER (WHERE state = 'queued' AND run_at <= ${now})))::float8 AS oldest
    FROM core_job`.execute(db);
  const { rows: [intake] } = await sql<{ outcomes: HealthOverview['intake']['outcomes']; unkeyed: number }>`
    SELECT coalesce((SELECT json_agg(json_build_object('outcome', o.outcome, 'd1', o.d1, 'd7', o.d7) ORDER BY o.outcome) FROM (
        SELECT outcome, (count(*) FILTER (WHERE created_at > ${new Date(now.getTime() - 86_400_000)}))::int AS d1, count(*)::int AS d7
        FROM ing_log WHERE created_at > ${new Date(now.getTime() - 7 * 86_400_000)} GROUP BY outcome) o), '[]') AS outcomes,
      (SELECT coalesce(sum(count), 0)::int FROM ing_unkeyed_count WHERE day = ${now.toISOString().slice(0, 10)}::date) AS unkeyed`.execute(db);
  const minuteRows = (await sql<MinuteRow & { total_ms: number }>`
    SELECT route, minute, count, errors, over_budget, buckets, total_ms FROM core_route_metric
    WHERE minute >= ${new Date(now.getTime() - WINDOW * 60_000)}`.execute(db)).rows;
  const totalMs = new Map<string, number>();
  for (const r of minuteRows) totalMs.set(r.route, (totalMs.get(r.route) ?? 0) + Number(r.total_ms));
  const routes = aggregate(minuteRows, WINDOW, now).map((r) => ({
    route: r.route, requests: r.count, errorRate: r.count ? r.errors / r.count : 0,
    p50: percentileFromBuckets(r.buckets, 50), p95: percentileFromBuckets(r.buckets, 95),
    avgMs: r.count ? (totalMs.get(r.route) ?? 0) / r.count : 0, overBudget: r.over_budget,
    budgetMs: isEvent(r.route) ? 0 : latencyBudget(r.route),
  })).map((r) => ({ ...r, p50: r.p50 === Infinity ? 30001 : r.p50, p95: r.p95 === Infinity ? 30001 : r.p95 }))
    .sort((a, b) => b.requests - a.requests);
  return {
    alerts: head.alerts, checks: head.checks,
    jobs: { queued: Number(jobs.queued), running: Number(jobs.running), dead: Number(jobs.dead), doneLastDay: Number(jobs.done_day), oldestQueuedSeconds: jobs.oldest === null ? null : Math.round(Number(jobs.oldest)) },
    intake: { outcomes: intake.outcomes, unkeyedToday: Number(intake.unkeyed) },
    routes, windowMinutes: WINDOW,
  };
}
