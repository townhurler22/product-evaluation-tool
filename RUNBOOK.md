# Runbook

Operating the Product Evaluation Tool: one Vercel deployment (`dub1`) and one Supabase project (`eu-west-1`, free
plan). There is no staging and no on-call rota (DECISIONS P6); alerts email the owner. Commands run from the repo root
with the variables named in `.env.example` set in the shell. Never paste secret values into issues, chat or logs.

## Deploy

1. `pnpm typecheck && pnpm lint && pnpm test` locally or in CI (green on `main`).
2. **Migrate first** (NFR-41): `DATABASE_URL_DIRECT=<session pooler, port 5432> pnpm db:migrate`. It prints each
   migration id it applies. Migrations are additive (NFR-42), so the running build keeps working on the new schema.
3. If `db/supabase/setup.sql` changed (new cron jobs, buckets, policies):
   `DATABASE_URL_DIRECT=... APP_URL=https://<deployment> CRON_SECRET=... pnpm supabase:setup`. Safe to re-run.
4. **Then push** to `main`; Vercel builds and deploys. `/api/readyz` answers 503 while the schema is older than the
   build needs (`src/server/schema-version.ts`), so deploying before migrating shows up immediately.
5. Smoke: `pnpm perf:p0 https://<deployment>`, then open the admin console Health tab.

## Rollback

Migrations are forward-only and are never rolled back in production (NFR-43). Roll back by redeploying the previous
build (Vercel: Deployments, previous production deployment, Promote). The older build runs on the newer schema
because every migration is additive. If a migration itself is wrong, write a new forward migration that repairs it.

## Secrets rotation (§12.6)

Set the new value in Vercel (Project Settings, Environment Variables, Production), redeploy, then retire the old one.

| Secret | How | Effect |
|---|---|---|
| `APP_SECRET` (90 days) | Generate 48+ random characters; set; redeploy | Seals sessions and salts IP hashes. Only one key is accepted today, so **everyone is signed out** (sign in again; the demo button works at once). SEC-24 key overlap is not built |
| `CRON_SECRET` (90 days) | Set in Vercel, redeploy, then re-run `pnpm supabase:setup` with the same value so pg_cron sends it | Until both match, `/api/internal/jobs/drain` answers 404 and jobs wait (after-response draining still runs) |
| `INGEST_MASTER_KEY` (incident only, ING-29) | Issue new keys for every intake client under the new master key: set the new master, redeploy, issue keys in the admin console, deploy them to each client, revoke the old keys | Every derived client secret changes at once |
| Supabase database password (90 days) | Supabase: Database settings, reset password; update `DATABASE_URL` and `DATABASE_URL_DIRECT`; redeploy | Brief connection errors until the redeploy |
| `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_JWT_SECRET` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase: Project Settings, API / JWT Keys; rotate; set all three that changed; redeploy | Realtime tokens and storage signing use the new keys; browsers fall back to polling until they reload |
| `RESEND_API_KEY` | Resend dashboard; create a new key, set it, redeploy, delete the old key | Magic links and alert email |

## Intake key review (ING-30)

A production intake key can only be issued after both reviews exist.

1. **Gateway review** (once, and again whenever the signing scheme changes, e.g. `ingest/v2`): read
   `SECURITY-REVIEW.md` ("Intake gateway") and confirm signing, pipeline order, logging and limits still hold. In the
   admin console Intake tab (or `POST /api/core/admin/intake/reviews {kind: "gateway", notes}`), record the date and
   what was checked.
2. **Client review** (per client): how it stores its secret, what data it sends, its retry behaviour, who operates
   it. Record with `kind: "client"` and the client id.
3. Issue the key in the Intake tab; copy the key id and secret once into the client's secret manager.
4. Rotation (ING-29): issue a second key, deploy it to the client, watch the old key's "last used" stop moving,
   revoke the old key.

## Alerts (ARC-42, ING-38)

`core.alerts` runs every 5 minutes (pg_cron `pet-alerts`). New alerts email `OWNER_EMAIL` when `RESEND_API_KEY` is
set; otherwise they are logged as `"level":"alert"` lines in the Vercel function logs. The admin console **Health**
tab lists open and recently resolved alerts, the job queue, intake outcomes and route p95s, and "Run checks now".

| Alert | First look | Usual fix |
|---|---|---|
| `route.latency:<route>` p95 over budget for 10 min | Health tab route table; Vercel function logs for that route | Supabase status and slow queries (Dashboard, Query performance); a big data change; redeploy if a cold region |
| `route.errors` server errors above 1% | `worst` routes in the alert; Vercel logs by request id | Roll back (above) if it follows a deploy |
| `route.statements:<route>` over the registry budget | The route's code since the last deploy | A regression: PT-16 should have caught it; fix and add a test |
| `realtime.publish` failures above 5% | Supabase Realtime status; `SUPABASE_SERVICE_ROLE_KEY` | Clients poll meanwhile; rotate or fix the key |
| `jobs.dead` | Admin console Jobs tab: kind and last error | Fix the cause, then Retry. `core.erasure` dead letters are critical: an erasure must finish within 24 h |
| `check.fh.reconcile` drift | Its details: how many roll-up, demand or closure rows | The job already repaired them; find the write path that drifted |
| `intake.rejections:<client>` / `intake.failed:<client>` | Intake tab, the client's log (reason column) | Pause the client (Intake tab) while its operator fixes it; senders retry for 24 h |
| `intake.unkeyed` over 1,000 a day | Unidentified traffic at `/api/ingest` | Usually a scanner; the per-IP brake holds. Pause intake if it hurts |
| `event.ratelimit.shared` / `event.intake.log` | Database reachability | Limits fall back per instance; fix the database |

An alert resolves by itself on the first run after its condition stops. The email is sent once per opening.

## Restore drill (NFR-30)

Supabase free plan: **daily backups only, no point-in-time recovery** (check the retention shown under Database, Backups) (the spec asks for PITR 14 days and
snapshots 35 days, RPO ≤ 5 minutes: not met on this plan; recorded in DECISIONS P6). The drill restores a copy into an
in-memory PostgreSQL on the operator's machine, so it never touches the live database's data.

1. `RESTORE_SOURCE_URL=<session pooler URL> pnpm restore:drill` (read-only: one repeatable-read, read-only
   transaction of SELECTs). For a drill against a downloaded backup restored elsewhere, point `RESTORE_SOURCE_URL` at
   that copy, `RESTORE_LEDGER_URL` at the live database and `RESTORE_SNAPSHOT_AT` at the backup time.
2. It prints each check (row counts, erased people gone, reconciliation drift zero, readyz, ideas, boards, forums)
   and the elapsed time against the 4 h RTO, and exits 1 on any failure.
3. Record the result in the log below.

Real recovery: restore the Supabase backup (Dashboard, Database, Backups), then re-run erasure for every person in
the erasure ledger since the backup time (audit action `core.person.erase.completed`) before reopening: the drill's
`erasedSince` + `runErasure` path does exactly this.

### Restore drill log

| Date | Source | Rows | Re-erased | Elapsed | Result |
|---|---|---|---|---|---|
| 1 Dec 2026 | PGlite to PGlite (test) | test data | 1 | seconds | PASS (`tests/integration/restore-drill.test.ts`) |
| 1 Dec 2026 | live database (session pooler, read-only) | 60 tables, 2,196 rows | 0 | 7.0 s (RTO 4 h) | PASS (row counts, zero drift, readyz, staff routes as an active user) |

## Realtime and email setup

- **Realtime:** set `SUPABASE_JWT_SECRET` to the project's *legacy* JWT secret (Project Settings, JWT Keys, Legacy
  JWT secret; the project signs with ES256 keys, the app mints HS256 channel tokens) and `NEXT_PUBLIC_SUPABASE_ANON_KEY`
  to the anon key, then redeploy (the anon key is built into the browser bundle). Re-run `pnpm supabase:setup` for the
  realtime policies. Without them boards and ideas poll for changes.
- **Email:** set `RESEND_API_KEY` and `MAIL_FROM` (a sender on a domain verified in Resend), redeploy. Magic links and
  alert emails then go out; without it only the demo button signs in and alerts are only logged.

## Load test

`LOAD_TEST_CONFIRM=yes pnpm load:test https://<deployment>` (30 staff and 90 visitors, 2 minutes). Run it in a quiet
hour and watch the Health tab. All data is labelled `[load] <stamp>` and removed afterwards.
