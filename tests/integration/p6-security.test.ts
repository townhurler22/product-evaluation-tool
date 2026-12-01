// P6 security review (SECURITY-REVIEW.md): tests for the findings fixed in this phase.
//   S-01 the shared demo account never sees external people's email addresses (SEC-22).
//   S-03 SEC-27 limits that were missing: sign-in callback per IP, CSV export per user, staff API per user.
import { beforeEach, describe, expect, it } from 'vitest';
import { freshDb } from '../db';
import { call, signIn, signInAll } from '../fh';
import { makeForum, makeLink, postForm, share } from '../forum';
import { MemoryStorage, setStorage } from '@/modules/core/files/storage';
import { seedDemo } from '../../db/seed';
import { localLimit } from '@/modules/core/rate-limit';
import { STAFF_PER_MINUTE } from '@/server/http/route';
import { GET as callbackR } from '@/app/api/auth/callback/route';
import { GET as peopleR, POST as createPersonR } from '@/app/api/fh/people/route';
import { GET as personR } from '@/app/api/fh/people/[id]/route';
import { POST as createCompanyR } from '@/app/api/fh/companies/route';
import { GET as companyR } from '@/app/api/fh/companies/[id]/route';
import { GET as forumPostsR } from '@/app/api/fh/forums/[id]/posts/route';
import { POST as exportR } from '@/app/api/fh/ideas/export/route';
import { GET as meR } from '@/app/api/me/route';
import * as submitR from '@/app/api/share/[token]/fh/posts/route';

let ctx: Awaited<ReturnType<typeof freshDb>>;
let pm: string, demo: string;

beforeEach(async () => {
  ctx = await freshDb();
  ({ pm } = await signInAll(ctx.pg));
  await seedDemo(ctx.pg);
  demo = await signIn('demo@example.com');
  setStorage(new MemoryStorage());
});

describe('S-01: the demo account is a feedback admin but never sees external email addresses', () => {
  it('people list, person and company detail', async () => {
    const company = (await call(createCompanyR, { method: 'POST', cookie: pm, body: { name: 'Acme', domain: 'acme.test' } })).body.company?.id
      ?? (await ctx.pg.query<{ id: string }>(`SELECT id::text FROM core_company WHERE name = 'Acme'`)).rows[0].id;
    const person = await call(createPersonR, { method: 'POST', cookie: pm, body: { displayName: 'Pat', email: 'pat@acme.test', companyId: company } });
    expect(person.status).toBe(201);
    const personId = (await ctx.pg.query<{ id: string }>(`SELECT id::text FROM core_person WHERE email = 'pat@acme.test'`)).rows[0].id;

    const asPm = await call(peopleR, { cookie: pm, path: '/api/fh/people?full=1' });
    expect(JSON.stringify(asPm.body)).toContain('pat@acme.test');
    for (const [h, path, params] of [
      [peopleR, '/api/fh/people?full=1', {}], [peopleR, '/api/fh/people?full=1&q=pat%40acme', {}],
      [personR, `/api/fh/people/${personId}`, { id: personId }], [companyR, `/api/fh/companies/${company}`, { id: company }],
    ] as const) {
      const r = await call(h, { cookie: demo, path, params });
      expect(r.status, path).toBe(200);
      expect(JSON.stringify(r.body), path).not.toContain('pat@acme.test');
    }
  });

  it('forum voters and authors show a name or Anonymous, never the email', async () => {
    const forumId = await makeForum(pm, 'Main');
    const { token } = await makeLink(pm, forumId);
    const posted = await share(submitR.POST, { token, method: 'POST', path: `/api/share/${token}/fh/posts`, form: postForm({ title: 'Dark mode', details: 'x' }) });
    expect(posted.status).toBe(201);
    await ctx.pg.query(`UPDATE core_person SET email = 'visitor@client.test', display_name = NULL`);
    const asPm = await call(forumPostsR, { cookie: pm, params: { id: forumId } });
    expect(asPm.body.posts[0].author).toBe('visitor@client.test');
    const asDemo = await call(forumPostsR, { cookie: demo, params: { id: forumId } });
    expect(asDemo.body.posts[0].author).toBe('Anonymous');
    expect(JSON.stringify(asDemo.body)).not.toContain('visitor@client.test');
  });
});

describe('S-03: SEC-27 limits', () => {
  it('sign-in callback: 30 per minute per IP, then 429 with Retry-After', async () => {
    const ip = { 'x-real-ip': '198.51.100.77' };
    for (let i = 0; i < 30; i++) expect((await call(callbackR, { path: '/api/auth/callback?token=nope', headers: ip })).status).toBe(410);
    const over = await call(callbackR, { path: '/api/auth/callback?token=nope', headers: ip });
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await call(callbackR, { path: '/api/auth/callback?token=nope', headers: { 'x-real-ip': '198.51.100.78' } })).status).toBe(410);
  });

  it('CSV export: 20 per hour per user, shared', async () => {
    const body = { viewSpec: {}, columns: ['title'] };
    for (let i = 0; i < 20; i++) expect((await call(exportR, { method: 'POST', cookie: pm, body })).status).toBe(200);
    expect((await call(exportR, { method: 'POST', cookie: pm, body })).status).toBe(429);
    expect((await call(exportR, { method: 'POST', cookie: demo, body })).status).toBe(200);
  });

  it('staff API: 1,200 per minute per user, per instance', async () => {
    const me = await call(meR, { cookie: pm });
    for (let i = 0; i < STAFF_PER_MINUTE - 1; i++) localLimit(`staff:${me.body.userId}`, STAFF_PER_MINUTE, 60);
    const over = await call(meR, { cookie: pm });
    expect(over.status).toBe(429);
    expect((await call(meR, { cookie: demo })).status).toBe(200);
  });
});
