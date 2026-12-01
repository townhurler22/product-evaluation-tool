// NFR-17 end-to-end journeys through the browser, API and database: create an idea and change its status from the
// panel; a bulk action; create a board, add a card, reload and see it kept; publish to the forum and vote as a
// visitor; revoke a share link and see the uniform 404. Every record is labelled and removed afterwards.
import { expect, test, type Page } from '@playwright/test';
import { api, deleteLabelledIdeas, external, LABEL, signInDemo } from './helpers';

let page: Page;
const boards: string[] = [];
const forums: string[] = [];
const links: string[] = [];
const esc = (s: string) => s.replace(/[[\]().*+?^$|\\]/g, '\\$&');

test.beforeAll(async ({ browser }) => {
  page = await (await browser.newContext()).newPage();
  await page.goto('/');
  await signInDemo(page);
});

test.afterAll(async () => {
  for (const l of links) await api(page, `/api/core/share-links/${l}/revoke`, { method: 'POST' });
  const people = await api<{ people?: { id: string; name: string }[] }>(page, `/api/fh/people?full=1&q=${encodeURIComponent(LABEL)}`);
  const visitors = (people.body.people ?? []).filter((p) => p.name.startsWith(LABEL)).map((p) => p.id);
  if (visitors.length) await api(page, '/api/fh/people/erase', { method: 'POST', body: { ids: visitors, confirm: 'ERASE' } });
  await deleteLabelledIdeas(page);
  for (const f of forums) {
    await api(page, `/api/fh/forums/${f}`, { method: 'PATCH', body: { archived: true } });
    await api(page, `/api/fh/forums/${f}`, { method: 'DELETE' }); // only with the post-delete grant
  }
  for (const b of boards) await api(page, `/api/jb/boards/${b}`, { method: 'DELETE' });
  await page.context().close();
});

test('NFR-17 (1): create an idea, the panel opens at once, change its status there', async () => {
  await page.goto('/fh/ideas');
  await page.getByRole('button', { name: 'New idea' }).click();
  const dialog = page.getByRole('dialog', { name: 'New idea' });
  const title = `${LABEL} journey idea`;
  await dialog.getByLabel('Title').fill(title);
  await dialog.getByRole('button', { name: 'Create idea' }).click();
  const panel = page.getByRole('complementary', { name: 'Idea' });
  await expect(panel.getByRole('heading', { name: title })).toBeVisible();
  await panel.getByRole('combobox', { name: 'Status' }).selectOption({ label: 'Backlog' });
  await expect(panel.getByRole('combobox', { name: 'Status' })).toHaveValue('IDEA_BACKLOG');
  // Stored on the server, not only on screen.
  const ids = await api<{ ids: string[] }>(page, '/api/fh/ideas/ids', { method: 'POST', body: { viewSpec: { view: 'all', search: title } } });
  expect(ids.body.ids).toHaveLength(1);
  await expect.poll(async () => (await api(page, `/api/fh/ideas?ids=${ids.body.ids[0]}`)).body.rows[0].status).toBe('BACKLOG');
});

test('NFR-17 (2): a bulk action sets the status of the selected ideas', async () => {
  const ids: string[] = [];
  for (const n of [1, 2]) {
    const r = await api(page, '/api/fh/ideas', { method: 'POST', body: { title: `${LABEL} bulk ${n}` } });
    ids.push(r.body.row.id);
  }
  await page.goto('/fh/ideas');
  await page.getByRole('searchbox', { name: 'Search titles' }).fill(`${LABEL} bulk`);
  await expect(page.getByRole('checkbox', { name: /^Select #/ })).toHaveCount(2); // the search has applied
  for (const n of [1, 2]) await page.getByRole('checkbox', { name: new RegExp(`bulk ${n}$`) }).check();
  const bar = page.getByRole('region', { name: 'Bulk actions' });
  await bar.getByRole('button', { name: 'Set status…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Set status on 2 ideas' });
  await dialog.getByRole('combobox', { name: 'Status' }).selectOption({ label: 'Under review' });
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect.poll(async () => (await api(page, `/api/fh/ideas?ids=${ids.join(',')}`)).body.rows.map((r: { status: string }) => r.status))
    .toEqual(['UNDER_REVIEW', 'UNDER_REVIEW']);
});

test('NFR-17 (3): create a board, add a card, reload: the card is still there', async () => {
  await page.goto('/jb');
  const name = `${LABEL} journey board`;
  await page.getByLabel('Board name').fill(name);
  await page.getByRole('button', { name: 'Create board' }).click();
  await page.waitForURL(/\/jb\/[0-9a-f-]{36}$/);
  const boardId = page.url().split('/').pop()!;
  boards.push(boardId);
  await page.getByRole('toolbar', { name: 'Board tools' }).getByRole('button', { name: 'Add design card' }).click();
  // Saved through the op outbox: wait until the server has the card.
  await expect.poll(async () => (await api(page, `/api/jb/boards/${boardId}/content`)).body.content?.nodes?.length ?? 0, { timeout: 15_000 }).toBe(1);
  await page.reload();
  await expect(page.getByRole('toolbar', { name: 'Board tools' })).toBeVisible();
  await expect(page.locator('.react-flow__node')).toHaveCount(1);
});

test('NFR-17 (4): publish an idea to the forum; a visitor votes on the public forum', async ({ browser }) => {
  test.skip(external, 'publishing goes to the main forum, which on a live site is the real one: skipped against E2E_BASE_URL');
  const forum = await api(page, '/api/fh/forums', { method: 'POST', body: { name: `${LABEL} main forum` } });
  forums.push(forum.body.forum.id);
  expect((await api(page, `/api/fh/forums/${forum.body.forum.id}`, { method: 'PATCH', body: { main: true } })).status).toBe(200);
  const title = `${LABEL} publish me`;
  await api(page, '/api/fh/ideas', { method: 'POST', body: { title } });
  await page.goto('/fh/ideas');
  await page.getByRole('searchbox', { name: 'Search titles' }).fill(title);
  await expect(page.getByRole('checkbox', { name: /^Select #/ })).toHaveCount(1);
  await page.getByRole('checkbox', { name: /publish me$/ }).check();
  await page.getByRole('region', { name: 'Bulk actions' }).getByRole('button', { name: 'Publish to forum…' }).click();
  const dialog = page.getByRole('dialog', { name: `Publish to ${LABEL} main forum` });
  await dialog.getByRole('button', { name: 'Publish 1' }).click();
  await expect(page.getByText(/Published 1 to/)).toBeVisible();

  const link = await api(page, '/api/core/share-links', { method: 'POST', body: { module: 'fh', targetKind: 'forum', targetId: forum.body.forum.id, capabilities: ['VIEW', 'SUBMIT', 'VOTE'] } });
  links.push(link.body.link.id);
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(new URL(link.body.url).pathname);
  const vote = visitor.getByRole('button', { name: new RegExp(`^Vote for ${esc(title)}`) });
  await expect(vote).toHaveAttribute('aria-pressed', 'false');
  await expect(vote).toContainText('1'); // the opening vote (FH-412)
  const [answer] = await Promise.all([
    visitor.waitForResponse((r) => r.url().includes('/vote') && r.request().method() === 'POST'),
    vote.click(),
  ]);
  expect(answer.status()).toBe(200);
  const voted = visitor.getByRole('button', { name: new RegExp(`^Remove your vote from ${esc(title)}`) });
  await expect(voted).toHaveAttribute('aria-pressed', 'true');
  await expect(voted).toContainText('2');
  await visitor.reload();
  await expect(visitor.getByRole('button', { name: /^Remove your vote from/ })).toContainText('2'); // kept by the server
  await visitor.context().close();
});

test('NFR-17 (5): a revoked board share link answers the uniform 404', async ({ browser }) => {
  const b = await api(page, '/api/jb/boards', { method: 'POST', body: { name: `${LABEL} shared board` } });
  const boardId = b.body.meta.id as string;
  boards.push(boardId);
  await page.goto(`/jb/${boardId}`);
  await page.getByRole('toolbar', { name: 'Board tools' }).getByRole('button', { name: 'Share' }).click();
  const sharing = page.getByRole('region', { name: 'Sharing' });
  await sharing.getByRole('button', { name: 'Create link' }).click();
  const url = await sharing.getByLabel('Copy this link now').inputValue();
  const token = url.split('/').pop()!;
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(new URL(url).pathname);
  await expect(visitor.getByText('View only')).toBeVisible();
  expect((await visitor.request.get(`/api/share/${token}/jb/board`)).status()).toBe(200);

  await sharing.getByRole('button', { name: 'Revoke' }).click();
  await expect(sharing.getByText('Link revoked')).toBeVisible();
  const after = await visitor.request.get(`/api/share/${token}/jb/board`);
  expect(after.status()).toBe(404);
  // Byte-identical to a link that never existed (SEC-07).
  const never = await visitor.request.get(`/api/share/${'A'.repeat(43)}/jb/board`);
  expect(await after.text()).toBe(await never.text());
  await visitor.reload();
  await expect(visitor.getByRole('heading', { name: 'This link is not available' })).toBeVisible();
  await visitor.context().close();
});
