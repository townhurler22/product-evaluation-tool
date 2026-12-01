// GET fh/forums/:id, PATCH (FH-1103): rename, prompt, archive, main. DELETE (P6): an archived forum, for good.
import { getDb } from '@/server/db';
import { requireAdmin } from '@/modules/fh/access';
import { ApiError } from '@/server/http/errors';
import { deleteForum, getForum, updateForum } from '@/modules/fh/forum-admin';
import { idParam } from '@/modules/fh/http';
import { PatchForumBody } from '@/modules/fh/schemas';
import { route } from '@/server/http/route';

export const GET = route({ route: 'GET /api/fh/forums/:id', auth: 'required' }, async ({ principal, params }) => {
  requireAdmin(principal);
  return { forum: await getForum(getDb(), idParam(params)) };
});

export const PATCH = route({ route: 'PATCH /api/fh/forums/:id', auth: 'required', body: PatchForumBody }, async ({ principal, params, body }) => {
  requireAdmin(principal);
  return { forum: await updateForum(principal, idParam(params), body) };
});

export const DELETE = route({ route: 'DELETE /api/fh/forums/:id', auth: 'required' }, async ({ principal, params }) => {
  requireAdmin(principal);
  // SEC-02: deleting posts needs the grant, which no role implies.
  if (!principal.canDeletePosts) throw new ApiError('forbidden', 'Deleting a forum needs the post-delete permission.');
  return deleteForum(principal, idParam(params));
});
