// The app side of the restore drill (NFR-30): point the app at the restored PGlite copy, re-run erasure from the
// ledger, then smoke-test it through real route handlers. Used by `scripts/restore-drill.ts` and its test.
// It never touches object storage (an in-memory store stands in, so erasure cannot delete live files),
// realtime or email.
import { NextRequest } from 'next/server';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import type { SqlRunner } from '../../db/migrate';
import { erasedSince, exportSnapshot, restoreSnapshot, RTO_MS, type SmokeResult, type Snapshot } from '../../db/restore-drill';
import { setDb } from './db';
import { pgliteDialect } from './db/pglite-dialect';
import { MemoryStorage, setStorage } from '@/modules/core/files/storage';
import { runErasure } from '@/modules/core/erasure';
import { clearPrincipalCache } from '@/modules/core/auth/principal';
import { clearSettingsCache } from '@/modules/core/settings';
import { sealSession } from '@/modules/core/auth/session';
import { reconcile } from '@/modules/fh/jobs';
import '@/server/registrations';
import { GET as readyz } from '@/app/api/readyz/route';
import { GET as ideasRoute } from '@/app/api/fh/ideas/route';
import { GET as boardsRoute } from '@/app/api/jb/boards/route';
import { GET as forumsRoute } from '@/app/api/fh/forums/route';

export interface DrillOptions {
  /** Read-only source of the copy (a dedicated connection). */
  source: SqlRunner;
  /** Where the erasure ledger is read; defaults to the source. In a real restore this is the live database. */
  ledger?: SqlRunner;
  /** When the backup was taken. Defaults to the moment of the export (then nobody can have been erased since). */
  snapshotAt?: Date;
  /** A snapshot already exported (tests export first, then change the source). */
  snapshot?: Snapshot;
  log?: (line: string) => void;
}

export interface DrillReport {
  elapsedMs: number;
  withinRto: boolean;
  rows: Record<string, number>;
  erased: string[];
  checks: SmokeResult[];
  ok: boolean;
  target: PGlite;
}

async function call(handler: (req: NextRequest) => Promise<Response>, path: string, cookie?: string) {
  const req = new NextRequest(new URL(path, 'http://restore-drill.local'), { headers: cookie ? { cookie } : {} });
  const res = await handler(req);
  return { status: res.status, body: await res.json().catch(() => null) };
}

export async function runRestoreDrill(opts: DrillOptions): Promise<DrillReport> {
  const log = opts.log ?? (() => {});
  const t0 = performance.now();
  // No side effects outside this process.
  for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_JWT_SECRET', 'RESEND_API_KEY']) delete process.env[k];
  process.env.APP_SECRET ??= `restore-drill-${crypto.randomUUID()}`; // seals the smoke-test session only
  setStorage(new MemoryStorage());

  log('exporting the source in one read-only snapshot…');
  const snap = opts.snapshot ?? await exportSnapshot(opts.source);
  const since = opts.snapshotAt ?? snap.takenAt;
  const exportMs = performance.now() - t0;
  log(`exported ${snap.tables.length} tables, ${snap.tables.reduce((n, t) => n + t.rows.length, 0)} rows in ${exportMs.toFixed(0)} ms`);
  const erasedIds = await erasedSince(opts.ledger ?? opts.source, since);

  log('restoring into an isolated in-memory PostgreSQL (PGlite) with every migration…');
  const target = await PGlite.create({ extensions: { pg_trgm } });
  const rows = await restoreSnapshot(target, snap);
  setDb(pgliteDialect(target));
  clearPrincipalCache();
  clearSettingsCache();

  const checks: SmokeResult[] = [];
  const check = (name: string, ok: boolean, detail: string) => { checks.push({ name, ok, detail }); log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`); };

  // Row counts: every table matches the export, checked before erasure changes anything.
  const mismatched: string[] = [];
  for (const t of snap.tables) {
    const n = Number((await target.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${t.name}"`)).rows[0].n);
    if (n !== t.rows.length) mismatched.push(`${t.name} ${n}/${t.rows.length}`);
  }
  check('row counts match the export', mismatched.length === 0, mismatched.length ? mismatched.join(', ') : `${snap.tables.length} tables`);

  // NFR-31: erasure re-runs before the copy takes any traffic.
  const present = erasedIds.length
    ? (await target.query<{ id: string }>(`SELECT id::text FROM core_person WHERE id = ANY($1::uuid[])`, [erasedIds])).rows.map((r) => r.id)
    : [];
  let erased: string[] = [];
  for (let i = 0; i < present.length; i += 100) {
    const out = await runErasure({ kind: 'system', id: null }, present.slice(i, i + 100));
    erased = erased.concat(out.erased);
  }
  log(`erasure ledger: ${erasedIds.length} erased since ${since.toISOString()}, ${present.length} present in the copy, ${erased.length} re-erased`);

  check('erased people are gone', present.length === erased.length && (erased.length === 0
    || Number((await target.query<{ n: number }>(`SELECT count(*)::int AS n FROM core_person WHERE id = ANY($1::uuid[])`, [erased])).rows[0].n) === 0),
  `${erased.length} of ${present.length}`);

  const drift = await reconcile(undefined, false);
  check('reconciliation: zero roll-up, demand and closure drift', !drift.rollupDrift && !drift.demandDrift && !drift.closureDrift, JSON.stringify(drift));

  const ready = await call(readyz, '/api/readyz');
  check('GET /api/readyz', ready.status === 200, `${ready.status} schema ${ready.body?.schema ?? ready.body?.details?.current ?? '?'}`);
  const admin = (await target.query<{ id: string; session_epoch: number }>(
    `SELECT id::text, session_epoch FROM core_user WHERE status = 'ACTIVE' ORDER BY (role = 'ADMIN') DESC, created_at LIMIT 1`)).rows[0];
  // A workspace with no admin yet (the owner has not signed in) is still a valid copy: smoke-test as any active user.
  if (!admin) {
    check('staff routes as an active user', false, 'no active user in the copy');
  } else {
    const now = Date.now();
    const cookie = `pet_session=${await sealSession({ userId: admin.id, sessionId: crypto.randomUUID(), sessionEpoch: admin.session_epoch, issuedAt: now, seenAt: now })}`;
    const ideas = await call(ideasRoute, `/api/fh/ideas?spec=${encodeURIComponent('{}')}`, cookie);
    const liveIdeas = Number((await target.query<{ n: number }>(`SELECT count(*)::int AS n FROM fh_idea WHERE merged_into_id IS NULL`)).rows[0].n);
    check('GET /api/fh/ideas', ideas.status === 200 && Number(ideas.body?.total ?? -1) <= liveIdeas, `${ideas.status}, total ${ideas.body?.total} (live ideas ${liveIdeas})`);
    const boards = await call(boardsRoute, '/api/jb/boards', cookie);
    check('GET /api/jb/boards', boards.status === 200, `${boards.status}, ${Array.isArray(boards.body?.boards) ? boards.body.boards.length : '?'} boards`);
    const forums = await call(forumsRoute, '/api/fh/forums', cookie);
    check('GET /api/fh/forums', forums.status === 200, `${forums.status}, ${Array.isArray(forums.body?.forums) ? forums.body.forums.length : '?'} forums`);
  }

  const elapsedMs = performance.now() - t0;
  const withinRto = elapsedMs <= RTO_MS;
  check('recovery time objective (4 h)', withinRto, `${(elapsedMs / 1000).toFixed(1)} s`);
  return { elapsedMs, withinRto, rows, erased, checks, ok: checks.every((c) => c.ok), target };
}
