# Security review: share and intake routes (P6)

Scope: SPEC §12 controls, with the share pipeline (§12.2) and the intake gateway (§10) in depth. A code walk-through
on 1 Dec 2026 against `main`, demo-grade (DECISIONS P6): no external penetration test and no dynamic scan.
Each finding has a test where it can be tested. Severities: critical, high, medium, low, info.

## Findings

| ID | Severity | Finding | Status |
|---|---|---|---|
| S-01 | High | The shared demo account is a feedback admin (OD-02), and anyone on the internet can be it. It could read external people's email addresses: `GET fh/people?full=1`, `GET fh/people/:id`, `GET fh/companies/:id` and forum voters and authors (`GET fh/forums/:id/posts`). SEC-22 minimisation | **Fixed.** The principal carries `isDemo` (same statement, no extra query); those reads return no email for it, and voters show a name or "Anonymous". `tests/integration/p6-security.test.ts` |
| S-02 | Medium | SEC-17 response headers were missing site-wide: no Content-Security-Policy, HSTS, `nosniff`, frame protection or Permissions-Policy. Only share pages set their own headers | **Fixed in part** (`next.config.ts`): CSP with `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`, images and connections limited to this origin and the Supabase project; HSTS, `nosniff`, `X-Frame-Options`, Referrer-Policy, Permissions-Policy; `X-Powered-By` off. `e2e/security.spec.ts` checks the headers and that no page logs a CSP violation. **Open (medium, accepted for the demo):** `script-src` still allows `'unsafe-inline'`; a per-request nonce (SEC-17) needs a proxy that makes every page dynamic. User text is never rendered as HTML (SEC-14), which is the main XSS control |
| S-03 | Medium | SEC-27 limits not built: sign-in callback (30 per minute per IP), CSV export (20 per hour per user, shared), staff API (1,200 per minute per user) | **Fixed.** Callback and staff API in memory per instance (`localLimit`, no statement); export through `core_rate_window` (export budget 3 → 4 statements). Tests in `p6-security.test.ts` |
| S-04 | Medium | When the shared rate-limit store failed, `hit()` threw and the request answered 500, with no alert (SEC-27 asks for a per-instance fallback and an alert) | **Fixed.** Falls back to a per-instance count, records `ratelimit.shared`, and the `core.alerts` job raises a critical alert. `p6-hardening.test.ts` |
| S-05 | Critical | `pnpm audit --prod`: next 16.1.6 had 4 critical and 15 high advisories; sharp 0.34.5 and next's bundled postcss had high ones (SEC-35) | **Fixed.** next 16.4.6, eslint-config-next 16.4.6, sharp 0.35.6; `pnpm audit --prod --audit-level high` is clean and now runs in CI |
| S-06 | Low | No lint rule failed the build on `dangerouslySetInnerHTML` (SEC-14, SEC-35). There were no uses | **Fixed.** `react/no-danger` is an error in `eslint.config.mjs` |
| S-07 | Low | `clientIp()` reads `x-real-ip`, else the first `X-Forwarded-For` entry. That is safe only behind a proxy that overwrites both, which Vercel does. ING-34 asks for a configured number of trusted hops | **Open, accepted** for the single Vercel deployment. Revisit before running behind any other proxy |
| S-08 | Low | SEC-23: production does not refuse to start when a secret is missing; `APP_SECRET` is checked when first used (every session and IP hash, so a missing one fails fast), the others degrade (no email, no realtime, intake 503) | **Open, accepted** for the demo |
| S-09 | Info | By design (OD-02) the demo account can change and delete live records, erase people, publish, export CSV (no personal columns) and create public forum and board links. Vendor staff names and emails still appear where a staff member has no full name | **Accepted** by the product owner. The audit log records every demo action under its user id |
| S-10 | Info | SEC-35 baseline dynamic scan of share pages and an external penetration test were not run | **Not done** (DECISIONS P6) |

No high or critical finding is open.

## Controls walked

### Share pipeline (§12.2)

| Control | Where | Result |
|---|---|---|
| SEC-06 never reads the staff session | `src/modules/core/share/pipeline.ts` (`shareRoute`, `resolve`): no `readSession` | Pass |
| SEC-07 order: read brake, token shape and hash, module, password (Argon2id, failure-only counter), resolver, capability, limits, atomic use, handler | `pipeline.ts` `resolve()` steps 1 to 8 | Pass. Deviation on step 4 recorded in DECISIONS P3 |
| SEC-07 byte-identical 404, wrong method too | `shareNotFound`, `shareWrongMethod`; handler 404s replaced | Pass. `tests/integration/share-pipeline.test.ts`, `fh-forum-share.test.ts`, `e2e/journeys.spec.ts` (revoked board link) |
| SEC-08 resolvers fail closed | `src/modules/fh/forum-public.ts` `resolveForumShare` (forum live, creator active feedback admin); `src/modules/jb/server/share.ts` `resolveBoardShare` (top-level board, creator active, judged with workspace edit off); resolver exceptions → 404 | Pass |
| SEC-09 one capability per route; boards VIEW only | `shareRoute` throws without a capability; `createShareLink` refuses non-VIEW board links | Pass |
| SEC-10 lookups bound to the target; INV-16 public types | `forum-public.ts` (`AND forum_id = $2`), `shareAllows` for boards | Pass. Contract tests in `fh-forum-share.test.ts`, `jb-collab.test.ts` |
| SEC-11 visitor cookie | `newVisitorCookie`: 32 bytes, SHA-256 stored, `HttpOnly; SameSite=Lax; Path=/api/share/`, `Secure` in production, set on first write | Pass |
| SEC-12 token hygiene | Share API headers in `pipeline.ts`; `/f`, `/b` and `/api/share` headers in `next.config.ts`; logs carry route templates, never URLs; no third-party assets | Pass. `e2e/security.spec.ts` |
| SEC-04 CSRF on share writes | `pipeline.ts` `sameOrigin` | Pass |
| SEC-24 Argon2id parameters | `src/modules/core/share/links.ts` `hashSharePassword` (19 MiB, t=2, p=1) | Pass |
| SEC-05 deactivated creator stops links | resolvers require `creator_status = 'ACTIVE'` | Pass |

### Intake gateway (§10)

| Control | Where | Result |
|---|---|---|
| ING-08 pipeline order, steps 1 to 5 write nothing | `src/modules/core/intake/gateway.ts` `runIntake` | Pass |
| ING-09 refuses browsers (Origin or Sec-Fetch-Site) | `gateway.ts` step 2 | Pass. `intake-gateway.test.ts` |
| ING-32 caps on headers and actual bytes | `readCapped`, header cap 8 KB | Pass |
| Signing: timestamp freshness, constant-time compare, per-key derived secret | `src/modules/core/intake/signing.ts` | Pass. Test vectors in `tests/unit/intake-signing.test.ts` |
| ING-33 shared per-client limit, per-instance fallback with alert | `clientRateLimit` | Pass (alert added in P6) |
| ING-34 per-IP brake before authentication | `ipBrake` | Pass, with S-07 |
| ING-35 pause read with the key lookup | `gateway.ts` | Pass |
| ING-36 log row without body or personal data; failed log write alerts | `writeLog`; `recordEvent('intake.log')` | Pass (alert added in P6) |
| ING-37 unkeyed counter batched in memory | `countUnkeyed`, `maybeFlushUnkeyed` | Pass; counters now pruned after 90 days |
| ING-30 production keys need gateway and client reviews | `src/modules/core/intake/admin.ts` issue path (422 without both) | Pass. Review steps in `RUNBOOK.md` |

### Elsewhere in §12

| Control | Result |
|---|---|
| SEC-01 server-side authorisation on every route | Authorisation matrices generated from the route files: `core-admin.test.ts`, `fh-matrix.test.ts` (forum delete and the Health routes added in P6) |
| SEC-02 post-delete grant never implied | Forum delete (P6) needs the grant as post delete does; tested for workspace admins too |
| SEC-13 to SEC-16 sanitiser and rendering | `src/lib/text.ts`; no HTML rendering of user text (now enforced by lint, S-06) |
| SEC-18, SEC-19 exports | Unchanged; export now rate limited (S-03) |
| SEC-20 erasure | Unchanged; replayed from the ledger by the restore drill (NFR-31) |
| SEC-22 minimisation | S-01 |
| SEC-28, SEC-29 files | Private bucket, 15-minute signed URLs, metadata stripped (sharp upgraded, S-05) |
