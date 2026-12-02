# Decisions

Answers to the open decisions in `SPEC.md` §16, plus deviations from the spec's defaults.
Product owner: Shane O'Donnell. Confirmed 23 Nov 2026 unless stated.

## Product framing

| Topic | Decision |
|---|---|
| Name | **Product Evaluation Tool**: the spec's Feedback Hub and Journey Boards as one app |
| Publishing | Public repo and live demo. The original employer has agreed to publication |
| Scope | MVP phases P0 to P5 in order. P6 reduced to a demo-grade pass (no pen test, on-call or quarterly restore drill). P7 (transcript agent) out of scope |

## §16.1 Platform and hosting

| ID | Decision |
|---|---|
| OD-01 | **Magic-link email sign-in** for staff (no company identity provider exists), plus a **"Try the demo"** button that signs a visitor in as the shared demo account. Deviation from default (a) |
| OD-02 | (a) Single tenant, **one deployment and one database** (changed 23 Nov 2026; replaces the earlier two-deployment plan). The demo account works in the same live data as the owner, **can edit it, and is never reset**. The owner accepted that visitors can add to and change the permanent record. Demo actions are audited under the demo user's id, and the demo account can never be a workspace admin |
| Environments (ARC-37, NFR-40) | **No separate staging.** Migrations run against the live database as their own step before a deploy (NFR-41). The synthetic §13.4 fixture is never loaded into it: statement-count and size checks (PT-16) run on PGlite in CI; timing checks run on the live deployment with its real data, so timing budgets at fixture scale are not proven until a throwaway database is used |
| OD-13 | (a) Deactivation applies elsewhere within 30 s |
| OD-26 | 24 months audit log retention |
| OD-27 | **Vercel** (functions pinned to `dub1`, Dublin) + **Supabase** project in `eu-west-1` (Ireland). Same AWS region, to meet ARC-32 (≤ 5 ms p50) |
| OD-28 | (a) Managed: Supabase for Postgres, Realtime (broadcast and presence) and Storage. Each Supabase project is one environment (ARC-37) |
| OD-33 | Release train anchor **Monday 5 January 2026**, 21-day trains, planning year starts 1 May |
| OD-34 | Reporting currency **EUR** |

## §16.2 Feedback Hub

All recommended defaults: OD-03 (a), OD-04 (a), OD-05 (a), OD-06 CSV only with visible columns and no emails, OD-07 (a), OD-08 (a), OD-09 later phase, OD-10 later phase, OD-11 distinct voters, OD-12 (a), OD-14 (a), OD-15 first day of the current month, OD-20 (a), OD-21 (a), OD-22 (a).

## §16.3 Journey Boards and journey mapping

All recommended defaults: OD-16 (a), OD-17 (a), OD-18 (a), OD-19 (a), OD-24 (a), OD-25 30 days.

**OD-23 vs OD-35 conflict:** the spec gives opposite defaults for "Everyone in the workspace can edit" on new boards. Resolved: **off**, and the owner turns it on (OD-23). The sample template board starts on. OD-35 is therefore (b).

## §16.4 Remaining decisions

- **OD-29 to OD-32 and OD-49** (transcript agent): parked, because P7 is out of scope.
- **OD-36 to OD-48**: recommended default (a) for each. OD-41 matches OD-25 (30 days) and OD-48 matches OD-26 (24 months).

## Deviations from §3.3 tech defaults

Each is flagged to the product owner, per §0 rule 6.

| Spec default | Used instead | Why |
|---|---|---|
| Long-lived Node process, ≥ 2 warm instances (ARC-33) | Vercel Functions with Fluid compute, pooled connection string | Chosen host. The spec allows serverless with warm instances and pooling. Cold start (PT-08) is measured on Vercel |
| Separate worker process for pg-boss or Graphile Worker (§3.9) | Postgres-backed `core_job` table. Drained by (1) Next.js `after()` straight after the request that enqueued the job, and (2) Supabase `pg_cron` calling `POST /api/internal/jobs/drain` every minute. Nightly jobs come from `pg_cron` | Vercel has no always-on worker, and the Hobby plan cron runs only daily. Jobs stay idempotent with retries and a dead-letter state (ARC-31) |
| Ably or Pusher for realtime | Supabase Realtime (broadcast and presence), with private channels authorised by the app | Same provider and region as the database |
| Direct database connection for migrations | Supabase **session pooler** (port 5432) | The direct host is IPv6-only on the free plan; the session pooler supports the session-level transactions migrations need |
| S3 bucket | Supabase Storage, private bucket, signed URLs | Same provider and region |
| Testcontainers Postgres for integration tests | **PGlite** (real PostgreSQL compiled to WASM, run in-process) locally and in CI. Timing budgets measured against the Supabase staging project | No Docker on the dev machine. PGlite runs every migration from empty, as NFR-16 requires |
| OIDC single sign-on | Magic-link email through Resend | See OD-01 |

## Known gaps at P0 sign-off (24 Nov 2026)

- **Realtime tokens:** the Supabase project signs with asymmetric (ES256) keys. The app mints HS256 tokens, so it needs the project's *legacy* JWT secret in `SUPABASE_JWT_SECRET`. Until that is set, clients fall back to polling. Server-side publishing works.
- **Owner sign-in in production** needs `RESEND_API_KEY` (magic-link email). Without it only the demo button works.

## P1 Feedback Hub core: deviations and notes (24 Nov 2026)

Flagged to the product owner per §0 rule 6. Each is the nearest sound version of the spec rule.

| Spec | Built | Why |
|---|---|---|
| `fh_idea.merged_into_id` FK `ON DELETE SET NULL` (§6.3) | `ON DELETE CASCADE` | Deleting a merge target with SET NULL would bring its tombstones back to life as live ideas. Cascading removes tombstones whose target is gone |
| `fh_feature_demand` maintained by write paths (§4.11) | Maintained by a trigger on `fh_idea` in the same transaction | Same consistency, and no write path (create, delete, merge, Feature, status or type change, Feature delete via `SET NULL`) can forget it. Nightly reconciliation still checks it |
| Feature depth trigger (INV-09) | Deferred constraint trigger checked at commit | A subtree move updates every row in one statement; a row-level check would see half-moved trees |
| `GET ideas` | Also accepts `?ids=` (≤ 100) to reload specific rows | Needed for a deep-linked panel (PERF-12) and the "Reload" action after a 409 (FH-104), without a full list refetch |
| `?feature=` deep link "applies a Feature column filter covering the Feature and its descendants" (FH-003) | Selects the Feature in the rail with "Include sub-features" on | Same rows; the filter stays visible and clearable. Unknown ids are ignored |
| Forum tables (`fh_forum`, `fh_post`, `fh_idea_post`, `fh_vote`) | Created in P1; write paths in P3 | The roll-up definition (FH-504) and merge (FH-452) read and move them now. `fh_status_config`, `fh_vote_event` and `fh_reporting_mv` wait for the phases that use them (D-37) |
| CSV export streams (FH-157) | One statement reads up to 50,000 rows; the response body streams in 500-row chunks | PGlite has no server-side cursors, and a fixed statement count keeps PT-16 stable. First bytes depend on the query time (PT-20 measures it) |
| §7.7 Triage, publish to forum (FH-411–413) | Not in P1 | Needs the forum (P3). Accept, Unreviewed and duplicate matching are built |
| Company missing excludes internal calls (FH-405) | Not yet | Internal calls arrive with intake in P2 |
| Screenshots section and `GET ideas/:id/images` (FH-218) | Not in P1 | Images come only from intake insights (P2) and forum posts (P3) |
| "Mapped on boards" (FH-222, FH-605, FH-655), `features/:id/cards`, `journeys/:id/cards` | Placeholder text | Needs Journey Boards' `resolveCards` (P4) and card links (P5) |
| `feedbackHub` cross-module service (§11.4) | Not in P1 | Its callers are Journey mapping (P5). The data it reads (closure, demand counts, in-flight index) is in place |
| Companies and people (§7.14) | Read-only, searchable pickers (`GET fh/companies`, `GET fh/people`, ≤ 50 rows) | Management is P2. People pickers never return emails |
| Column reorder by drag (FH-111) | "Move up / Move down" in the Columns menu; widths by drag or arrow keys on the resize handle | The keyboard path NFR-02 requires; drag reorder can follow |
| Left rail on narrow screens | Hidden below 768 px | Staff editing targets ≥ 1280 px (NFR-11); filters from the rail stay applied |
| NFR-07 axe-core in Playwright and screen-reader pass; NFR-17 E2E journeys | Not run | There is no Playwright harness yet (same as P0). Grid semantics, focus management, labels and live regions are built in; the pass is owed before P6 |
| PT-04 (scroll 5,000 rows at 60 fps), PT-05 client half, PT-01 paint | Not automated | Browser measurements. `scripts/perf-p1.ts` measures the server halves; PT-04 is a DevTools check |
| Timing budgets at fixture scale | Measured on the live data by `pnpm perf:p1 <url>` | Per OD-02 the synthetic fixture never loads into the live database. Statement counts and payload sizes are proven at 1× and 10× on PGlite (PT-16) |

New dependencies: `@tanstack/react-query` 5 (client cache, §4.3 default) and `@tanstack/react-virtual` 3 (virtualised table and board columns). Both are actively maintained by TanStack.

Operations: re-run `pnpm supabase:setup` to add the nightly `fh.reconcile` cron job, and `pnpm db:migrate` before deploying P1 (migration `0003_fh_core`).

## P4 Journey Boards: choices and deviations (24 Nov 2026)

| Topic | Decision | Why |
|---|---|---|
| Canvas library | **@xyflow/react 12** (React Flow, MIT, maintained by xyflow). PERF-21 already assumes it | Pan, zoom, viewport culling (`onlyRenderVisibleElements`), handles, connections, rubber-band selection and a minimap would otherwise be hand-written. Its own keyboard handling is off; the board handles the NFR-04 keys |
| Board ids | `jb_board.id` is text as in §6.4, but board ids are **always UUIDs** (a client-supplied id must be a UUID) | `core_share_link.target_id` is `uuid` and the share-links route validates UUIDs. Node, edge and field ids stay free text (`[A-Za-z0-9_-]{1,64}`) |
| Patch merge depth | Data merges one level deep (JB-1601) **plus** `fieldValues.<fieldId>` keys merge one level deeper (SQL function `jb_merge_data`) | Two people setting different field values on one card must both win (JB-1605, JB-1703 key `fieldValues.<fieldId>`) |
| Restore ops | The server fills `value` (the restored row) into stored restore ops | Tombstones are never sent on load (D-22), so other clients need the row to show it |
| Batch statements | Lock, seq and replay check are one statement; change row, counters and board patch are one; at most 2 per table; at most 1 integrity query. A 50-op patch batch is 4 statements plus the preamble; the route budget is 12 for the worst mixed batch | PERF-25 / PT-13: ≤ 8 for a 50-op batch and equal on 200 and 2,000 nodes (tested) |
| Arrow keys | Arrows move **focus** to the nearest card (NFR-04); **Alt+arrows** move the selection by 8, Shift+Alt by 1 | JB-204 and NFR-04 disagree on plain arrows; accessibility wins. Flagged to the product owner |
| Live updates fallback | Realtime needs `SUPABASE_JWT_SECRET` (server) and `NEXT_PUBLIC_SUPABASE_ANON_KEY` (browser). Without them a board polls `changes?since=` every 1 s while visible (10 s hidden); presence and cursors are then off, quietly | Production has no legacy JWT secret yet (P0 known gap). Polling converges through seq ordering |
| Image downscaling | On the **server** with sharp (long edge over 2,560 px becomes JPEG 0.9) before metadata stripping | One place, same result for every client. The 5 MB cap still applies |
| Image cache | Signed URLs are cached in memory per board view, not in IndexedDB; offline image uploads are not queued | Deviation from JB-1803; low value at demo scale |
| Import parsing | Validated on the server with the route schema (first error path returned), not in a Web Worker; export does not embed images; large rebases run on the main thread | Deviation from JB-1901/1902 and PERF-06 |
| Not built in P4 | Ctrl/Cmd+K cross-board search (JB-107); smart-guide lines (JB-204; the 512-unit grid exists in `DragSession`); "Create sub-item / linked card" when a connection is dropped on empty canvas (JB-701); reparent by dropping onto a card (JB-802; a "Parent" picker in the panel instead); touch box-select (JB-203); bulk align, distribute and Set field (JB-206); "mixed" state in a multi-select text toolbar (JB-602) | Each is additive. Detailed-journey creation exists in the API; the "Detailed journey" button belongs to P5 (§9.2). The Product card panel has an extension slot (`productPanelSlots`) and the node registry is shared |
| Sanitiser | `src/lib/text.ts` (SEC-13, SEC-15), applied server-side to board names and node and connector text keys | Feedback Hub needs the same functions; keep one copy when P1 merges |
| Core service interface | `src/modules/core/service.ts` re-exports what other modules may use | The ARC-03 lint rule only allows `@/modules/core/service` from `src/modules/jb/**` |
| Registrations | `src/server/registrations.ts` imports `@/modules/jb/register` (channel rule, share resolver and policy, file owner resolver, `jb.compact` job); the realtime token and share-link routes import it. `db/supabase/setup.sql` schedules `jb.compact` nightly | Registries fill at import time, as with jobs |

**Timing budgets (PT-09 to PT-13, PT-15)** are not measured here. `pnpm perf:p4 https://<deployment>` measures PT-09, PT-10 (server side), PT-13 and PT-15 on boards it creates (named `[perf-p4] …`, deleted afterwards) and prints the browser-only checks (PT-10 interactive time, PT-11, PT-12) as MANUAL steps. Statement counts are tested on PGlite, including the base and 10× fixture (PT-16).

## P5 Journey mapping and demand: choices and deviations (27 Nov 2026)

OD-16 to OD-19: recommended defaults (a), as confirmed above. Flagged to the product owner per §0 rule 6.

| Spec | Built | Why |
|---|---|---|
| Overlay link read on `core_link (from_scope_id, relation)` joined to `jb_board_scope` (PERF-30) | Core's `links.linksForBoard` reads, in **one statement**, the boards in scope, their live Product cards and their links. Journey Boards publishes two read-only contract views: `jb_board_scope` gains `parent_node_id`, and new `jb_card_scope` lists live Product cards (§6.7) | Only live cards contribute demand (INT-10); without the card list in the same statement the overlay would need a 5th statement |
| `demandForSets` returns counts, dates and gone Feature ids | Also takes optional `journeyIds` (gone Journeys) and `describe` (Feature refs with path and sub-feature counts), same statement | Attention for top-level cards and the panel's Feature list without extra statements (PERF-B16, INT-48) |
| Caps: §11.4 says 500 sets / 200 ids, INT-47 says 5,000 / 2,000 | 5,000 sets, 2,000 ids per set | The looser of the two; the statement count is unchanged |
| `ideasUnder` and `breakdown`: 2 statements | 1 statement each (total and page together) | Within budget |
| `assignJourneyIdeas(journeyId, featureIds)` | Batched `{assignments: [{journeyId, featureIds}]}`, one statement with data-modifying CTEs | INT-20 re-assigns every Journey left behind at a fixed statement count |
| Sync order "(a) Core link write, (b) Feedback Hub ensure and assign" (INT-24) | (1) ensure, (2) assign the target (with this card) and every Journey left behind (without it), (3) replace the card's link | The link write needs the ensured id; assigning left-behind Journeys before the link moves makes every partial failure converge on rerun (tested by injecting failures at steps 2 and 3) |
| `jb.demand.notify` after idea writes (PERF-31, INT-53) | Statement-level triggers (0006) on `fh_idea`, `fh_feature` and `fh_journey` mark changed Features or Journeys in `fh_demand_dirty` and queue one deduplicated `jb.demand.notify` job | No write path, including P2 intake, can forget. Feedback Hub still writes nothing on boards. The trigger inserts into `core_job` from SQL: the only cross-module SQL, and it lives in a migration, not module code |
| `demand.changed` on the board channel, no polling (PERF-31) | The job bumps `jb_board.demand_rev` (the board and its parent) and publishes `demand.changed`. Every `changes?since=` response carries `demandRev`; the client refetches the overlay when it moves | Production has no realtime yet (P0 known gap). Boards already poll every 1 s, so attention flags arrive within the poll interval (D-27) with no extra request |
| Debounce `jb.demand.notify` 2 s per board | One queued job per dedupe key, drained straight after the response; no 2 s per-board delay | D-27 needs the flag within 1 s; the job is 5 statements whatever the number of boards |
| Job drain | `drainJobs` claims only kinds the process has handlers for; Feedback Hub's after-response drain imports the job registry | A function bundle without the handler no longer burns an attempt and backs off a minute |
| Detailed journey name "<card title> — journey" (INT-06) | "<card title>: detailed journey" | No em dashes in UI copy |
| INT-08 breadcrumb "parent board › card title", "Card deleted", and a "Detailed journeys" list in parent board settings | Breadcrumb "parent board › Product card", the second part a deep link that opens the card or says "That card no longer exists" (JB-105); the journey's name already carries the card title. No "Detailed journeys" list yet | Needs a parent-card read outside the budgets; listed as not built |
| INT-18 "names only cards the user can view and counts the rest" | Built as written: `sharedBy {cards, hidden}` | Confirm with the product owner |
| ARC-19 `{available: false}` | Every active staff member reads Feedback Hub (members read, feedback admins write), so it appears only without a principal | §12.1 has no narrower Feedback Hub read grant |
| Breakdown statuses | `byStatus` keys bug statuses as `bug:<STATUS>` | One map; bug and idea statuses share names |
| Not built in P5 | "Detailed journeys" list in board settings; the panel's "Linked to a Journey you cannot see" (cannot occur, see ARC-19); NFR-07 axe-core and E2E (no Playwright harness yet, as P1 and P4); realtime `demand.changed` is tested only as a published event, the polling path end to end | |

Statement counts (PGlite, base and 10× fixture, identical): overlay 4 (PERF-B16 ≤ 4), panel summary 4, ideas 4, breakdown 4, Mapped on boards 3, Journey sync 15 on a first sync that leaves a Journey behind and 13 in steady state, the same with 10 and with 100 boards (PT-18). Service methods are in the budget registry and tested at two input sizes.

**Timing budgets (PT-14, PT-18, D-27 end to end)**: `pnpm perf:p5 https://<deployment>` signs in with the demo button, builds self-labelled data (`[perf-p5] …` Features, ideas, a 40-card board with 40 detailed journeys of 50 cards, links), measures, and deletes all of it afterwards. Never the fixture on the live database.

New dependencies: none. Operations: `pnpm db:migrate` before deploying P5 (migration `0006_jb_mapping`, independent of `0005`).

## P2 Triage, intake, people and reporting: choices and deviations (27 Nov 2026)

Flagged to the product owner per §0 rule 6. Migration `0005_fh_triage`.

| Spec | Built | Why |
|---|---|---|
| ING-24 internal company (`intake.internal_company_id`) vs OD-22 | **OD-22 (a)**: internal calls credit the staff member (`staff_user_id` when a `core_user` has that email, else `meta.requesterName`), with **no company** and no external person. The internal-company setting is kept but unused | OD-22 was confirmed as (a); it overrides ING-24's default |
| FH-405 "is not from an internal call" | New roll-up column `fh_idea_rollup.external_intake` (at least one Call or Support insight that is not an internal call). Company missing = `external_intake AND company_count = 0` | An idea with both an internal and an external call still shows "Company missing" when no company is known |
| ING-22 "≤ 14 statements" | Measured for the accepted transaction (receipt, intake-key check, settings on a cache miss, lookup, prospect, person upsert, idea, history + activity in one statement, insight, links in one statement, files, roll-up, match job). The route budget is 19 including the gateway's key lookup, rate window, receipt check, log row and `last_used_at` | The spec's number reads as the transaction; the gateway steps are fixed per request |
| Gateway hooks | `registerIntakeRoute` gained optional `prepare` (before the transaction: files), `discard` (failed, raced or duplicate) and a handler result `{duplicate, afterCommit}` | ING-25 needs files stored before rows and removed on a duplicate; ING-22 publishes after commit |
| ING-16 unique-index violation | Insight insert is `ON CONFLICT (intake_key) DO NOTHING`; on a hit the just-inserted idea is deleted in the same transaction and the request answers 202 | A raised violation would abort the transaction and lose the receipt |
| `core_setting` reads inside intake | `getSettings(db)` accepts the open transaction | A cache miss inside the transaction otherwise waits for a second connection (deadlocks PGlite's single connection; wastes a pool slot in production) |
| `feedbackHub.erasePerson(personId)` (§11.4) | `erasePeople(personIds[])`, set-based, ≤ 8 statements for any batch, registered with a Core erasure registry (`registerErasureParticipant`). `POST fh/people/erase` runs the whole SEC-20 sequence inline for up to 100 people; a failure enqueues `core.erasure` and reports those ids in `failed[]` | ARC-02 prefers sets; the response must report `postsRecounted`. Unknown ids are reported as failed ("Not found.") |
| SEC-20 vote events | Not touched | `fh_vote_event` arrives with votes in P3, which must add it to `erasePeople` |
| SEC-20 support screenshots | Deleted, and `attachments` is removed from those insights' `meta` along with `requesterName`, `externalUserId`, `externalAccountId` | An insight never references a missing file (ING-25). OD-47 (a): words stay unattributed |
| People list emails (FH-811, `GET people` "M read") | Emails only for feedback admins (`full=1`); members search by name only; pickers never return emails | Minimisation (SEC-22). Flagged |
| Company and people lists | Offset pagination, 50 per page, total by window count, one statement | Simple and within PERF budgets at 5,000 / 50,000 rows; keyset can follow |
| FH-801 idea count | Distinct live ideas whose evidence includes the company: company links, insight company, insight person's company, linked people's company, voters' company | The FH-504 evidence set |
| FH-853 Feature ARR | ARR of distinct companies over the Feature subtree's open ideas, from company links and linked people's companies (votes not included) | Keeps the materialised view one pass; votes are rare on Feature-linked ideas before P3 |
| FH-854 refresh | `fh_reporting_mv`, refreshed `CONCURRENTLY` by job `fh.reporting.refresh` (pg_cron every 5 minutes). `GET fh/reporting` also enqueues a debounced refresh when the view is older than 5 minutes | Works locally and if cron lags; the page still never recounts |
| FH-852 chart | Top 7 themes in the validated categorical slots plus "Other", legend chips as the theme filter, focusable segments, and a table view | Colour follows the theme's overall rank, so filtering never repaints. Theme colours are not used for the chart: user-picked colours are not validated for contrast or colour-blind separation |
| ING-20 error codes | `body_invalid`, `file_type_mismatch`, `file_type_not_allowed` added to the error envelope's codes | The spec names them |
| Sanitiser | `src/modules/fh/text.ts` `sanitise` now delegates to `src/lib/text.ts` | One copy, as P4 asked |
| Not built in P2 | FH-411 to FH-413 publish (P3); forum post images in Screenshots (P3); the console refusing ARR on the internal company (unused under OD-22 (a)); NFR-17 E2E journeys 2 and 8 and the axe pass (no Playwright harness, as P1) | |

**Acceptance on PGlite:** FH-457 (resend after delete and after merge replays, never recreates), ING-16 (receipts lost), concurrent identical requests, INV-17 on every P2 delete path (insight delete, bulk idea delete, erasure, nightly sweep via the `fh/insight` owner resolver; merge keeps the file), erasure recounts `vote_count` and roll-ups, D-40 on the real route, PT-16 for every new route at 1× and 10×, PT-17's statement count. **Timing** (PT-17 ≤ 50 ms, ING-22 ≤ 250 ms): `pnpm perf:p2 https://<deployment>`; the intake check runs when `PERF_INGEST_KEY_ID` and `PERF_INGEST_SECRET` are set.

New dependencies: none.

Operations: `pnpm db:migrate` (migration `0005_fh_triage`) before deploying P2, then re-run `pnpm supabase:setup` to add the `pet-fh-reporting` cron (every 5 minutes) and revoke Data API access to `fh_reporting_mv`. To receive intake, create clients in the admin console with routes `call-requests` / `support-submissions`, record the gateway and client reviews, and issue keys; set `intake.staff_domains` so staff are never created as external people.

## P3 Public forum: choices and deviations (27 Nov 2026)

Flagged to the product owner per §0 rule 6. Migration `0007_fh_forum` (independent of `0006`). OD-03, OD-04, OD-08, OD-14, OD-20 and OD-21 at their recommended defaults (a).

| Spec | Built | Why |
|---|---|---|
| `fh_status_config` "missing rows mean not public" | The migration seeds starting labels: Planned, In progress, Complete (kind complete), Closed (kind closed), Fixed, and the bug equivalents. Reads never insert rows | Without them a new forum shows only "Under consideration". Admins change them in Status visibility |
| A post's public status | The status of the **earliest-linked live idea** (a post may link to several after a merge). Not public, or no idea: the `forum.default_label` setting ("Under consideration"). A public status with no label also shows the default | The spec does not say which idea wins; earliest link is stable |
| `GET forum/similar` needs SUBMIT (§11.3), and SEC-07 spends a use on every non-VIEW request | The capability is checked, but this read **spends no use and counts toward no write limit** (`readOnly` share route option) | Typing a title would otherwise use up a max-uses link and the 30-per-hour submit limit |
| SEC-07 step 4 counted every request on a password link toward "10 attempts per 15 minutes" | **Only wrong passwords count.** The failure count is read in the link lookup statement (no extra statement); a wrong password increments it | A visitor who knew the password was locked out after 10 API calls, i.e. one page load and a few votes. This was a P0 bug that P3 exposed |
| SEC-07 step 7 per-IP and per-identity limits | Share routes declare `limits` and `identity`; the pipeline looks up the visitor from the cookie, applies both limits, then spends the use. 429 answers now carry `Retry-After` (share and staff routes, SEC-27) | Limits must run before the use is spent |
| Handler 404s on the share path | A handler 404 or a `not_found` error is replaced by the pipeline's fixed 404, so a post outside the link's forum is byte-identical to a missing link | SEC-07 / INV-15 |
| `GET forum/posts` paging | `cursor` is the offset of the next page (50 per page); "now" is a `now` parameter fixed by the page at load (FH-1205) | Trending order depends on "now"; offsets are cheap at forum sizes (300 posts in the fixture) |
| "Newest 300 searchable client-side; server search beyond that" (FH-1204) | Loaded posts are filtered at once while typing; the server search (debounced) then replaces the list | Same result with one code path |
| FH-1104 "refused for archived forums (409)" | A module **create guard** on share-link creation (`registerShareCreateGuard`), so Core still owns `/api/core/share-links`. Link creation is 5 statements (was 4) | The manage policy can only answer yes or no (404) |
| FH-1213 company by domain | A company whose `domain` matches the email domain, skipping `intake.public_email_domains` and `intake.staff_domains`. A visitor who already has a company keeps it | Same domain rules as intake |
| FH-1212 activity | Forum-created ideas also get an activity row "Created from the forum: <forum>" | The panel's activity otherwise starts empty |
| FH-412 "each idea's own transaction" vs PERF-03 fixed statement counts | Publish runs 3 statements per idea (lock and re-check, one statement for post, link, vote, event, activity and version bump, roll-up). Budget 155 for 50 items | The spec asks for per-idea transactions; the count is fixed per item, not per data size |
| Post images in the multipart body | Server cap 7 MB per request (three 2 MB screenshots). **Vercel caps function request bodies at 4.5 MB**, so three full-size screenshots can fail on the host; client downscaling usually keeps them well under | Flagged. The fix, if needed, is direct upload to storage with signed upload URLs |
| D-35 | The idea panel shows **Distinct voters** and **Vote total** as two tiles; the table column is now labelled **Voters** (distinct). Team votes count in the total, not in user counts (OD-14) | The previous single "Votes" tile showed voters with the total only in a tooltip |
| FH-1203 admin banner | The page asks `/api/me` (a staff route) from the browser; share routes still never read the staff session (ARC-14) | |
| Change a link's password (FH-1104) | A browser prompt asks for the new password | Small, rare admin action; the delete confirm (FH-1108) is inline as required |
| Not built in P3 | Live updates of the public forum (it reloads on navigation); realtime publish of idea rows after votes (roll-ups are updated in the same transaction; the ideas list catches up on its next fetch or edit); NFR-07 axe pass and screen-reader pass (no Playwright harness, as P1 and P2) | |

**Acceptance on PGlite:** INV-16 share contract (exact key sets for every forum share response, and a scan for owner, theme, comment, description, internal status, email and requester values), byte-identical 404s for missing, malformed, revoked, expired, used-up, archived, capability, wrong-method and other-forum requests, INV-15, D-34 (both workflows, files removed, audit), D-35, D-36, FH-1213 identity rules, vote races, per-visitor 429, erasure of vote events, authorisation matrix for the new staff routes (post delete needs the grant, not a role), and PT-19 statement counts and sizes with 300 posts and 20,000 votes and again with 3,000 posts (3 statements per read, well under 150 KB). The forum page was checked at 360 px with no horizontal scroll. **Timing** (PT-19 ≤ 300 ms): `pnpm perf:p3 https://<deployment>`; it creates a `[perf-p3]` forum, link and posts, then erases its visitor, deletes the ideas, revokes the link and archives the forum. The posts stay in that archived forum unless the demo account holds the post-delete grant (there is no forum delete).

New dependencies: none.

Operations: `pnpm db:migrate` (migration `0007_fh_forum`) before deploying P3. The migration enables row level security on its two new tables; re-running `pnpm supabase:setup` is harmless but not required. To open a forum: Forums → Create a forum → Make main forum → Share links → Create link, and copy the address (shown once).

## P6 Hardening and release: demo-grade pass (1 Dec 2026)

Scope as agreed: one deployment, one Supabase database (free plan), no staging, no on-call rota, no external
penetration test or accessibility audit, no quarterly drill schedule. Migration `0008_hardening` (three new Core
tables; additive). Each item says what was built and what was deliberately left out.

| Item | Built | Left out, and why |
|---|---|---|
| 1. Playwright + axe (NFR-07), E2E (NFR-17) | `pnpm e2e` (`playwright.config.ts`, `e2e/`). Locally it starts `next dev` on in-memory PGlite (port 3211) with every variable set explicitly (empty values stop `.env.local` loading); with `E2E_BASE_URL` it runs against that deployment with demo sign-in only. axe (WCAG 2.0 to 2.2 A/AA tags, zero serious or critical) in light and dark on sign-in, every ideas view, the idea panel, bulk bar, new-idea dialog, People, Reporting, Forums (posts and links open), boards list, a board, the public forum (also 360 px, no horizontal scroll), board share and every admin tab. Journeys: create an idea and change its status in the panel; bulk status; a board card survives reload; publish, then a visitor votes; a revoked share link gives the uniform 404. Security headers and CSP-violation checks (`e2e/security.spec.ts`). The local dev database seeds the owner as workspace admin with the post-delete grant (`seedDevOwner`); E2E signs in as it by sealing a session with the test server's own secret | Against a live URL the admin console scan is skipped (the demo account is never an admin) and the publish journey is skipped (it would publish into the real main forum). NFR-17 journeys 2 (signed intake), 3 (merge), 5 (two users see a drag), 6 (Feature link and sync) and 8 (erasure) stay covered by integration tests. No manual screen-reader pass. E2E runs on a dev server, not a production build |
| 2. Browser perf (PT-04, PT-10, PT-11, PT-12) | `pnpm perf:browser <url>`: Chromium with 4x CPU, 40 ms and 10 Mbit/s via CDP. PT-04 serves 5,000 synthetic rows (copies of one labelled idea) to the browser by intercepting the list request, so nothing is written for them. PT-10 to PT-12 use one labelled 2,000-node, 2,000-edge board, deleted afterwards | PT-12's "≤ 5 node re-renders per keystroke" needs a React profiling build: still MANUAL. Local dev-server numbers are far over budget and not meaningful (dev React); budgets are judged on the live production build |
| 3. Retention (NFR-29) | Every rule has a job and a test: sessions, share-link uses (90 days), rate windows, magic links, finished jobs (`core.retention`); audit 24 months and intake log 12 months (`core.logs.prune`); board change log and tombstones (`jb.compact`). Fixed: board snapshots keep the last 10 **plus the newest of each week for 12 weeks** (was last 10 only). Added: route metrics 30 days, resolved alerts 13 months, unkeyed intake counters 90 days | Traces and application logs: no telemetry backend; Vercel keeps function logs itself. Metrics are kept 30 days, not 13 months (per-minute rows on the free database) |
| 4. Alerts and dashboard (ARC-42, ING-38) | Per-route metrics in `core_route_metric` (route template per minute: count, 5xx, over-statement-budget, latency histogram), summed in memory per instance and written with one upsert at most every 10 s after a response. `core.alerts` (pg_cron `pet-alerts`, every 5 min) evaluates: p95 over the route's latency budget for 10 min (`src/server/http/latency-budgets.ts`, from §4.12), error rate above 1%, statement budget exceeded (NFR-24), realtime publish failures above 5%, dead letters, reconciliation drift (`core_check_result`, written by `fh.reconcile`), over 20 intake rejections per client in 10 min, any failed intake outcome, over 1,000 unkeyed requests a day, shared rate-limit store or intake log failures. Open alerts live in `core_alert`; new ones email `OWNER_EMAIL` via Resend, else are logged. Admin console **Health** tab. Every rule is tested firing and resolving | No external telemetry, traces or Web Vitals (ARC-39, ARC-41, NFR-25, NFR-26). Counts from an instance that stops within 10 s of its last flush are lost. The alerts have not fired on the live site (P6 acceptance asks for each to fire once in staging and reach on-call): there is no staging and no rota |
| 5. Load test | `pnpm load:test <url>` (plain fetch). **Expected peak for this demo: 10 concurrent staff users and 30 concurrent forum visitors**, so it runs 30 staff and 90 visitors for 2 minutes after a 20 s ramp, mixed reads and writes, labelled data removed afterwards, aborting above 5% 5xx; a deployment needs `LOAD_TEST_CONFIRM=yes` | Not run against the live site (the lead runs it). From one machine the share read brake (240 per minute per IP per instance) and per-IP write limits cap visitor traffic; 429s are reported separately. Checked end to end against the local dev server only |
| 6. Restore drill (NFR-30) | `pnpm restore:drill` (`db/restore-drill.ts`, `src/server/restore-drill.ts`): exports every table in one read-only repeatable-read transaction, restores into in-process PGlite with every migration (triggers off while loading; identity sequences and the reporting view rebuilt), re-runs erasure for people erased since the snapshot (ledger), then checks row counts, erased people gone, zero reconciliation drift, and `readyz`, ideas, boards and forums through the real route handlers, against the 4 h RTO. Tested PGlite to PGlite | **Gap:** the Supabase free plan has daily backups only and no point-in-time recovery, so ARC-38 / NFR-30 (PITR 14 days, snapshots 35 days, RPO ≤ 5 minutes) is not met. No quarterly schedule. Storage objects are not part of the drill. Not run against the live database (the lead runs it) |
| 7. Security review | `SECURITY-REVIEW.md` walks every §12 control with file references. Fixed: S-01 (high) the demo account could read external people's emails; S-02 security headers and CSP (in part); S-03 missing SEC-27 limits (callback, CSV export, staff API); S-04 a rate-limit store failure answered 500; S-05 (critical) dependency advisories: **next 16.1.6 → 16.4.6, eslint-config-next 16.4.6, sharp 0.34.5 → 0.35.6**, and `pnpm audit --prod --audit-level high` in CI; S-06 lint rule against `dangerouslySetInnerHTML`. Tests in `tests/integration/p6-security.test.ts` and `e2e/security.spec.ts` | Open, accepted: `script-src 'unsafe-inline'` (no CSP nonce), trusted-proxy hops for client IPs, no start-up refusal on missing secrets. No penetration test or dynamic scan |
| 8. Nightly PT runs | `.github/workflows/nightly-perf.yml` at 03:17 UTC (and on demand): `perf:p0` to `perf:p5` and `perf:browser` against `vars.PERF_BASE_URL` (default the live URL), failing on any FAIL. No script needs database credentials (perf-p0's ARC-32 check reads the `db` span of `/api/readyz`). **Forum delete** added: an archived forum can be deleted with its posts, votes, vote events, share links and uses, screenshots and untouched ideas (post-delete grant, as for post delete; audited). `perf:p3` deletes its forum when the demo account holds the grant; the nightly sets `PERF_NO_DEBRIS=1`, so without the grant PT-19 is skipped rather than leaving an archived forum | Giving the demo account the post-delete grant is the owner's call (OD-03): any visitor could then delete forum posts. Until then PT-19 is skipped nightly |
| 9. Runbook | `RUNBOOK.md`: deploy order, rollback, secrets rotation, intake key reviews, alert handling, restore drill and its log, realtime and email setup, load test | |

Other changes: `GET /api/core/admin/health` and `POST .../health/check` (workspace admins; authorisation matrix
updated); `DELETE /api/fh/forums/:id`; export budget 3 → 4 statements (its rate window). UI copy: bulk dialogs say
"1 idea" rather than "1 ideas".

Accessibility defects found and fixed: the board's presence list had `aria-label` on a `div` with no role (axe
`aria-prohibited-attr`, serious; now `role="group"`). Found by reviewing the scanned pages: roadmap bars were
`indigo-500` under white text (4.47:1; now `indigo-700`), and closed forum posts used a fixed light background
under light text in dark mode (now the panel colour). axe did not flag those two (it reports colour on layered
elements as "needs review").

New dependencies (dev only): `@playwright/test` 1.65 (Microsoft, actively maintained) and `@axe-core/playwright`
4.14 (Deque, actively maintained). Upgraded for security: `next` and `eslint-config-next` 16.4.6, `sharp` 0.35.6.

Operations: `pnpm db:migrate` (`0008_hardening`) before deploying P6, then re-run `pnpm supabase:setup` (adds the
`pet-alerts` cron). Set `RESEND_API_KEY` for alert email. Set the repository variable `PERF_BASE_URL` if the nightly
should target another URL.

### Client performance (PT-04, PT-10 to PT-12), 2 Dec 2026

Measured with `pnpm perf:browser` against a **local production build** (`pnpm build:pglite`, then `pnpm start:pglite`:
`next build` / `next start` on the in-memory PGlite database, every variable set explicitly so nothing from
`.env.local` is inlined into the client bundle; `getDb` accepts `pglite:memory` in production only with
`PET_LOCAL_PGLITE=1` and outside Vercel). Laptop on battery, so absolute numbers are noisy.

| Check | Root cause | Fix |
|---|---|---|
| PT-04 ideas table scroll | `money()` / `shortDate()` built a new `Intl` formatter per cell (most of the scroll time). Rows re-rendered every scroll frame (inline callbacks broke `memo`); new rows were mounted and old ones removed; all ~20 columns rendered although about 10 are in view; the header re-rendered every frame | Formatters built once. Stable row callbacks (ref to latest props). Rows keyed and ordered by `index % window size`, so the row scrolling in reuses the DOM of the row scrolling out. Horizontal windowing: only columns in view plus one each side, as absolutely positioned cells (the active cell always renders, for focus). `contain: strict` rows; memoised header; one focus handler per row with `data-row` / `data-col` |
| PT-10 open a 2,000-card board | All 2,000 cards rendered with 8 live React Flow handles each (16,000 store subscribers), all 2,000 connectors and the minimap, then re-rendered when the fit landed; every card was then measured with 8 handle reads | Far-zoom level of detail (below 0.3 zoom, and while a fit-to-board is queued): no handle elements, connectors drawn by one svg layer (`FarEdges.tsx`), no minimap. Boards above 300 cards are positioned from stored sizes first and handed to React Flow in frame-sized slices (first slice about 150 cards), so cards show early and no task runs long |
| PT-11 drag 30 cards | Per move: React Flow store fan-out to 2,000 node, 2,000 edge and 2,000 minimap subscribers; layer assignment over thousands of paint chunks (each handle and card content); text selection running over the board | At far zoom: connectors and minimap as above, card contents and shadows not painted (`visibility`, so sizes and anchor points are unchanged). Node components compare only `id` and `selected` (React Flow passes positions every frame). Stable React Flow handler props; no per-frame node array copy unless cards are carried; `user-select: none` on the canvas |
| PT-12 typing in a card field | Every edit: a new fields `Map` re-rendered all 2,000 cards; rebuilding the canvas array from cached objects dropped React Flow's measurements, so all cards were re-adopted and re-measured; all 2,000 connector objects rebuilt; the Parent picker rebuilt 2,000 options; every card's selectors ran; the "Saving…" banner resized the canvas each save. The script's locator was correct: typing took about 3.4 s per key, so it timed out | Fields map replaced only on field ops; React Flow's node copies kept for unchanged cards; incremental edge mapping; Parent options memoised by an id/title signature; per-node store channel (`subscribeNode`) for card selectors; banners overlay the canvas. Node components re-rendering per keystroke: **1** (the edited card), plus 1 when the save is acknowledged, counted on the production build through the React DevTools commit hook (not yet automated in the script) |

Results, local production build (before → after). The 1x checks pass together on most runs but have little margin
on this machine: frames are counted in 16.7 ms steps, so one missed frame in 20 reads as a 33.3 ms p95.

| Check | CPU 1x before | CPU 1x after | CPU 4x after |
|---|---|---|---|
| PT-04 p95 frame / longest task | 66.7 ms / 85 ms | 16.8 ms / 0 ms (about 1 run in 3 shows 33.3 ms) | 300 ms / 434 ms |
| PT-10 first cards on screen / long tasks | 4,766 ms / 4 | 880 to 954 ms / 0 to 1 (all 2,000 cards about 1,650 ms); the first run after a server start 1,420 to 1,590 ms | 3,381 ms / 13 |
| PT-11 p95 frame | 400 ms | 16.7 to 16.8 ms | 433 ms |
| PT-12 INP | 3,464 ms | 80 ms | 952 ms |

**Still over budget at 4x** (the spec condition): every check. PT-04 scrolls about 16 new rows per frame; even
recycled, that is about 15 ms of script, layout and paint per frame at 1x, so 4x needs a non-DOM (canvas) grid.
PT-10 to PT-12 are bounded by React Flow keeping one store subscriber and one DOM node per mounted card: with the
whole board in view at far zoom that is 2,000 of each, and a further step would be drawing far-zoom cards in one
canvas layer instead of React Flow nodes. Behaviour changes, all below 0.3 zoom only: card text is not drawn (it
is under 4 px there), connectors cannot be clicked or started (zoom in to edit them), and the minimap is hidden.
