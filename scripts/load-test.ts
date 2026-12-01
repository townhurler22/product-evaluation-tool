// P6 load test at three times expected peak (DECISIONS P6): `pnpm load:test <url>`
//
// Expected peak for this demo: 10 concurrent staff users and 30 concurrent forum visitors. This runs 3x that:
// 30 staff and 90 visitor virtual users, each looping "act, then think for 0.5 to 2 s", for LOAD_DURATION_S
// (default 120 s) after a 20 s ramp. Plain Node fetch; no load tool dependency.
//
//   Staff mix (demo sign-in only): ideas list, idea summary, lookups, boards list, board content, /api/me (reads);
//   create an idea, rename it, add a card to a board (writes, about 1 in 5 actions).
//   Visitor mix (through a forum share link the run creates): forum, posts in each sort, roadmap (reads); a vote now
//   and then, and a handful of posts. All visitors share this machine's IP, so the per-IP write limits (SEC-27:
//   120 votes and 30 posts per hour) cap visitor writes; 429 answers are counted separately and are not failures.
//   The share read brake (SEC-07: 240 reads per minute per IP per instance) also caps visitor reads from one
//   machine, so for the full 90-visitor read load run LOAD_STAFF=0 LOAD_VISITORS=30 from three machines at once.
//
// Everything it writes is labelled "[load] <stamp>" and removed afterwards, also after a failure or Ctrl+C: ideas,
// the board, the forum's visitors (erased), the share link (revoked) and the forum (archived, then deleted when the
// demo account holds the post-delete grant; otherwise the archived forum and its posts are reported as left over).
// It aborts early if more than 5% of answers are 5xx (after 200 requests).
//
// Pass criteria printed at the end: 5xx rate ≤ 1% (ARC-42), no request over 5 s, and every read endpoint's p95
// within its server budget plus 250 ms of network allowance.
//
// Running it against a live deployment needs LOAD_TEST_CONFIRM=yes, so it is never started by accident.
export {};

const base = process.argv[2]?.replace(/\/$/, '');
if (!base || !/^https?:\/\//.test(base)) { console.error('usage: pnpm load:test https://host'); process.exit(1); }
const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base);
if (!local && process.env.LOAD_TEST_CONFIRM !== 'yes') {
  console.error('This sends sustained traffic at 3x expected peak. Set LOAD_TEST_CONFIRM=yes to run it against a deployment.');
  process.exit(1);
}

const STAFF = Number(process.env.LOAD_STAFF ?? 30);
const VISITORS = Number(process.env.LOAD_VISITORS ?? 90);
const DURATION_S = Number(process.env.LOAD_DURATION_S ?? 120);
const RAMP_S = Math.min(20, DURATION_S / 2);
const ABORT_5XX = 0.05;
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const LABEL = `[load] ${stamp}`;

// Server-side p95 budgets for the reads (§4.12); a 250 ms allowance covers the client-observed network time.
const READ_BUDGET_MS: Record<string, number> = {
  'GET ideas': 150, 'GET idea': 80, 'GET lookups': 150, 'GET boards': 150, 'GET board content': 300, 'GET me': 15,
  'GET forum': 300, 'GET posts': 300, 'GET roadmap': 300,
};
const NETWORK_MS = 250;

interface Stat { ms: number[]; status: Map<number, number> }
const stats = new Map<string, Stat>();
let total = 0, fives = 0, aborted = '';
const stopAt = { t: 0 };

function note(name: string, status: number, ms: number) {
  let s = stats.get(name);
  if (!s) { s = { ms: [], status: new Map() }; stats.set(name, s); }
  s.ms.push(ms);
  s.status.set(status, (s.status.get(status) ?? 0) + 1);
  total += 1;
  if (status >= 500 || status === 0) fives += 1;
  if (!aborted && total >= 200 && fives / total > ABORT_5XX) {
    aborted = `5xx rate ${(100 * fives / total).toFixed(1)}% after ${total} requests (limit 5%)`;
    stopAt.t = 0;
  }
}

async function req(name: string, path: string, init: { method?: string; body?: unknown; form?: FormData; cookie?: string } = {}) {
  const t = performance.now();
  try {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: { Origin: base!, ...(init.cookie && { cookie: init.cookie }), ...(init.body !== undefined && { 'Content-Type': 'application/json' }) },
      body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    note(name, res.status, performance.now() - t);
    let body: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body, setCookie: res.headers.get('set-cookie') };
  } catch {
    note(name, 0, performance.now() - t);
    return { status: 0, body: null, setCookie: null };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const think = () => sleep(500 + Math.random() * 1500);
const pick = <T,>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
const running = () => Date.now() < stopAt.t;

// ── fixtures created for the run, removed in cleanup() ───────────────────────────────────────────────────────
const staffCookies: string[] = [];
let canDeletePosts = false;
let forumId: string | null = null, linkId: string | null = null, token = '';
let boardId: string | null = null;
const ideaIds: string[] = [];
const postIds: string[] = [];
let cardN = 0;

async function setup() {
  // Demo sign-in is limited to 30 per hour per IP; 5 sessions are shared by the staff users (same demo user).
  for (let i = 0; i < 5; i++) {
    const r = await req('POST demo sign-in', '/api/auth/demo', { method: 'POST' });
    const c = r.setCookie?.split(';')[0];
    if (!c) throw new Error(`demo sign-in failed (${r.status}); is DEMO_MODE=1?`);
    staffCookies.push(c);
  }
  const cookie = staffCookies[0];
  const me = await req('GET me', '/api/me', { cookie });
  if (!me.body?.isFeedbackAdmin) throw new Error('the demo account must be a feedback admin to create the forum this test uses');
  canDeletePosts = Boolean(me.body.canDeletePosts);
  const b = await req('POST board', '/api/jb/boards', { method: 'POST', cookie, body: { name: `${LABEL} board` } });
  if (b.status !== 201) throw new Error(`board create failed (${b.status})`);
  boardId = b.body.meta.id;
  for (let i = 0; i < 5; i++) {
    const c = await req('POST idea', '/api/fh/ideas', { method: 'POST', cookie, body: { title: `${LABEL} seed idea ${i + 1}` } });
    if (c.status === 201) ideaIds.push(c.body.row.id);
  }
  const f = await req('POST forum', '/api/fh/forums', { method: 'POST', cookie, body: { name: `${LABEL} forum`, prompt: 'Load test. Safe to ignore.' } });
  if (f.status !== 201) throw new Error(`forum create failed (${f.status})`);
  forumId = f.body.forum.id;
  const l = await req('POST share link', '/api/core/share-links', { method: 'POST', cookie, body: { module: 'fh', targetKind: 'forum', targetId: forumId, capabilities: ['VIEW', 'SUBMIT', 'VOTE'] } });
  if (l.status !== 201) throw new Error(`share link create failed (${l.status})`);
  linkId = l.body.link.id;
  token = String(l.body.url).split('/').pop()!;
  for (let i = 0; i < 5; i++) await visitorPost(undefined, i);
}

async function visitorPost(cookie: string | undefined, i: number): Promise<string | undefined> {
  const f = new FormData();
  f.set('title', `${LABEL} visitor post ${i + 1} ${Math.random().toString(36).slice(2, 7)}`);
  f.set('details', 'Synthetic post for a load test. It is removed afterwards.');
  f.set('displayName', `${LABEL} visitor`);
  const r = await req('POST forum post', `/api/share/${token}/fh/posts`, { method: 'POST', form: f, cookie });
  if (r.status === 201) postIds.push(r.body.post.id);
  return r.setCookie?.split(';')[0] ?? cookie;
}

async function staffUser(n: number) {
  const cookie = staffCookies[n % staffCookies.length];
  const spec = encodeURIComponent(JSON.stringify({}));
  while (running()) {
    const roll = Math.random();
    if (roll < 0.25) await req('GET ideas', `/api/fh/ideas?spec=${spec}`, { cookie });
    else if (roll < 0.4 && ideaIds.length) await req('GET idea', `/api/fh/ideas/${pick(ideaIds)}`, { cookie });
    else if (roll < 0.5) await req('GET lookups', '/api/fh/lookups', { cookie });
    else if (roll < 0.6) await req('GET boards', '/api/jb/boards', { cookie });
    else if (roll < 0.7 && boardId) await req('GET board content', `/api/jb/boards/${boardId}/content`, { cookie });
    else if (roll < 0.8) await req('GET me', '/api/me', { cookie });
    else if (roll < 0.87) {
      const r = await req('POST idea', '/api/fh/ideas', { method: 'POST', cookie, body: { title: `${LABEL} idea ${n}-${Date.now()}` } });
      if (r.status === 201) ideaIds.push(r.body.row.id);
    } else if (roll < 0.93 && ideaIds.length) {
      await req('PATCH idea', `/api/fh/ideas/${pick(ideaIds)}`, { method: 'PATCH', cookie, body: { title: `${LABEL} renamed ${Date.now()}` } });
    } else if (boardId) {
      const id = `load${++cardN}`;
      await req('POST board ops', `/api/jb/boards/${boardId}/ops`, { method: 'POST', cookie, body: {
        batchId: `load-${stamp}-${n}-${cardN}`, clientId: `load-${n}`, protocol: 1,
        ops: [{ type: 'node', op: 'create', id, value: { kind: 'design-card', x: (cardN % 40) * 300, y: Math.floor(cardN / 40) * 200, sortKey: 'V', data: { title: `${LABEL} card ${cardN}` } } }],
      } });
    }
    await think();
  }
}

async function visitor(n: number) {
  let cookie: string | undefined;
  const share = `/api/share/${token}/fh`;
  const sorts = ['trending', 'top', 'new', 'complete'];
  while (running()) {
    const roll = Math.random();
    if (roll < 0.3) await req('GET forum', `${share}/forum`, { cookie });
    else if (roll < 0.8) await req('GET posts', `${share}/forum/posts?sort=${pick(sorts)}&now=${Date.now()}`, { cookie });
    else if (roll < 0.93) await req('GET roadmap', `${share}/forum/roadmap`, { cookie });
    else if (roll < 0.995 && postIds.length) {
      const r = await req('POST vote', `${share}/posts/${pick(postIds)}/vote`, { method: 'POST', cookie });
      cookie = r.setCookie?.split(';')[0] ?? cookie;
    } else cookie = await visitorPost(cookie, n);
    await think();
  }
}

async function cleanup() {
  const cookie = staffCookies[0];
  if (!cookie) return;
  const left: string[] = [];
  try {
    const people = await req('cleanup', `/api/fh/people?full=1&q=${encodeURIComponent(LABEL)}`, { cookie });
    const ids = ((people.body?.people ?? []) as { id: string; name: string }[]).filter((p) => p.name === `${LABEL} visitor`).map((p) => p.id);
    for (let i = 0; i < ids.length; i += 100) await req('cleanup', '/api/fh/people/erase', { method: 'POST', cookie, body: { ids: ids.slice(i, i + 100), confirm: 'ERASE' } });
    // Every idea with the label, including those the forum posts created.
    const found = await req('cleanup', '/api/fh/ideas/ids', { method: 'POST', cookie, body: { viewSpec: { view: 'all', search: LABEL } } });
    const all: string[] = found.body?.ids ?? [];
    for (let i = 0; i < all.length; i += 200) await req('cleanup', '/api/fh/ideas/delete', { method: 'POST', cookie, body: { ids: all.slice(i, i + 200) } });
    if (boardId) await req('cleanup', `/api/jb/boards/${boardId}`, { method: 'DELETE', cookie });
    if (linkId) await req('cleanup', `/api/core/share-links/${linkId}/revoke`, { method: 'POST', cookie });
    if (forumId) {
      await req('cleanup', `/api/fh/forums/${forumId}`, { method: 'PATCH', cookie, body: { archived: true } });
      if (canDeletePosts) {
        const d = await req('cleanup', `/api/fh/forums/${forumId}`, { method: 'DELETE', cookie });
        if (d.status !== 200) left.push(`the archived forum (delete answered ${d.status})`);
      } else left.push(`the archived forum "${LABEL} forum" and its ${postIds.length} posts (the demo account has no post-delete grant)`);
    }
    console.log(`\ncleaned up: ${ids.length} visitors erased, ${all.length} ideas deleted, board deleted${left.length ? `; left in place: ${left.join(', ')}` : ''}`);
  } catch (e) {
    console.error(`cleanup incomplete: ${String(e)}`);
  }
}

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] ?? 0; };

function report(): boolean {
  console.log(`\n${'endpoint'.padEnd(20)} ${'n'.padStart(6)} ${'p50'.padStart(7)} ${'p95'.padStart(7)} ${'max'.padStart(7)}  statuses`);
  let ok = true;
  const problems: string[] = [];
  for (const [name, s] of [...stats].filter(([n]) => n !== 'cleanup').sort()) {
    const statuses = [...s.status].sort().map(([k, v]) => `${k || 'net'}:${v}`).join(' ');
    console.log(`${name.padEnd(20)} ${String(s.ms.length).padStart(6)} ${pct(s.ms, 50).toFixed(0).padStart(6)}ms ${pct(s.ms, 95).toFixed(0).padStart(6)}ms ${Math.max(...s.ms).toFixed(0).padStart(6)}ms  ${statuses}`);
    const budget = READ_BUDGET_MS[name];
    if (budget !== undefined && s.ms.length >= 20 && pct(s.ms, 95) > budget + NETWORK_MS) problems.push(`${name} p95 ${pct(s.ms, 95).toFixed(0)} ms > ${budget} + ${NETWORK_MS} ms`);
    if (Math.max(...s.ms) > 5000) problems.push(`${name} max ${Math.max(...s.ms).toFixed(0)} ms > 5 s`);
  }
  const counted = [...stats].filter(([n]) => n !== 'cleanup').reduce((n, [, s]) => n + s.ms.length, 0);
  const limited = [...stats].reduce((n, [, s]) => n + (s.status.get(429) ?? 0), 0);
  const rate = counted ? fives / counted : 0;
  if (rate > 0.01) problems.push(`5xx rate ${(100 * rate).toFixed(2)}% > 1%`);
  if (aborted) problems.push(`aborted: ${aborted}`);
  ok = problems.length === 0;
  console.log(`\n${counted} requests in ${DURATION_S} s with ${STAFF} staff and ${VISITORS} visitor users (3x the expected peak of ${STAFF / 3} and ${VISITORS / 3});`
    + ` ${(100 * rate).toFixed(2)}% 5xx; ${limited} rate-limited (429, expected for visitor writes from one IP)`);
  console.log(ok ? 'PASS load test' : `FAIL load test: ${problems.join('; ')}`);
  return ok;
}

let cleaned = false;
async function finish(code: number) {
  if (!cleaned) { cleaned = true; await cleanup(); }
  process.exit(code);
}
process.on('SIGINT', () => { console.log('\ninterrupted; cleaning up…'); stopAt.t = 0; void finish(1); });

async function main() {
  await setup();
  console.log(`load test on ${base}: ${STAFF} staff + ${VISITORS} visitors, ${RAMP_S} s ramp, ${DURATION_S} s steady; data labelled "${LABEL}"`);
  stopAt.t = Date.now() + (RAMP_S + DURATION_S) * 1000;
  const users: Promise<void>[] = [];
  const n = STAFF + VISITORS;
  let staffStarted = 0;
  for (let i = 0; i < n; i++) {
    await sleep((RAMP_S * 1000) / n);
    if (!running()) break;
    // Interleave so both populations ramp together.
    if (staffStarted < STAFF && staffStarted / (i + 1) < STAFF / n) users.push(staffUser(staffStarted++));
    else users.push(visitor(i - staffStarted));
  }
  await Promise.all(users);
  const ok = report();
  await finish(ok ? 0 : 1);
}

main().catch(async (e) => { console.error(String(e)); report(); await finish(1); });
