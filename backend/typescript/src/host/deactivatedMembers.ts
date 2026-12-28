/**
 * ADR 0815 D7 (issue 7223) — the memberships an organization has deactivated.
 *
 * WHY A SEPARATE STORE AND NOT A `status` ON THE MEMBER ROW. About 25 readers of
 * `access-members` decide authority from a row being there. A status field makes each
 * of them, and every one written later, responsible for looking at it; one that forgets
 * lets a deactivated person in. Here a deactivated membership is NOT a member row, so
 * each reader fails closed without knowing the state exists. This store is read only to
 * list, restore, refuse a second way in, erase and export.
 *
 * Storage only. The rules (owner invariant, cascades, restore) are in
 * `accessControlService.ts`, the one writer of member rows.
 */
import { createHash } from 'node:crypto';
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';

export interface DeactivatedMember {
  /** Derived from (tenant, org, person), so one person has at most one row per org. */
  key: string;
  memberId: string;
  orgId: string;
  tenantId: string;
  subject?: string;
  displayName: string;
  email?: string;
  /** What reactivating restores, less anything deleted meanwhile. */
  roles: string[];
  teamIds: string[];
  groupIds: string[];
  /** The membership's own creation time, kept across the round trip. */
  createdAt: string;
  deactivatedAt: string;
}

const rows = new DurableCollection<DeactivatedMember>('access-deactivated-members', (r) => r.key, undefined, (r) => r.tenantId);
declareCollection('access-deactivated-members', { // ADR 1169 P2
  owner: 'host', description: 'One deactivated org membership: the person, their display name and email, and the roles, teams and groups that reactivating restores. Grants nothing', tenantKey: 'indexed', pii: ['subject', 'displayName', 'email'], erasure: 'eraser', eraser: 'eraseSubjectAccessControl', retention: { kind: 'permanent', reason: 'the org keeps a former member on its list until it reactivates or removes them; erasure redacts the name and email' }, references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object',
    required: ['key', 'memberId', 'orgId', 'tenantId', 'displayName', 'roles', 'teamIds', 'groupIds', 'createdAt', 'deactivatedAt'],
    properties: {
      key: { type: 'string' }, memberId: { type: 'string' }, orgId: { type: 'string' }, tenantId: { type: 'string' },
      subject: { type: 'string' }, displayName: { type: 'string' }, email: { type: 'string' },
      roles: { type: 'array', items: { type: 'string' } }, teamIds: { type: 'array', items: { type: 'string' } }, groupIds: { type: 'array', items: { type: 'string' } },
      createdAt: { type: 'string' }, deactivatedAt: { type: 'string' },
    },
  },
});

/** The person when there is one, else the placeholder row itself. */
export function deactivatedKey(m: { tenantId: string; orgId: string; subject?: string | undefined; memberId: string }): string {
  return createHash('sha256').update(JSON.stringify([m.tenantId, m.orgId, m.subject || `row:${m.memberId}`])).digest('hex').slice(0, 32);
}

export const getDeactivated = (key: string): Promise<DeactivatedMember | null> => rows.get(key);
export const putDeactivated = (row: DeactivatedMember): Promise<unknown> => rows.put(row);
export const dropDeactivated = (key: string): Promise<boolean> => rows.delete(key);

export async function deactivatedInOrg(tenantId: string, orgId: string): Promise<DeactivatedMember[]> {
  return (await rows.listForOrg(orgId))
    .filter((r) => r.tenantId === tenantId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export const deactivatedInTenant = (tenantId: string): Promise<DeactivatedMember[]> => rows.listForTenantIndexed(tenantId);

/** Every row of a person whose stored subject is one of `forms`, in every tenant. */
export async function deactivatedOf(forms: ReadonlySet<string>): Promise<DeactivatedMember[]> {
  const out = new Map<string, DeactivatedMember>();
  for (const form of forms) {
    if (!form) continue;
    for (const r of await rows.listContainingText(form, (d) => d.subject === form)) out.set(r.key, r);
  }
  return [...out.values()];
}
