// NFR-07: axe-core on every main page, light and dark, zero serious or critical violations; the forum also at 360 px.
import { expect, test, type Page } from '@playwright/test';
import { api, deleteLabelledIdeas, expectAccessible, LABEL, signInDemo, signInOwner } from './helpers';

let page: Page;
let ideaId = '', boardId = '', forumId = '', forumLinkId = '', forumToken = '', boardLinkId = '', boardToken = '';

test.beforeAll(async ({ browser }) => {
  page = await (await browser.newContext()).newPage();
  await page.goto('/');
  await signInDemo(page);
  const idea = await api(page, '/api/fh/ideas', { method: 'POST', body: { title: `${LABEL} accessibility idea`, description: 'Checked by axe.' } });
  expect(idea.status).toBe(201);
  ideaId = idea.body.row.id;
  const board = await api(page, '/api/jb/boards', { method: 'POST', body: { name: `${LABEL} accessibility board` } });
  expect(board.status).toBe(201);
  boardId = board.body.meta.id;
  const ops = await api(page, `/api/jb/boards/${boardId}/ops`, { method: 'POST', body: { batchId: `e2e-${Date.now()}`, clientId: 'e2e-client', protocol: 1, ops: [
    { type: 'node', op: 'create', id: 'a1', value: { kind: 'design-card', x: 0, y: 0, sortKey: 'V', data: { title: 'Sign up' } } },
    { type: 'node', op: 'create', id: 'a2', value: { kind: 'design-card', x: 320, y: 0, sortKey: 'W', data: { title: 'Pay' } } },
    { type: 'edge', op: 'create', id: 'e1', value: { source: 'a1', target: 'a2', sortKey: 'V', data: {} } },
  ] } });
  expect(ops.status, JSON.stringify(ops.body)).toBe(200);
  const forum = await api(page, '/api/fh/forums', { method: 'POST', body: { name: `${LABEL} accessibility forum`, prompt: 'What would help?' } });
  expect(forum.status).toBe(201);
  forumId = forum.body.forum.id;
  const fl = await api(page, '/api/core/share-links', { method: 'POST', body: { module: 'fh', targetKind: 'forum', targetId: forumId, capabilities: ['VIEW', 'SUBMIT', 'VOTE'] } });
  forumLinkId = fl.body.link.id; forumToken = String(fl.body.url).split('/').pop()!;
  // Data that exercises more of each page: a roadmap bar, and forum posts in an open and a closed status.
  await api(page, `/api/fh/ideas/${ideaId}/status`, { method: 'PUT', body: { status: 'IDEA_PLANNED' } });
  const today = new Date();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  await api(page, `/api/fh/ideas/${ideaId}/dates`, { method: 'PUT', body: { startDate: iso(today), dueDate: iso(new Date(today.getTime() + 20 * 86_400_000)) } });
  for (const [title, status] of [['open post', null], ['closed post', 'IDEA_CLOSED']] as const) {
    const posted = await page.request.post(`/api/share/${forumToken}/fh/posts`, {
      headers: { Origin: new URL(page.url()).origin }, multipart: { title: `${LABEL} ${title}`, details: 'A visitor post.', displayName: `${LABEL} visitor` } });
    expect(posted.status()).toBe(201);
    if (status) {
      const found = await api<{ ids: string[] }>(page, '/api/fh/ideas/ids', { method: 'POST', body: { viewSpec: { view: 'all', search: `${LABEL} ${title}` } } });
      for (const id of found.body.ids) await api(page, `/api/fh/ideas/${id}/status`, { method: 'PUT', body: { status } });
    }
  }
  const bl = await api(page, '/api/core/share-links', { method: 'POST', body: { module: 'jb', targetKind: 'board', targetId: boardId, capabilities: ['VIEW'] } });
  expect(bl.status).toBe(201);
  boardLinkId = bl.body.link.id; boardToken = String(bl.body.url).split('/').pop()!;
});

test.afterAll(async () => {
  const people = await api<{ people?: { id: string; name: string }[] }>(page, `/api/fh/people?full=1&q=${encodeURIComponent(LABEL)}`);
  const visitors = (people.body.people ?? []).filter((p) => p.name === `${LABEL} visitor`).map((p) => p.id);
  if (visitors.length) await api(page, '/api/fh/people/erase', { method: 'POST', body: { ids: visitors, confirm: 'ERASE' } });
  await deleteLabelledIdeas(page);
  if (boardLinkId) await api(page, `/api/core/share-links/${boardLinkId}/revoke`, { method: 'POST' });
  if (forumLinkId) await api(page, `/api/core/share-links/${forumLinkId}/revoke`, { method: 'POST' });
  if (forumId) {
    await api(page, `/api/fh/forums/${forumId}`, { method: 'PATCH', body: { archived: true } });
    await api(page, `/api/fh/forums/${forumId}`, { method: 'DELETE' }); // only with the post-delete grant
  }
  if (boardId) await api(page, `/api/jb/boards/${boardId}`, { method: 'DELETE' });
  await page.context().close();
});

test('sign-in page', async ({ browser }) => {
  const anon = await (await browser.newContext()).newPage();
  await anon.goto('/');
  await expect(anon.getByRole('heading', { name: 'Product Evaluation Tool' })).toBeVisible();
  await expectAccessible(anon, 'sign-in');
  await anon.context().close();
});

for (const view of ['', '/triage', '/backlog', '/roadmap', '/board']) {
  test(`ideas view ${view || '/ (All)'}`, async () => {
    await page.goto(`/fh/ideas${view}`);
    await expect(page.getByRole('navigation', { name: 'Idea views' })).toBeVisible();
    // The idea is Planned with dates, so it shows in All, Roadmap (as a bar) and Board.
    if (['', '/roadmap', '/board'].includes(view)) await expect(page.getByText(`${LABEL} accessibility idea`).first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expectAccessible(page, `/fh/ideas${view}`);
  });
}

test('idea panel open', async () => {
  await page.goto(`/fh/ideas?idea=${ideaId}`);
  const panel = page.getByRole('complementary', { name: 'Idea' });
  await expect(panel.getByRole('heading', { name: `${LABEL} accessibility idea` })).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expectAccessible(page, 'idea panel');
});

test('forum administration with posts and links open', async () => {
  await page.goto('/fh/forums');
  const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: `${LABEL} accessibility forum` }) });
  await card.getByRole('button', { name: 'Posts' }).click();
  await expect(page.getByRole('heading', { name: `${LABEL} open post` })).toBeVisible();
  await card.getByRole('button', { name: /Share links/ }).click();
  await page.waitForLoadState('networkidle');
  await expectAccessible(page, 'forum administration, posts and links open');
});

test('new idea dialog and bulk bar', async () => {
  await page.goto('/fh/ideas');
  await page.getByRole('searchbox', { name: 'Search titles' }).fill(LABEL);
  await page.getByRole('checkbox', { name: new RegExp(`accessibility idea`) }).first().check();
  await expect(page.getByRole('region', { name: 'Bulk actions' })).toBeVisible();
  await expectAccessible(page, 'bulk bar');
  await page.getByRole('button', { name: 'New idea' }).click();
  await expect(page.getByRole('dialog', { name: 'New idea' })).toBeVisible();
  await expectAccessible(page, 'new idea dialog');
});

for (const path of ['/fh/people', '/fh/reporting', '/fh/forums', '/jb']) {
  test(`page ${path}`, async () => {
    await page.goto(path);
    await expect(page.locator('h1').first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expectAccessible(page, path);
  });
}

test('a board', async () => {
  await page.goto(`/jb/${boardId}`);
  await expect(page.getByRole('toolbar', { name: 'Board tools' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expectAccessible(page, 'board');
});

test('public forum /f/<token>, desktop and 360 px with no horizontal scroll', async ({ browser }) => {
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(`/f/${forumToken}`);
  await expect(visitor.getByRole('heading', { name: `${LABEL} accessibility forum` })).toBeVisible();
  await visitor.waitForLoadState('networkidle');
  await expect(visitor.getByRole('heading', { name: `${LABEL} closed post` })).toBeVisible();
  await expectAccessible(visitor, 'public forum');
  await visitor.setViewportSize({ width: 360, height: 780 });
  await visitor.reload();
  await expect(visitor.getByRole('heading', { name: `${LABEL} accessibility forum` })).toBeVisible();
  await visitor.waitForLoadState('networkidle');
  expect(await visitor.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no horizontal scroll at 360 px').toBe(true);
  await expectAccessible(visitor, 'public forum at 360 px');
  await visitor.context().close();
});

test('board share /b/<token>', async ({ browser }) => {
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(`/b/${boardToken}`);
  await expect(visitor.getByText('Sign up').first()).toBeVisible();
  await visitor.waitForLoadState('networkidle');
  await expectAccessible(visitor, 'board share');
  await visitor.context().close();
});

test('admin console, every tab', async ({ browser }) => {
  const ctx = await browser.newContext();
  await signInOwner(ctx);
  const admin = await ctx.newPage();
  await admin.goto('/admin');
  await expect(admin.getByRole('heading', { name: 'Workspace admin' })).toBeVisible();
  for (const tab of ['Users', 'Intake', 'Settings', 'Audit log', 'Jobs', 'Health']) {
    await admin.getByRole('tab', { name: tab }).click();
    await admin.waitForLoadState('networkidle');
    await expectAccessible(admin, `admin ${tab}`);
  }
  await ctx.close();
});
