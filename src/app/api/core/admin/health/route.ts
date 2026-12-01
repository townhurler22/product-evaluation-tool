// GET core/admin/health: the Health tab (ARC-40 dashboard, ARC-42 alerts, ING-38). Workspace admins only.
import { requireWorkspaceAdmin } from '@/modules/core/admin';
import { healthOverview } from '@/modules/core/alerts';
import { route } from '@/server/http/route';

export const dynamic = 'force-dynamic';

export const GET = route({ route: 'GET /api/core/admin/health', auth: 'required' }, async ({ principal }) => {
  requireWorkspaceAdmin(principal);
  return healthOverview();
});
