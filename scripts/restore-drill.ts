// `pnpm restore:drill` (NFR-30, first drill): restores a copy of the database into an isolated in-memory PostgreSQL
// (PGlite) and smoke-tests it, printing the time taken against the 4 h recovery time objective.
//
//   RESTORE_SOURCE_URL   the database to copy (READ ONLY use: one read-only, repeatable-read transaction of SELECTs).
//                        In a real recovery this is the restored Supabase backup; for the drill it may be the live
//                        database's session pooler (port 5432). Required; DATABASE_URL is never read implicitly.
//   RESTORE_LEDGER_URL   optional: where the erasure ledger is read (the live database when the source is a backup).
//   RESTORE_SNAPSHOT_AT  optional ISO time the backup was taken; people erased after it are erased again in the copy.
//
// Nothing is written to the source, to storage, to realtime or to email. Credentials are never printed.
import { Client } from 'pg';
import type { SqlRunner } from '../db/migrate';
import { RTO_MS } from '../db/restore-drill';
import { runRestoreDrill } from '../src/server/restore-drill';

const redact = (s: string) => s.replace(/postgres(ql)?:\/\/\S+/g, '<url>');

async function connect(url: string): Promise<{ runner: SqlRunner; end: () => Promise<void> }> {
  const client = new Client({ connectionString: url, ssl: url.includes('localhost') ? undefined : { rejectUnauthorized: false } });
  await client.connect();
  await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY'); // belt and braces: this session cannot write
  return {
    runner: { exec: (s) => client.query(s), query: async (s, p) => ({ rows: (await client.query(s, p as unknown[])).rows }) },
    end: () => client.end(),
  };
}

async function main() {
  const sourceUrl = process.env.RESTORE_SOURCE_URL;
  if (!sourceUrl) throw new Error('Set RESTORE_SOURCE_URL to the database to copy (see the header of scripts/restore-drill.ts)');
  const at = process.env.RESTORE_SNAPSHOT_AT ? new Date(process.env.RESTORE_SNAPSHOT_AT) : undefined;
  if (at && Number.isNaN(at.getTime())) throw new Error('RESTORE_SNAPSHOT_AT must be an ISO date-time');
  const source = await connect(sourceUrl);
  const ledger = process.env.RESTORE_LEDGER_URL ? await connect(process.env.RESTORE_LEDGER_URL) : null;
  const started = new Date();
  try {
    const report = await runRestoreDrill({ source: source.runner, ledger: ledger?.runner, snapshotAt: at, log: (l) => console.log(l) });
    const total = Object.values(report.rows).reduce((n, x) => n + x, 0);
    console.log(`\nRestore drill ${started.toISOString()}: ${report.ok ? 'PASS' : 'FAIL'}`);
    console.log(`  ${Object.keys(report.rows).length} tables, ${total} rows; ${report.erased.length} people re-erased from the ledger`);
    console.log(`  elapsed ${(report.elapsedMs / 1000).toFixed(1)} s against an RTO of ${RTO_MS / 3_600_000} h (${report.withinRto ? 'met' : 'MISSED'})`);
    console.log('  Record this in RUNBOOK.md, "Restore drill log".');
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    await source.end();
    await ledger?.end();
  }
}

main().catch((e) => { console.error(redact(String(e))); process.exit(1); });
