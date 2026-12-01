// SEC-17 / SEC-12 response headers as the browser receives them, and no Content-Security-Policy violations while the
// main pages load (P6 security review, finding S-02).
import { expect, test } from '@playwright/test';
import { api, LABEL, signInDemo } from './helpers';

test('site-wide security headers; share pages and the share API send no-referrer', async ({ page }) => {
  const home = await page.goto('/');
  const h = home!.headers();
  expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(h['content-security-policy']).toContain("object-src 'none'");
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(h['strict-transport-security']).toMatch(/max-age=31536000/);
  expect(h['referrer-policy']).toBe('strict-origin-when-cross-origin');
  expect(h['permissions-policy']).toContain('camera=()');
  expect(h['x-powered-by']).toBeUndefined();
  const share = await page.request.get(`/api/share/${'A'.repeat(43)}/fh/forum`);
  expect(share.status()).toBe(404);
  expect(share.headers()['referrer-policy']).toBe('no-referrer');
  expect(share.headers()['cache-control']).toBe('no-store');
  const sharePage = await page.request.get(`/f/${'A'.repeat(43)}`);
  expect(sharePage.headers()['referrer-policy']).toBe('no-referrer');
  expect(sharePage.headers()['x-robots-tag']).toBe('noindex, nofollow');
});

test('no Content-Security-Policy violations on the main pages', async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const violations: string[] = [];
  page.on('console', (m) => { if (/Content.Security.Policy|Refused to (load|execute|connect|apply)/i.test(m.text())) violations.push(m.text()); });
  await page.goto('/');
  await signInDemo(page);
  const board = await api(page, '/api/jb/boards', { method: 'POST', body: { name: `${LABEL} csp board` } });
  for (const path of ['/fh/ideas', '/fh/ideas/roadmap', '/fh/forums', '/fh/reporting', '/jb', `/jb/${board.body.meta.id}`]) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
  }
  await api(page, `/api/jb/boards/${board.body.meta.id}`, { method: 'DELETE' });
  expect(violations).toEqual([]);
  await ctx.close();
});
