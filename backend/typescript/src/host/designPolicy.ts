/**
 * ADR 1365 D5 — "only designers change design", one small row per organisation. While it
 * is on, a person without `host:content:design` may change what a page says and not how it
 * looks. Off, and absent, by default.
 *
 * In `host` because two features ask: `cms` for pages and shared sections, and
 * `custom-domains` for the site style.
 */
import { DurableCollection, hostExtStorage } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { OpenwopError } from '../types.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.designPolicy');

export interface DesignPolicy {
  orgId: string;
  tenantId: string;
  designersOnly: boolean;
  /** Also keep adding, moving and removing sections to designers. */
  lockStructure: boolean;
  updatedAt: string;
}
/** Does the writer hold `host:content:design`? Asked only while the setting is on. */
export type MayDesign = () => Promise<boolean>;

const policies = new DurableCollection<DesignPolicy>('cms:designpolicy', (p) => p.orgId);
declareCollection('cms:designpolicy', {
  owner: 'host', description: 'Whether one organisation keeps page design to its designers', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'one row per organisation, removed with it' },
  references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object', additionalProperties: false,
    required: ['orgId', 'tenantId', 'designersOnly', 'lockStructure', 'updatedAt'],
    properties: {
      orgId: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      designersOnly: { type: 'boolean' },
      lockStructure: { type: 'boolean' },
      updatedAt: { type: 'string', minLength: 1 },
    },
  },
});

export async function readDesignPolicy(tenantId: string, orgId: string): Promise<DesignPolicy | null> {
  const row = await policies.get(orgId);
  return row && row.tenantId === tenantId && row.designersOnly ? row : null;
}

export async function saveDesignPolicy(tenantId: string, orgId: string, raw: { designersOnly?: unknown; lockStructure?: unknown }, by: string): Promise<DesignPolicy> {
  for (const key of ['designersOnly', 'lockStructure'] as const) {
    if (typeof raw[key] !== 'boolean') throw new OpenwopError('validation_error', `\`${key}\` must be true or false.`, 400, { field: key });
  }
  const next: DesignPolicy = { orgId, tenantId, designersOnly: raw.designersOnly === true, lockStructure: raw.designersOnly === true && raw.lockStructure === true, updatedAt: new Date().toISOString() };
  await policies.put(next);
  try {
    void hostExtStorage()
      .appendAudit({ timestamp: next.updatedAt, principalId: by, action: 'cms.design-policy.update', resource: `${tenantId}:${orgId}`, outcome: 'success', payload: { tenantId, orgId, designersOnly: next.designersOnly, lockStructure: next.lockStructure } })
      .catch((err: unknown) => log.warn('design_policy_audit_failed', { orgId, error: err instanceof Error ? err.message : String(err) }));
  } catch { /* storage unwired (unit tests) */ }
  return next;
}

export async function deleteDesignPolicyForOrg(orgId: string): Promise<number> {
  return (await policies.delete(orgId)) ? 1 : 0;
}

/** The one refusal, naming what would have changed. */
export function designLocked(field: string, details: Record<string, unknown> = {}): OpenwopError {
  return new OpenwopError('forbidden_scope', `Only designers change design in this organization (\`${field}\`).`, 403, {
    requiredScope: 'host:content:design', reason: 'design_locked', field, ...details,
  });
}

/** For a write that is design from end to end, such as the site style. */
export async function assertMayDesign(tenantId: string, orgId: string, mayDesign: MayDesign, field: string): Promise<void> {
  if ((await readDesignPolicy(tenantId, orgId)) && !(await mayDesign())) throw designLocked(field);
}
