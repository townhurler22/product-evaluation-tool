// Restore drill (NFR-30, ARC-38), shared by `scripts/restore-drill.ts` and its test.
// 1. Export every app table from a source database inside ONE read-only, repeatable-read transaction (plain SELECTs,
//    no pg_dump), so the copy is a consistent snapshot.
// 2. Restore it into an empty in-process PGlite with every migration applied (triggers off while loading, then
//    identity sequences and the reporting view brought up to date).
// 3. Re-run erasure for every person erased since the snapshot (the §12.5 erasure ledger: audit rows
//    `core.person.erase.completed`, NFR-31) before anything else reads the copy.
// 4. Smoke checks: row counts match the export, reconciliation finds zero drift, and a few real route handlers answer.
// The source is only read. Nothing here writes to it, to storage, to realtime or to email.
import type { SqlRunner } from './migrate';
import { listMigrations, migrate } from './migrate';

export interface Snapshot {
  takenAt: Date;
  migrations: string[];
  tables: { name: string; rows: Record<string, unknown>[] }[];
}

/** Tables the drill does not copy: the migration ledger is rebuilt by `migrate`. */
const SKIP = new Set(['core_schema_migration']);

/**
 * Reads every public base table in one read-only snapshot transaction. The runner must be a dedicated connection.
 * Rows travel as JSON (`row_to_json`), which keeps every column type exact enough to load back with
 * `json_populate_recordset` on the same schema.
 */
export async function exportSnapshot(source: SqlRunner): Promise<Snapshot> {
  await source.exec('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  try {
    const takenAt = new Date((await source.query<{ now: string }>('SELECT now()::text AS now')).rows[0].now);
    const migrations = (await source.query<{ id: string }>('SELECT id FROM core_schema_migration ORDER BY id')).rows.map((r) => r.id);
    const names = (await source.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
    )).rows.map((r) => r.table_name).filter((n) => !SKIP.has(n) && /^[a-z_][a-z0-9_]*$/.test(n));
    const tables: Snapshot['tables'] = [];
    for (const name of names) {
      // json and jsonb columns travel as their text, so a stored JSON `null` stays distinct from SQL NULL.
      const cols = (await source.query<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
        [name])).rows;
      const select = cols.map((c) => (c.data_type === 'jsonb' || c.data_type === 'json' ? `"${c.column_name}"::text AS "${c.column_name}"` : `"${c.column_name}"`));
      const { rows } = await source.query<{ r: Record<string, unknown> }>(`SELECT row_to_json(t) AS r FROM (SELECT ${select.join(', ')} FROM "${name}") t`);
      tables.push({ name, rows: rows.map((x) => (typeof x.r === 'string' ? JSON.parse(x.r) : x.r)) });
    }
    await source.exec('COMMIT');
    return { takenAt, migrations, tables };
  } catch (e) {
    await source.exec('ROLLBACK').catch(() => {});
    throw e;
  }
}

const CHUNK = 2_000;

/** Loads a snapshot into an empty database that has every migration applied. Returns rows loaded per table. */
export async function restoreSnapshot(target: SqlRunner, snap: Snapshot): Promise<Record<string, number>> {
  const local = listMigrations().map((m) => m.id);
  const missing = snap.migrations.filter((id) => !local.includes(id));
  if (missing.length) throw new Error(`the source has migrations this build does not know: ${missing.join(', ')}`);
  await migrate(target);

  const loaded: Record<string, number> = {};
  // Replica mode: no triggers (append-only guards, roll-up maintenance) and no FK checks while copying.
  await target.exec(`BEGIN; SET LOCAL session_replication_role = replica;`);
  try {
    for (const t of snap.tables) {
      const cols = (await target.query<{ column_name: string; data_type: string; is_generated: string; identity_generation: string | null }>(
        `SELECT column_name, data_type, is_generated, identity_generation FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [t.name])).rows;
      if (!cols.length) throw new Error(`table ${t.name} does not exist in this build`);
      const writable = cols.filter((c) => c.is_generated !== 'ALWAYS');
      const names = writable.map((c) => `"${c.column_name}"`).join(', ');
      const values = writable.map((c) => (c.data_type === 'jsonb' || c.data_type === 'json'
        ? `(x.r ->> '${c.column_name}')::${c.data_type}` : `p."${c.column_name}"`)).join(', ');
      const overriding = cols.some((c) => c.identity_generation === 'ALWAYS') ? 'OVERRIDING SYSTEM VALUE' : '';
      await target.query(`DELETE FROM "${t.name}"`); // seeded rows (settings, status labels) are replaced by the copy
      for (let i = 0; i < t.rows.length; i += CHUNK) {
        await target.query(
          `INSERT INTO "${t.name}" (${names}) ${overriding}
           SELECT ${values} FROM json_array_elements($1::json) AS x(r), LATERAL json_populate_record(NULL::"${t.name}", x.r) AS p`,
          [JSON.stringify(t.rows.slice(i, i + CHUNK))]);
      }
      loaded[t.name] = t.rows.length;
    }
    await target.exec('COMMIT');
  } catch (e) {
    await target.exec('ROLLBACK').catch(() => {});
    throw e;
  }
  // Identity and serial sequences continue after the copied values.
  const seqs = (await target.query<{ tbl: string; col: string }>(
    `SELECT table_name AS tbl, column_name AS col FROM information_schema.columns
     WHERE table_schema = 'public' AND (is_identity = 'YES' OR column_default LIKE 'nextval(%')`)).rows;
  for (const s of seqs) {
    await target.query(`SELECT setval(pg_get_serial_sequence('"${s.tbl}"', '${s.col}'), coalesce((SELECT max("${s.col}") FROM "${s.tbl}"), 0) + 1, false)`);
  }
  const mvs = (await target.query<{ matviewname: string }>(`SELECT matviewname FROM pg_matviews WHERE schemaname = 'public'`)).rows;
  for (const m of mvs) await target.exec(`REFRESH MATERIALIZED VIEW "${m.matviewname}"`);
  return loaded;
}

/** NFR-31: person ids erased after the snapshot, from the erasure ledger in `ledger` (usually the live database). */
export async function erasedSince(ledger: SqlRunner, since: Date): Promise<string[]> {
  const { rows } = await ledger.query<{ id: string }>(
    `SELECT DISTINCT target_id AS id FROM core_audit_log
     WHERE action = 'core.person.erase.completed' AND target_kind = 'person' AND created_at > $1`, [since.toISOString()]);
  return rows.map((r) => r.id);
}

export interface SmokeResult { name: string; ok: boolean; detail: string }

export const RTO_MS = 4 * 60 * 60 * 1000; // NFR-30
