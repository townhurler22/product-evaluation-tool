// POST core/admin/health/check: run the alert rules now instead of waiting for the next scheduled run.
import { requireWorkspaceAdmin } from '@/modules/core/admin';
import { audit } from '@/modules/core/audit';
import { healthOverview, runAlertCheck } from '@/modules/core/alerts';
import { route } from '@/server/http/route';

export const POST = route({ route: 'POST /api/core/admin/health/check', auth: 'required' }, async ({ principal }) => {
  requireWorkspaceAdmin(principal);
  const run = await runAlertCheck();
  await audit({ actorKind: 'user', actorId: principal.userId, action: 'core.alerts.check', details: { firing: run.firing, opened: run.opened.length } });
  return { run, health: await healthOverview() };
});
