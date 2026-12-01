// P6 hardening: route metrics, every ARC-42 / ING-38 alert firing and resolving, the Health tab, retention rules
// (NFR-29), the shared rate-limit fallback (SEC-27) and forum delete with full cleanup.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshDb } from '../db';
import { call, signInAll } from '../fh';
import { makeForum, makeLink, postForm, share } from '../forum';
import { MemoryStorage, setStorage } from '@/modules/core/files/storage';
import { clearPrincipalCache } from '@/modules/core/auth/principal';
import { drainJobs, enqueue, registerJob } from '@/modules/core/jobs';
import { flushMetrics, percentileFromBuckets, recordEvent, recordRequest, resetMetricsBuffer } from '@/modules/core/metrics';
import { ALERT_RULES, evaluateAlerts, runAlertCheck } from '@/modules/core/alerts';
import { hit } from '@/modules/core/rate-limit';
import { publish } from '@/modules/core/realtime';
import { runRetention } from '@/modules/core/jobs-core';
import { reconcile } from '@/modules/fh/jobs';
import '@/server/jobs-registry';
import { GET as healthR } from '@/app/api/core/admin/health/route';
import { POST as healthCheckR } from '@/app/api/core/admin/health/check/route';
import { DELETE as deleteForumR, PATCH as patchForumR } from '@/app/api/fh/forums/[id]/route';
import { GET as meR } from '@/app/api/me/route';
import * as submitR from '@/app/api/share/[token]/fh/posts/route';
import * as forumR from '@/app/api/share/[token]/fh/forum/route';
import { POST as createIdeaR } from '@/app/api/fh/ideas/route';

let ctx: Awaited<ReturnType<typeof freshDb>>;
let admin: string, pm: string, member: string;
let store: MemoryStorage;

beforeEach(async () => {
  ctx = await freshDb();
  ({ admin, pm, member } = await signInAll(ctx.pg));
  resetMetricsBuffer();
  store = new MemoryStorage();
  setStorage(store);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const q = async <T = Record<string, unknown>>(s: string, p: unknown[] = []) => (await ctx.pg.query<T>(s, p)).rows;
const createIdea = async (title: string) => (await call(createIdeaR, { method: 'POST', cookie: admin, body: { title } })).body.row.id as string;
const keys = (alerts: { key: string }[]) => alerts.map((a) => a.key).sort();

describe('route metrics (ARC-40, NFR-23)', () => {
  it('route wrappers record requests; flush sums instances into one row per route and minute', async () => {
    await call(meR, { cookie: member });
    await call(meR, { cookie: member });
    expect(await flushMetrics()).toBe(1);
    recordRequest('GET /api/me', 7, 200, 1, 1);
    await flushMetrics(); // a second instance's flush adds to the same row
    const [row] = await q<{ count: number; errors: number; buckets: number[] }>(`SELECT count, errors, buckets FROM core_route_metric WHERE route = 'GET /api/me'`);
    expect(row.count).toBe(3);
    expect(row.errors).toBe(0);
    expect(row.buckets.reduce((a, b) => a + b, 0)).toBe(3);
    expect(await flushMetrics()).toBe(0);
  });

  it('p95 from histogram buckets', () => {
    const b = new Array(21).fill(0);
    b[3] = 95; b[10] = 5; // 95 requests ≤ 50 ms, 5 ≤ 500 ms
    expect(percentileFromBuckets(b, 95)).toBe(50);
    b[3] = 94; b[10] = 6;
    expect(percentileFromBuckets(b, 95)).toBe(500);
    expect(percentileFromBuckets(new Array(21).fill(0))).toBeNull();
  });
});

describe('alerts: each ARC-42 / ING-38 rule can fire, and resolves when it stops (ARC-42)', () => {
  it('nothing fires on a quiet system', async () => {
    expect(await evaluateAlerts()).toEqual([]);
  });

  it('p95 latency over budget for 10 minutes', async () => {
    for (let i = 0; i < ALERT_RULES.latencyMinRequests; i++) recordRequest('GET /api/fh/ideas', 400, 200, 3, 4);
    for (let i = 0; i < ALERT_RULES.latencyMinRequests; i++) recordRequest('GET /api/fh/themes', 40, 200, 1, 3);
    await flushMetrics();
    const fired = await evaluateAlerts();
    expect(keys(fired)).toEqual(['route.latency:GET /api/fh/ideas']);
    expect(fired[0].details).toMatchObject({ budget: 150, p95: 500 });
  });

  it('error rate above 1%', async () => {
    for (let i = 0; i < 99; i++) recordRequest('GET /api/fh/ideas', 10, 200, 3, 4);
    recordRequest('GET /api/fh/ideas', 10, 500, 3, 4);
    await flushMetrics();
    expect(await evaluateAlerts()).toEqual([]); // exactly 1% is not above 1%
    recordRequest('POST /api/fh/ideas', 10, 503, 3, 6);
    await flushMetrics();
    expect(keys(await evaluateAlerts())).toEqual(['route.errors']);
  });

  it('statement count above the registry budget (NFR-24)', async () => {
    for (let i = 0; i < 30; i++) recordRequest('GET /api/fh/ideas/:id', 10, 200, i < 3 ? 5 : 2, 2);
    await flushMetrics();
    expect(keys(await evaluateAlerts())).toEqual(['route.statements:GET /api/fh/ideas/:id']);
  });

  it('realtime publish failures above 5%, counted from real publishes', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://realtime.test');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'k');
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: ++n % 5 === 0 ? 500 : 200 })));
    for (let i = 0; i < 20; i++) await publish('fh.workspace', 'idea.upserted', { id: String(i) });
    await flushMetrics();
    const fired = await evaluateAlerts();
    expect(keys(fired)).toEqual(['realtime.publish']);
    expect(fired[0].details).toEqual({ failures: 4, publishes: 20 });
  });

  it('job dead letters', async () => {
    registerJob('test.always-fails', async () => { throw new Error('boom'); });
    await enqueue('test.always-fails', {});
    for (let i = 0; i < 5; i++) { await drainJobs(); await ctx.pg.query(`UPDATE core_job SET run_at = now() WHERE state = 'queued'`); }
    const fired = await evaluateAlerts();
    expect(keys(fired)).toEqual(['jobs.dead']);
    expect(fired[0].details).toEqual({ byKind: { 'test.always-fails': 1 } });
  });

  it('roll-up drift found by the nightly reconciliation job', async () => {
    const idea = await createIdea('drifty');
    await ctx.pg.query(`UPDATE fh_idea_rollup SET insight_count = 99 WHERE idea_id = $1`, [idea]);
    await enqueue('fh.reconcile', {});
    expect((await drainJobs()).failed).toBe(0); // with the idea's match job
    const fired = await evaluateAlerts();
    expect(keys(fired)).toEqual(['check.fh.reconcile']);
    expect(fired[0].details).toMatchObject({ rollupDrift: 1 });
    expect(await reconcile(undefined, false)).toEqual({ rollupDrift: 0, demandDrift: 0, closureDrift: 0 }); // repaired
    await enqueue('fh.reconcile', {});
    await drainJobs();
    expect(await evaluateAlerts()).toEqual([]);
  });

  it('intake: rejections spike per client, any failed outcome, unkeyed flood (ING-38)', async () => {
    const client = (await ctx.pg.query<{ id: string }>(`INSERT INTO ing_client (id, name, environment, routes) VALUES (gen_random_uuid(), 'CRM', 'staging', '{call-requests}') RETURNING id::text`)).rows[0].id;
    const log = (outcome: string, n: number) => ctx.pg.query(
      `INSERT INTO ing_log (id, client_id, key_id, route, outcome, reason, status) SELECT gen_random_uuid(), $1, 'ik_x', 'call-requests', $2, 'x', 401 FROM generate_series(1, $3)`, [client, outcome, n]);
    await log('rejected', 15);
    await log('refused', 5);
    expect(await evaluateAlerts()).toEqual([]); // 20 is not more than 20
    await log('rejected', 1);
    await log('failed', 1);
    await ctx.pg.query(`INSERT INTO ing_unkeyed_count (module, day, count) VALUES ('fh', current_date, 1001)`);
    const fired = await evaluateAlerts();
    expect(keys(fired)).toEqual([`intake.failed:${client}`, `intake.rejections:${client}`, 'intake.unkeyed']);
    expect(fired.find((f) => f.kind === 'intake.rejections')!.message).toContain('CRM: 21 rejected or refused');
  });

  it('shared rate-limit store down: per-instance fallback, never fails the request, alert fires (SEC-27)', async () => {
    await ctx.pg.query('ALTER TABLE core_rate_window RENAME TO core_rate_window_away');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await hit('t:key', 2, 60);
    await hit('t:key', 2, 60);
    await expect(hit('t:key', 2, 60)).rejects.toMatchObject({ code: 'rate_limited' });
    err.mockRestore();
    await ctx.pg.query('ALTER TABLE core_rate_window_away RENAME TO core_rate_window');
    await flushMetrics();
    expect(keys(await evaluateAlerts())).toEqual(['event.ratelimit.shared']);
  });

  it('intake log write failures (ING-36)', async () => {
    recordEvent('intake.log', false);
    await flushMetrics();
    expect(keys(await evaluateAlerts())).toEqual(['event.intake.log']);
  });

  it('runAlertCheck opens once, refreshes, resolves; logs without mail, emails the owner with Resend', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    recordEvent('intake.log', false);
    const first = await runAlertCheck();
    expect(first).toMatchObject({ firing: 1, opened: ['event.intake.log'], resolved: 0, notified: 1 });
    expect(log.mock.calls.some((c) => String(c[0]).includes('"level":"alert"'))).toBe(true);
    const again = await runAlertCheck();
    expect(again).toMatchObject({ firing: 1, opened: [], notified: 0 });
    expect(await q(`SELECT key FROM core_alert WHERE resolved_at IS NULL`)).toEqual([{ key: 'event.intake.log' }]);
    // Ten minutes later it has stopped firing.
    const later = new Date(Date.now() + 11 * 60_000);
    expect(await runAlertCheck(later)).toMatchObject({ firing: 0, resolved: 1 });
    expect(await q(`SELECT count(*)::int AS n FROM core_alert WHERE resolved_at IS NULL`)).toEqual([{ n: 0 }]);

    await ctx.pg.query('DELETE FROM core_route_metric');
    // With Resend configured a new alert is emailed to OWNER_EMAIL; the body carries no personal data.
    vi.stubEnv('RESEND_API_KEY', 're_test');
    const sent: { to: string[]; subject: string; text: string }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response('{}', { status: 200 }); }));
    recordEvent('ratelimit.shared', false);
    expect(await runAlertCheck()).toMatchObject({ opened: ['event.ratelimit.shared'], notified: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(['owner@example.com']);
    expect(sent[0].subject).toMatch(/^\[PET alert\] The shared rate-limit store failed/);
    log.mockRestore();
  });

  it('a failed email is retried on the next run', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_test');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    recordEvent('intake.log', false);
    expect(await runAlertCheck()).toMatchObject({ opened: ['event.intake.log'], notified: 0 });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    expect(await runAlertCheck()).toMatchObject({ opened: [], notified: 1 });
  });

  it('the core.alerts job is registered and runs from the queue', async () => {
    await enqueue('core.alerts', {}, { dedupeKey: 'core.alerts' });
    expect(await drainJobs()).toEqual({ ran: 1, failed: 0 });
  });
});

describe('Health tab (GET/POST core/admin/health)', () => {
  it('workspace admins only; shows alerts, jobs, intake outcomes and route p95s', async () => {
    expect((await call(healthR, { cookie: pm })).status).toBe(403);
    expect((await call(healthR)).status).toBe(401);
    for (let i = 0; i < 4; i++) recordRequest('GET /api/fh/ideas', 120, 200, 3, 4);
    await flushMetrics();
    const r = await call(healthR, { cookie: admin });
    expect(r.status).toBe(200);
    expect(r.body.jobs).toMatchObject({ queued: expect.any(Number), dead: 0 });
    expect(r.body.intake).toEqual({ outcomes: [], unkeyedToday: 0 });
    expect(r.body.routes.find((x: { route: string }) => x.route === 'GET /api/fh/ideas')).toMatchObject({ requests: 4, p95: 150, budgetMs: 150, errorRate: 0 });
    recordEvent('intake.log', false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = await call(healthCheckR, { method: 'POST', cookie: admin });
    expect(c.status).toBe(200);
    expect(c.body.run.opened).toEqual(['event.intake.log']);
    expect(c.body.health.alerts[0]).toMatchObject({ key: 'event.intake.log', severity: 'critical', resolvedAt: null });
    expect((await call(healthCheckR, { method: 'POST', cookie: pm })).status).toBe(403);
  });
});

describe('retention (NFR-29): every rule has a job', () => {
  it('core.retention: sessions, share-link uses 90 days, rate windows, magic links, done jobs, metrics, resolved alerts, unkeyed counters', async () => {
    const forumId = await makeForum(pm, 'Kept');
    const { id: linkId } = await makeLink(pm, forumId);
    await ctx.pg.exec(`
      INSERT INTO core_share_link_use (id, share_link_id, capability, created_at) VALUES
        (gen_random_uuid(), '${linkId}', 'VOTE', now() - interval '91 days'), (gen_random_uuid(), '${linkId}', 'VOTE', now() - interval '89 days');
      INSERT INTO core_magic_link (id, email, token_hash, expires_at, created_at) VALUES
        (gen_random_uuid(), 'a@x.test', 'old', now(), now() - interval '2 days'), (gen_random_uuid(), 'a@x.test', 'new', now(), now());
      INSERT INTO core_job (id, kind, state, finished_at) VALUES
        (gen_random_uuid(), 'old', 'done', now() - interval '8 days'), (gen_random_uuid(), 'new', 'done', now()), (gen_random_uuid(), 'dead', 'dead', now() - interval '30 days');
      INSERT INTO core_route_metric (route, minute, count, buckets) VALUES ('old', now() - interval '31 days', 1, '{1}'), ('new', date_trunc('minute', now()), 1, '{1}');
      INSERT INTO core_alert (id, key, kind, severity, message, resolved_at) VALUES
        (gen_random_uuid(), 'old', 'k', 'warning', 'm', now() - interval '14 months'), (gen_random_uuid(), 'new', 'k', 'warning', 'm', now() - interval '1 day');
      INSERT INTO ing_unkeyed_count (module, day, count) VALUES ('fh', current_date - 91, 5), ('fh', current_date, 5);`);
    await runRetention();
    expect(await q(`SELECT count(*)::int AS n FROM core_share_link_use`)).toEqual([{ n: 1 }]);
    expect(await q(`SELECT token_hash FROM core_magic_link WHERE email = 'a@x.test'`)).toEqual([{ token_hash: 'new' }]);
    expect(await q(`SELECT kind FROM core_job ORDER BY kind`)).toEqual([{ kind: 'dead' }, { kind: 'new' }]); // dead letters stay until handled
    expect(await q(`SELECT route FROM core_route_metric`)).toEqual([{ route: 'new' }]);
    expect(await q(`SELECT key FROM core_alert`)).toEqual([{ key: 'new' }]);
    expect(await q(`SELECT count(*)::int AS n FROM ing_unkeyed_count`)).toEqual([{ n: 1 }]);
  });

  it('core.logs.prune: intake log rows over 12 months go; younger rows stay immutable (ING-36)', async () => {
    await ctx.pg.exec(`
      INSERT INTO ing_log (id, route, outcome, status, created_at) VALUES
        (gen_random_uuid(), 'r', 'accepted', 202, now() - interval '13 months'), (gen_random_uuid(), 'r', 'accepted', 202, now() - interval '11 months');`);
    await expect(ctx.pg.query(`DELETE FROM ing_log WHERE created_at > now() - interval '12 months'`)).rejects.toThrow(/immutable/);
    await enqueue('core.logs.prune', {});
    expect(await drainJobs()).toEqual({ ran: 1, failed: 0 });
    expect(await q(`SELECT count(*)::int AS n FROM ing_log`)).toEqual([{ n: 1 }]);
  });

  it('jb.compact keeps the last 10 snapshots plus the newest of each week for 12 weeks', async () => {
    const { pruneSnapshots } = await import('@/modules/jb/register');
    const owner = (await q<{ id: string }>(`SELECT id::text FROM core_user WHERE email = 'owner@example.com'`))[0].id;
    await ctx.pg.query(`INSERT INTO jb_board (id, name, owner_id) VALUES ('0190c3a0-0000-7000-8000-00000000b0a1', 'B', $1)`, [owner]);
    // 30 snapshots: seq 1..20 one per week going back 20 weeks (oldest first), then seq 21..30 today.
    await ctx.pg.exec(`
      INSERT INTO jb_snapshot (board_id, seq, reason, doc, doc_hash, created_at)
      SELECT '0190c3a0-0000-7000-8000-00000000b0a1', g, 'compaction', '{}', 'h', now() - (20 - g) * interval '7 days' - interval '1 hour' FROM generate_series(1, 20) g;
      INSERT INTO jb_snapshot (board_id, seq, reason, doc, doc_hash, created_at)
      SELECT '0190c3a0-0000-7000-8000-00000000b0a1', g, 'compaction', '{}', 'h', now() FROM generate_series(21, 30) g;`);
    await pruneSnapshots(ctx.db, '0190c3a0-0000-7000-8000-00000000b0a1');
    const seqs = (await q<{ seq: string }>(`SELECT seq FROM jb_snapshot ORDER BY seq`)).map((r) => Number(r.seq));
    expect(seqs.slice(-10)).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
    const weekly = seqs.slice(0, -10);
    expect(weekly.every((s) => s >= 8)).toBe(true); // nothing older than 12 weeks
    expect(weekly.length).toBeGreaterThanOrEqual(11);
  });
});

describe('forum delete (P6): archived forums only, post-delete grant, full cleanup', () => {
  async function forumWithPost() {
    const forumId = await makeForum(pm, 'Doomed');
    const { id: linkId, token } = await makeLink(pm, forumId);
    const posted = await share(submitR.POST, { token, method: 'POST', path: `/api/share/${token}/fh/posts`, form: postForm({ title: 'Please add dark mode', details: 'x', displayName: 'Vis' }) });
    expect(posted.status).toBe(201);
    const postId = posted.body.post.id as string;
    await store.put(`fh/post/${postId}/a`, Buffer.from('x'), 'image/png');
    await ctx.pg.query(`INSERT INTO core_file (id, module, owner_kind, owner_id, storage_key, content_type, size_bytes, sha256) VALUES (gen_random_uuid(), 'fh', 'post', $1, $2, 'image/png', 1, 'x')`, [postId, `fh/post/${postId}/a`]);
    // A second idea linked to the post that someone has worked on (owner set): kept.
    const kept = await createIdea('worked on'); // the creator becomes its owner
    await ctx.pg.query(`INSERT INTO fh_idea_post (idea_id, post_id) VALUES ($1, $2)`, [kept, postId]);
    return { forumId, linkId, token, postId, kept };
  }
  const del = (id: string, cookie = pm) => call(deleteForumR, { method: 'DELETE', cookie, params: { id } });

  it('refuses without the grant (SEC-02), and while the forum is live (409)', async () => {
    const { forumId } = await forumWithPost();
    expect((await del(forumId, member)).status).toBe(403);
    expect((await del(forumId, pm)).status).toBe(403);
    expect((await del(forumId, admin)).status).toBe(403);
    await ctx.pg.query(`INSERT INTO fh_grant (user_id, can_delete_posts) SELECT id, true FROM core_user WHERE email = 'pm@team.test'`);
    clearPrincipalCache();
    expect((await del(forumId)).status).toBe(409);
    expect((await del('0190c3a0-0000-7000-8000-000000000999')).status).toBe(404);
  });

  it('removes posts, votes, vote events, share links and uses, files and untouched ideas; keeps worked-on ideas; audits', async () => {
    const { forumId, linkId, token, postId, kept } = await forumWithPost();
    const created = (await q<{ idea_id: string }>(`SELECT idea_id::text FROM fh_idea_post WHERE post_id = $1 AND idea_id <> $2`, [postId, kept]))[0].idea_id;
    await ctx.pg.query(`INSERT INTO fh_grant (user_id, can_delete_posts) SELECT id, true FROM core_user WHERE email = 'pm@team.test'`);
    clearPrincipalCache();
    await call(patchForumR, { method: 'PATCH', cookie: pm, params: { id: forumId }, body: { archived: true } });
    const r = await del(forumId);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ posts: 1, deletedIdeaIds: [created], keptIdeaIds: [kept], shareLinksRemoved: 1, filesRemoved: 1 });
    for (const t of ['fh_forum', 'fh_post', 'fh_vote', 'fh_idea_post', 'core_share_link', 'core_share_link_use']) {
      expect(await q(`SELECT count(*)::int AS n FROM ${t}`), t).toEqual([{ n: 0 }]);
    }
    expect(await q(`SELECT count(*)::int AS n FROM fh_vote_event WHERE post_id = $1`, [postId])).toEqual([{ n: 0 }]);
    expect(await q(`SELECT id::text AS id FROM fh_idea ORDER BY title`)).toEqual([{ id: kept }]);
    expect(store.objects.size).toBe(0);
    expect(await q(`SELECT count(*)::int AS n FROM core_file WHERE deleted_at IS NULL`)).toEqual([{ n: 0 }]);
    const [a] = await q<{ details: Record<string, unknown> }>(`SELECT details FROM core_audit_log WHERE action = 'fh.forum.delete'`);
    expect(a.details).toMatchObject({ posts: 1, shareLinkIds: [linkId], files: 1 });
    expect((await share(forumR.GET, { token })).status).toBe(404);
  });
});
