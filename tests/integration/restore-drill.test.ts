// NFR-30 first restore drill, PGlite to PGlite: export a consistent snapshot, restore it with every migration,
// re-run erasure from the ledger for a person erased after the snapshot (NFR-31), then the smoke checks.
import { beforeEach, describe, expect, it } from 'vitest';
import { freshDb } from '../db';
import { call, signInAll } from '../fh';
import { createBoard, card, sendOps } from '../jb';
import { makeForum, makeLink, postForm, share } from '../forum';
import { MemoryStorage, setStorage } from '@/modules/core/files/storage';
import { exportSnapshot, restoreSnapshot } from '../../db/restore-drill';
import { runRestoreDrill } from '@/server/restore-drill';
import { POST as createIdeaR } from '@/app/api/fh/ideas/route';
import { POST as eraseR } from '@/app/api/fh/people/erase/route';
import * as submitR from '@/app/api/share/[token]/fh/posts/route';
import * as voteR from '@/app/api/share/[token]/fh/posts/[postId]/vote/route';

let ctx: Awaited<ReturnType<typeof freshDb>>;
let admin: string, pm: string;

beforeEach(async () => {
  ctx = await freshDb();
  ({ admin, pm } = await signInAll(ctx.pg));
  setStorage(new MemoryStorage());
});

async function seedSource() {
  for (const t of ['Dark mode', 'Bulk export', 'SSO']) await call(createIdeaR, { method: 'POST', cookie: admin, body: { title: t } });
  const board = await createBoard(admin, { name: 'Checkout journey' });
  expect((await sendOps(admin, board.meta.id, [card('c1', 0, 0), card('c2', 300, 0)])).status).toBe(200);
  const forumId = await makeForum(pm, 'Main', { main: true });
  const { token } = await makeLink(pm, forumId);
  const posted = await share(submitR.POST, { token, method: 'POST', path: `/api/share/${token}/fh/posts`, form: postForm({ title: 'Offline mode', details: 'Please', displayName: 'Visitor V' }) });
  expect(posted.status).toBe(201);
  const cookie = posted.setCookie!.split(';')[0];
  const other = await share(submitR.POST, { token, method: 'POST', path: `/api/share/${token}/fh/posts`, form: postForm({ title: 'Faster search', details: 'x' }), ip: '198.51.100.99' });
  await share(voteR.POST, { token, method: 'POST', cookie, path: `/api/share/${token}/fh/posts/${other.body.post.id}/vote`, params: { postId: other.body.post.id } });
  const person = (await ctx.pg.query<{ id: string }>(`SELECT id::text FROM core_person WHERE display_name = 'Visitor V'`)).rows[0].id;
  return { person };
}

describe('restore drill (NFR-30)', { timeout: 120_000 }, () => { // two databases per test
  it('restores every table with identical row counts and working identity sequences', async () => {
    await seedSource();
    const snap = await exportSnapshot(ctx.pg);
    const { PGlite } = await import('@electric-sql/pglite');
    const { pg_trgm } = await import('@electric-sql/pglite/contrib/pg_trgm');
    const target = await PGlite.create({ extensions: { pg_trgm } });
    const rows = await restoreSnapshot(target, snap);
    for (const t of snap.tables) {
      expect(Number((await target.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${t.name}"`)).rows[0].n), t.name).toBe(t.rows.length);
      expect(rows[t.name]).toBe(t.rows.length);
    }
    expect(snap.tables.find((t) => t.name === 'fh_idea')!.rows.length).toBeGreaterThanOrEqual(5);
    // The next idea number follows the copied ones; generated columns were rebuilt.
    const next = await target.query<{ number: string; search_ok: boolean }>(
      `INSERT INTO fh_idea (id, title, idea_type, status) VALUES (gen_random_uuid(), 'after restore', 'FEATURE_REQUEST', 'OPEN')
       RETURNING number::text, search_tsv IS NOT NULL AS search_ok`);
    const max = await ctx.pg.query<{ m: string }>('SELECT max(number)::text AS m FROM fh_idea');
    expect(Number(next.rows[0].number)).toBe(Number(max.rows[0].m) + 1);
    expect(next.rows[0].search_ok).toBe(true);
    // Append-only guards are back on after the load.
    await expect(target.query(`UPDATE core_audit_log SET action = 'x'`)).rejects.toThrow(/append-only/);
  });

  it('full drill: re-erases a person erased after the snapshot, zero drift, routes answer, within the 4 h RTO', async () => {
    const { person } = await seedSource();
    const snap = await exportSnapshot(ctx.pg);
    // After the backup was taken, the visitor asked to be erased on the live system.
    const erase = await call(eraseR, { method: 'POST', cookie: pm, body: { ids: [person], confirm: 'ERASE' } });
    expect(erase.status).toBe(200);
    const lines: string[] = [];
    const report = await runRestoreDrill({ source: ctx.pg, snapshot: snap, snapshotAt: snap.takenAt, log: (l) => lines.push(l) });
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.erased).toEqual([person]);
    expect(report.withinRto).toBe(true);
    expect(report.checks.map((c) => c.name)).toEqual([
      'row counts match the export', 'erased people are gone', 'reconciliation: zero roll-up, demand and closure drift',
      'GET /api/readyz', 'GET /api/fh/ideas', 'GET /api/jb/boards', 'GET /api/fh/forums', 'recovery time objective (4 h)',
    ]);
    // The restored copy holds no trace of the erased visitor: no person, no votes, no authorship.
    const t = report.target;
    expect((await t.query(`SELECT 1 FROM core_person WHERE id = $1`, [person])).rows).toEqual([]);
    expect((await t.query(`SELECT 1 FROM fh_vote WHERE person_id = $1`, [person])).rows).toEqual([]);
    expect((await t.query(`SELECT 1 FROM fh_post WHERE author_person_id = $1`, [person])).rows).toEqual([]);
    expect(lines.some((l) => l.includes('1 re-erased'))).toBe(true);
  });

  it('refuses a source with migrations this build does not know', async () => {
    const snap = await exportSnapshot(ctx.pg);
    const { PGlite } = await import('@electric-sql/pglite');
    await expect(restoreSnapshot(await PGlite.create(), { ...snap, migrations: [...snap.migrations, '9999_future'] }))
      .rejects.toThrow(/9999_future/);
  });
});
