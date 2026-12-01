// Shared E2E helpers: sign-in, labelled test data, API calls through the page's own cookies, and the axe check.
import AxeBuilder from '@axe-core/playwright';
import { expect, type BrowserContext, type Page, test } from '@playwright/test';
import { sealData } from 'iron-session';
import { E2E_APP_SECRET } from './env';
import { DEV_OWNER_ID } from '../db/seed';

export const external = Boolean(process.env.E2E_BASE_URL);
/** Everything a run creates carries this label, so it is easy to find and remove (and harmless on a live site). */
export const LABEL = `[e2e ${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')} ${Math.random().toString(36).slice(2, 6)}]`;

export async function signInDemo(page: Page) {
  const r = await page.request.post('/api/auth/demo', { headers: { Origin: new URL(page.url() === 'about:blank' ? baseURL() : page.url()).origin } });
  expect(r.status(), 'demo sign-in (DEMO_MODE=1)').toBe(200);
}

export const baseURL = () => test.info().project.use.baseURL!;

/**
 * Local PGlite mode only: signs in as the seeded owner (workspace admin with the post-delete grant) by sealing a
 * session cookie with the E2E server's own secret. Against a live URL the caller skips instead.
 */
export async function signInOwner(context: BrowserContext) {
  test.skip(external, 'admin-only step: skipped against E2E_BASE_URL (the demo account is never a workspace admin)');
  const now = Date.now();
  const value = await sealData({ userId: DEV_OWNER_ID, sessionId: crypto.randomUUID(), sessionEpoch: 0, issuedAt: now, seenAt: now },
    { password: E2E_APP_SECRET, ttl: 7 * 24 * 3600 });
  const url = new URL(baseURL());
  await context.addCookies([{ name: 'pet_session', value, domain: url.hostname, path: '/', httpOnly: true, sameSite: 'Lax' }]);
}

/** JSON API call with the page's cookies and a same-origin Origin header (SEC-04). */
export async function api<T = any>(page: Page, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: T }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = await page.request.fetch(path, {
    method: init.method ?? 'GET',
    headers: { Origin: new URL(baseURL()).origin, ...(init.body !== undefined && { 'Content-Type': 'application/json' }) },
    data: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  let body: unknown = null;
  try { body = await r.json(); } catch { /* not JSON */ }
  return { status: r.status(), body: body as T };
}

/** NFR-07: zero serious or critical axe violations (WCAG 2.0 to 2.2 A and AA rules) in the given colour scheme. */
export async function expectAccessible(page: Page, name: string, opts: { exclude?: string[] } = {}) {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    let builder = new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .exclude('nextjs-portal'); // the Next.js dev overlay, not the app
    for (const e of opts.exclude ?? []) builder = builder.exclude(e);
    const result = await builder.analyze();
    const bad = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    const detail = bad.map((v) => `${v.impact} ${v.id}: ${v.help}\n${v.nodes.slice(0, 5).map((n) => `    ${n.target.join(' ')}  ${n.failureSummary?.split('\n').slice(1, 3).join(' ') ?? ''}`).join('\n')}`).join('\n');
    expect(bad, `${name} (${scheme}): serious or critical axe violations\n${detail}`).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: null });
}

/** Removes ideas carrying this run's label (demo or owner session). */
export async function deleteLabelledIdeas(page: Page) {
  const found = await api<{ ids?: string[] }>(page, '/api/fh/ideas/ids', { method: 'POST', body: { viewSpec: { view: 'all', search: LABEL } } });
  const ids = found.body?.ids ?? [];
  if (ids.length) await api(page, '/api/fh/ideas/delete', { method: 'POST', body: { ids } });
}
