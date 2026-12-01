// Browser-side timing budgets with Playwright (P6): `pnpm perf:browser <url>`
//   PT-04  scroll the ideas table with 5,000 loaded rows: 60 fps (p95 frame ≤ 17 ms), no long task > 50 ms,
//          ≤ 100 rows in the DOM (PERF-B06). The 5,000 rows are synthetic: the browser's list requests are answered
//          from copies of one labelled idea, so nothing is written for them and the live data size does not matter.
//   PT-10  open a 2,000-node, 2,000-edge board with a cold cache: interactive canvas ≤ 1.0 s, ≤ 2 long tasks
//          (PERF-B12, client half; `perf:p4` measures the server half).
//   PT-11  drag 30 selected cards for 3 s on that board: p95 frame ≤ 17 ms, 0 ops requests during the drag and
//          exactly 1 after it stops (PERF-B13).
//   PT-12  type in a card field on that board: INP (longest keystroke interaction) ≤ 100 ms (PERF-B14). The
//          "≤ 5 node components re-render" half needs a React profiling build and stays a manual check.
// Conditions (§13.4): Chrome with 4x CPU throttling, 40 ms added latency and 10 Mbit/s, via the DevTools protocol.
//
// Signs in with the demo button only. Creates one idea and one board named "[perf-browser] <stamp>" and deletes them
// afterwards, also after a failure. Prints PASS / FAIL per check and exits 1 on any FAIL.
import { chromium, type BrowserContext, type CDPSession, type Page } from '@playwright/test';

const base = process.argv[2]?.replace(/\/$/, '');
if (!base || !/^https?:\/\//.test(base)) { console.error('usage: pnpm perf:browser https://host'); process.exit(1); }

const LABEL = `[perf-browser] ${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
const CPU = Number(process.env.PERF_CPU_THROTTLE ?? 4);
const results: { id: string; pass: boolean | null; detail: string }[] = [];
const record = (id: string, pass: boolean | null, detail: string) => {
  results.push({ id, pass, detail });
  console.log(`${pass === null ? 'MANUAL' : pass ? 'PASS' : 'FAIL'} ${id}: ${detail}`);
};
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] : NaN; };

async function throttle(page: Page): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: (10 * 1024 * 1024) / 8, uploadThroughput: (10 * 1024 * 1024) / 8 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
  return cdp;
}

async function api<T = any>(ctx: BrowserContext, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: T }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = await ctx.request.fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers: { Origin: base!, ...(init.body !== undefined && { 'Content-Type': 'application/json' }) },
    data: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  let body: unknown = null;
  try { body = await r.json(); } catch { /* empty */ }
  return { status: r.status(), body: body as T };
}

/** Frame deltas and long tasks recorded inside the page while `during` runs. */
async function recordFrames(page: Page, during: () => Promise<void>) {
  await page.evaluate(() => {
    const w = window as unknown as { __perf: { frames: number[]; long: number[]; stop: boolean } };
    w.__perf = { frames: [], long: [], stop: false };
    new PerformanceObserver((l) => { for (const e of l.getEntries()) w.__perf.long.push(e.duration); }).observe({ type: 'longtask' });
    let last = performance.now();
    const tick = (t: number) => { w.__perf.frames.push(t - last); last = t; if (!w.__perf.stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  await during();
  return page.evaluate(() => {
    const w = window as unknown as { __perf: { frames: number[]; long: number[]; stop: boolean } };
    w.__perf.stop = true;
    return { frames: w.__perf.frames.slice(1), long: w.__perf.long };
  });
}

let ideaId: string | null = null;
let boardId: string | null = null;

async function pt04(ctx: BrowserContext) {
  const created = await api(ctx, '/api/fh/ideas', { method: 'POST', body: { title: `${LABEL} template row` } });
  if (created.status !== 201) throw new Error(`idea create failed (${created.status})`);
  ideaId = created.body.row.id;
  const template = created.body.row as Record<string, unknown>;
  const TOTAL = 5000, PAGE = 100;
  const hex = (n: number) => n.toString(16).padStart(12, '0');
  const rows = Array.from({ length: TOTAL }, (_, i) => ({ ...template, id: `0190c3a0-0000-7000-8000-${hex(i + 1)}`, number: 900000 + i, title: `${LABEL} synthetic row ${i + 1}` }));
  const page = await ctx.newPage();
  await page.route(/\/api\/fh\/ideas\?spec=/, async (route) => {
    const cursor = Number(new URL(route.request().url()).searchParams.get('cursor') ?? 0) || 0;
    await route.fulfill({ json: { rows: rows.slice(cursor, cursor + PAGE), nextCursor: cursor + PAGE < TOTAL ? String(cursor + PAGE) : null, total: TOTAL } });
  });
  await page.goto(`${base}/fh/ideas`);
  await page.getByRole('grid', { name: 'Ideas' }).waitFor();
  await page.getByText(`${LABEL} synthetic row 1`, { exact: true }).waitFor();
  // Load all 5,000 rows the way a user would: scroll to the end until nothing more arrives.
  const scroller = page.getByRole('grid', { name: 'Ideas' }).locator('xpath=..');
  for (let i = 0; i < 120; i++) {
    const done = await scroller.evaluate((el, total) => { el.scrollTop = el.scrollHeight; return el.scrollHeight >= total * 36 * 0.98; }, TOTAL);
    if (done) break;
    await page.waitForTimeout(150);
  }
  const loadedHeight = await scroller.evaluate((el) => el.scrollHeight);
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(300);
  await throttle(page);
  let maxRows = 0;
  const run = await recordFrames(page, async () => {
    maxRows = await scroller.evaluate(async (el) => {
      let most = 0;
      const step = Math.max(40, (el.scrollHeight - el.clientHeight) / 300); // about 5 s at 60 fps
      while (el.scrollTop + el.clientHeight < el.scrollHeight - 1) {
        el.scrollTop += step;
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        most = Math.max(most, el.querySelectorAll('[role="row"]').length);
      }
      return most;
    });
  });
  const p95 = pct(run.frames, 95), longest = Math.max(0, ...run.long);
  const pass = p95 <= 17 && longest <= 50 && maxRows <= 101;
  record('PT-04 scroll 5,000 loaded rows', pass,
    `p95 frame ${p95.toFixed(1)} ms over ${run.frames.length} frames (≤ 17), longest task ${longest.toFixed(0)} ms (≤ 50), at most ${maxRows - 1} data rows in the DOM (≤ 100); ${Math.round(loadedHeight / 36)} rows loaded; CPU ${CPU}x`);
  await page.close();
}

async function makeBoard(ctx: BrowserContext): Promise<string> {
  const c = await api(ctx, '/api/jb/boards', { method: 'POST', body: { name: `${LABEL} 2,000-node board` } });
  if (c.status !== 201) throw new Error(`board create failed (${c.status})`);
  const id = c.body.meta.id as string;
  let batch = 0;
  const send = async (ops: unknown[]) => {
    const r = await api(ctx, `/api/jb/boards/${id}/ops`, { method: 'POST', body: { batchId: `perf-browser-${Date.now()}-${++batch}`, clientId: 'perf-browser', protocol: 1, ops } });
    if (r.status !== 200) throw new Error(`seeding failed (${r.status}) ${JSON.stringify(r.body).slice(0, 200)}`);
  };
  const node = (i: number) => ({ type: 'node', op: 'create', id: `n${i}`, value: { kind: 'design-card', x: (i % 50) * 300, y: Math.floor(i / 50) * 200, sortKey: 'V', data: { title: `${LABEL} card ${i}` } } });
  const edge = (i: number) => ({ type: 'edge', op: 'create', id: `e${i}`, value: { source: `n${i}`, target: `n${(i + 1) % 2000}`, sortKey: 'V', data: {} } });
  for (let i = 0; i < 2000; i += 500) await send(Array.from({ length: 500 }, (_, k) => node(i + k)));
  for (let i = 0; i < 2000; i += 500) await send(Array.from({ length: 500 }, (_, k) => edge(i + k)));
  return id;
}

async function pt10to12(ctx: BrowserContext) {
  boardId = await makeBoard(ctx);
  const page = await ctx.newPage();
  const cdp = await throttle(page);
  await cdp.send('Network.clearBrowserCache');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  // Warm the server (route compile on a dev server, function instance on a host) in another tab; the browser cache
  // is then cleared and disabled, so the timed load below is cold in the browser.
  const warm = await ctx.newPage();
  await warm.goto(`${base}/jb/${boardId}`);
  await warm.locator('.react-flow__node').first().waitFor({ timeout: 60_000 });
  await warm.close();
  await cdp.send('Network.clearBrowserCache');
  await page.goto(`${base}/jb`);
  await page.addInitScript(() => {
    const w = window as unknown as { __long: number[] };
    w.__long = [];
    new PerformanceObserver((l) => { for (const e of l.getEntries()) w.__long.push(e.duration); }).observe({ type: 'longtask', buffered: true });
  });
  const t0 = Date.now();
  await page.goto(`${base}/jb/${boardId}`);
  await page.locator('.react-flow__node').first().waitFor({ timeout: 30_000 });
  await page.getByRole('toolbar', { name: 'Board tools' }).waitFor();
  const interactiveMs = Date.now() - t0;
  const long = await page.evaluate(() => (window as unknown as { __long: number[] }).__long.length);
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
  record('PT-10 2,000-node board, interactive canvas (cold cache)', interactiveMs <= 1000 && long <= 2,
    `${interactiveMs} ms from navigation to cards and toolbar on screen (≤ 1,000 ms), ${long} long tasks during the load (≤ 2); CPU ${CPU}x, 40 ms, 10 Mbit/s`);

  // PT-11: rubber-band select a 6 x 5 block of cards (30), then drag them for 3 s.
  await page.waitForTimeout(1500);
  const box = async (id: string) => (await page.locator(`.react-flow__node[data-id="${id}"]`).boundingBox())!;
  const a = await box('n0'), b = await box(`n${4 * 50 + 5}`);
  await page.mouse.move(a.x - 4, a.y - 4);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width + 2, b.y + b.height + 2, { steps: 10 });
  await page.mouse.up();
  const selected = await page.locator('.react-flow__node.selected').count();
  const ops: number[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/ops')) ops.push(Date.now()); });
  const start = await box('n52');
  const sx = start.x + start.width / 2, sy = start.y + start.height / 2;
  let dragEnd = 0;
  const run = await recordFrames(page, async () => {
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    const t = Date.now();
    let i = 0;
    while (Date.now() - t < 3000) { i += 1; await page.mouse.move(sx + (i % 60), sy + Math.floor(i / 6) % 40); }
    await page.mouse.up();
    dragEnd = Date.now();
  });
  await page.waitForTimeout(2000);
  const during = ops.filter((t) => t < dragEnd).length, after = ops.filter((t) => t >= dragEnd).length;
  const p95 = pct(run.frames, 95);
  record('PT-11 drag 30 cards for 3 s', selected >= 25 && p95 <= 17 && during === 0 && after === 1,
    `${selected} cards selected; p95 frame ${p95.toFixed(1)} ms over ${run.frames.length} frames (≤ 17); ops requests ${during} during the drag (0) and ${after} after (exactly 1)`);

  // PT-12: open a card's details and type 20 characters; the longest keystroke interaction is the INP proxy.
  await page.keyboard.press('Escape');
  const target = page.locator('.react-flow__node[data-id="n1000"]');
  await target.click();
  await page.keyboard.press('Enter'); // NFR-04: Enter opens the card's details
  const title = page.getByRole('complementary', { name: /details/ }).getByRole('textbox', { name: 'Title' });
  await title.waitFor({ timeout: 30_000 });
  await title.click();
  await page.evaluate(() => {
    const w = window as unknown as { __events: { id: number; d: number }[] };
    w.__events = [];
    new PerformanceObserver((l) => {
      for (const e of l.getEntries() as (PerformanceEntry & { interactionId?: number })[]) if (e.interactionId) w.__events.push({ id: e.interactionId, d: e.duration });
    }).observe({ type: 'event', durationThreshold: 16, buffered: false } as PerformanceObserverInit);
  });
  const typed = ' typed by perf';
  await title.pressSequentially(typed, { delay: 120 });
  await page.waitForTimeout(800);
  const events = await page.evaluate(() => (window as unknown as { __events: { id: number; d: number }[] }).__events);
  // One interaction per keystroke (keydown, input and keyup share an interactionId); INP is the longest of them.
  const byInteraction = new Map<number, number>();
  for (const e of events) byInteraction.set(e.id, Math.max(byInteraction.get(e.id) ?? 0, e.d));
  const inp = byInteraction.size ? Math.max(...byInteraction.values()) : 16;
  record('PT-12 typing in a card field (INP)', inp <= 100,
    `longest keystroke interaction ${inp.toFixed(0)} ms (≤ 100); ${byInteraction.size} of ${typed.length} keystrokes took 16 ms or more`);
  record('PT-12 node re-renders per keystroke', null, `needs a React profiling build: React DevTools Profiler on ${base}/jb/<board>, ≤ 5 node components per keystroke`);
  await page.close();
}

async function main() {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // tsx (esbuild keepNames) wraps named functions in __name(); functions sent to page.evaluate need it defined.
  await ctx.addInitScript({ content: 'window.__name = (f) => f;' });
  try {
    const demo = await ctx.request.post(`${base}/api/auth/demo`, { headers: { Origin: base! } });
    if (demo.status() !== 200) throw new Error(`demo sign-in failed (${demo.status()}); is DEMO_MODE=1?`);
    await pt04(ctx).catch((e) => record('PT-04 scroll 5,000 loaded rows', false, `error: ${String(e).split('\n')[0]}`));
    await pt10to12(ctx).catch((e) => record('PT-10 to PT-12 board checks', false, `error: ${String(e).split('\n')[0]}`));
  } finally {
    if (ideaId) await api(ctx, '/api/fh/ideas/delete', { method: 'POST', body: { ids: [ideaId] } }).catch(() => null);
    if (boardId) await api(ctx, `/api/jb/boards/${boardId}`, { method: 'DELETE' }).catch(() => null);
    console.log(`cleaned up: ${ideaId ? 1 : 0} idea, ${boardId ? 1 : 0} board labelled ${LABEL}`);
    await browser.close();
  }
  const failed = results.filter((r) => r.pass === false).length;
  console.log(`\n${results.filter((r) => r.pass).length} passed, ${failed} failed, ${results.filter((r) => r.pass === null).length} manual`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
