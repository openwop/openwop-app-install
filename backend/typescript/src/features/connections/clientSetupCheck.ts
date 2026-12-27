/**
 * ADR 1278 (PLT-01) — the client setup "integrations" check, owned here. Counts the
 * client's OWN connections (org-scoped, not a person's): done when at least one is
 * active and none needs attention. Live: each is probed (`probeConnection`, the
 * connections page's own test, which may refresh a token or mark it for reconsent).
 * At most 5 are probed per check, and only those the caller may manage on the
 * connections page (`authorizeManage`, the `/test` route's own check): for anyone
 * else the stored status is reported and the `probeSkipped` fact says so.
 */
import { registerClientSetupCheck } from '../../host/clientSetup.js';
import { listConnections, probeConnection, type Connection } from './connectionsService.js';
import { authorizeManage } from './routes.js';

const LIVE_PROBE_LIMIT = 5;

/** What a probe says about a connection. `ok: false` with the row still active means
 *  no usable credential: that needs attention too, never "active". */
export function probedStatus(stored: string, p: Awaited<ReturnType<typeof probeConnection>>): string {
  if (!p) return stored;
  if (p.providerUnavailable) return 'unreachable';
  if (p.ok) return p.status;
  return p.status === 'active' ? 'no_credential' : p.status;
}

export function registerConnectionsClientSetupCheck(): void {
  registerClientSetupCheck('integrations', {
    featureId: 'connections',
    fixPath: '/connections',
    run: async ({ tenantId, orgId, live, request }) => {
      const own = (await listConnections(tenantId)).filter((c: Connection) => c.orgId === orgId && !c.userId && c.status !== 'revoked');
      if (own.length === 0) return { status: 'missing', codes: ['no_connection'] };
      let statuses = own.map((c) => ({ provider: c.provider, status: c.status as string }));
      let skipped = false;
      if (live && request) {
        statuses = await Promise.all(own.map(async (c, i) => {
          if (i >= LIVE_PROBE_LIMIT) return { provider: c.provider, status: c.status as string };
          const allowed = await authorizeManage(request, c).then(() => true, () => false);
          if (!allowed) { skipped = true; return { provider: c.provider, status: c.status as string }; }
          const p = await probeConnection(tenantId, c.connectionId);
          return { provider: c.provider, status: probedStatus(c.status, p) };
        }));
      }
      const active = statuses.filter((s) => s.status === 'active').length;
      const attention = statuses.filter((s) => s.status !== 'active').map((s) => `attention:${s.provider}`);
      // Not a finding: the stored status stands, the UI says it was not re-tested.
      const facts: Record<string, number> = { connections: own.length, active, ...(skipped ? { probeSkipped: 1 } : {}) };
      if (active === 0) return { status: 'missing', codes: ['no_active_connection', ...attention], facts };
      return attention.length ? { status: 'warn', codes: attention, facts } : { status: 'ok', facts };
    },
  });
}
