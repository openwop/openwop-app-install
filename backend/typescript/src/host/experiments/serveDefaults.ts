/**
 * Campaign Studio RTE-07 — one switch per client that returns every public page
 * and funnel to its default version, at once.
 *
 * While the switch is on for an org:
 *   - a public page with a running test serves its published content, with no
 *     variant and no experiment stamp (`publishing/publishingService.ts`);
 *   - a funnel step with a running split serves the step's own page, with no
 *     stamp (`funnels/funnelsService.ts` `publicFunnelStep`);
 *   - funnel routing rules keyed on a visitor's link tags do not fire, so the
 *     visitor takes the step order (`funnels/routes.ts`). Rules keyed on a step's
 *     OUTCOME (an offer accepted or declined) still fire: they are the funnel's
 *     own flow, not a per-visitor variation.
 *
 * Nothing about the tests themselves changes: they stay running, keep their
 * plans and weights, and assign again as before when the switch goes off.
 * Run-based tests (journeys, email sends) are not covered: their assignment is
 * frozen per run for replay (ADR 0949 D3).
 *
 * The read is one keyed store read with no cache, so a change reaches the next
 * request. It is made only where a test or a tag rule exists. A switch that
 * cannot be read answers ON: the default version is the safe one to show (the
 * ADR 0849 D4 direction).
 *
 * The row holds no person: who changed it goes to the audit chain.
 */
import { DurableCollection } from '../hostExtPersistence.js';
import { declareCollection } from '../dataCatalog.js';
import { appendAudit } from '../auditChainService.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('experiments');

export interface ServeDefaultsRow {
  tenantId: string;
  orgId: string;
  on: boolean;
  changedAt: string;
}

const key = (tenantId: string, orgId: string): string => `${tenantId}::${orgId}`;

const rows = new DurableCollection<ServeDefaultsRow>(
  'experiments:serve-defaults',
  (r) => key(r.tenantId, r.orgId),
  undefined,
  (r) => r.tenantId,
);
declareCollection('experiments:serve-defaults', {
  owner: 'host', description: 'Whether one org is serving the default version of every public page and funnel (tests and tag rules switched off), and when that last changed', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'a setting of the org, kept until it is changed' },
  // ADR 1182 P5 — mirrors `ServeDefaultsRow`.
  schema: {
    type: 'object',
    required: ['tenantId', 'orgId', 'on', 'changedAt'],
    additionalProperties: false,
    properties: {
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      on: { type: 'boolean' },
      changedAt: { type: 'string', minLength: 1 },
    },
  },
});

/** The stored switch for an org; never set reads as off. */
export async function getServeDefaults(tenantId: string, orgId: string): Promise<{ on: boolean; changedAt?: string }> {
  const row = await rows.get(key(tenantId, orgId));
  return row ? { on: row.on, changedAt: row.changedAt } : { on: false };
}

/** The serving-path read: is this org on defaults right now? Unreadable ⇒ yes. */
export async function servingDefaults(tenantId: string, orgId: string): Promise<boolean> {
  try {
    return (await rows.get(key(tenantId, orgId)))?.on === true;
  } catch (err) {
    log.warn('serve_defaults_unreadable', { orgId, error: err instanceof Error ? err.message : String(err) });
    return true;
  }
}

/** Set the switch. A call that changes nothing writes nothing and audits nothing. */
export async function setServeDefaults(tenantId: string, orgId: string, on: boolean, actor: string): Promise<{ on: boolean; changedAt?: string; changed: boolean }> {
  const cur = await getServeDefaults(tenantId, orgId);
  if (cur.on === on) return { ...cur, changed: false };
  const changedAt = new Date().toISOString();
  await rows.put({ tenantId, orgId, on, changedAt });
  await appendAudit(tenantId, 'experiment.serve-defaults', { orgId, on, actor });
  return { on, changedAt, changed: true };
}
