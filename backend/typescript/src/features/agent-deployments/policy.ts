/**
 * ADR 1005 D12 — the operator promotion policy.
 *
 * One stored row per `(tenant, agentId)`, CAS on the row read. A reserved
 * conformance agent's policy is the fixed code floor and cannot be written: a
 * certification cut depends on it (D7, D8). For every other agent the stored
 * row is the whole policy, and no row means no gate (the P1 behaviour).
 */

import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { OpenwopError } from '../../types.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { reattributeSubjectActors, exportRowsNamingSubject } from '../../host/subjectActorReattribution.js';

export interface PromotionPolicy {
  /** D7 — a promote must cite a passed eval of this agent. */
  requiredEval?: { requiredPassScore?: number };
  /** D13 — a promote that leaves the record `active` waits for a human approval. */
  approval?: { onActivate: true };
}

export interface StoredPolicy extends PromotionPolicy {
  tenant: string;
  agentId: string;
  revision: number;
  updatedAt: string;
  updatedBy: string;
  /** A delete leaves a tombstone, so the revision never restarts (no ABA on `If-Match`). */
  deleted?: true;
}

const policies = new DurableCollection<StoredPolicy>(
  'agent-deployment-policies',
  (p) => policyId(p.tenant, p.agentId),
  undefined,
  (p) => p.tenant,
);
declareCollection('agent-deployment-policies', { // ADR 1169 P2
  owner: 'agent-deployments', description: 'The operator promotion policy of one agent (required eval, approval on activate), or its tombstone, with the last editor', tenantKey: 'indexed', pii: ['updatedBy'], erasure: 'eraser', eraser: 'eraseAgentDeploymentPolicySubject', retention: { kind: 'permanent', reason: 'one row per agent; a delete, or the delete of its user agent, leaves a tombstone so the revision never restarts' },
  references: [{ field: 'agentId', target: 'sql:user_agents', onDelete: 'cascade' }],
});
// Census wave G — `updatedBy` is the member who last saved (or deleted) the policy; eraseAgentDeploymentPolicySubject re-attributes it.
declarePiiFields('agent-deployment-policies', ['updatedBy'], { maskGloballyByFieldName: false });

const policyId = (tenant: string, agentId: string): string => `${tenant}::${agentId}`;

/** The fixed floor of the reserved agents. This row is what listing `conformance-eval-gate-failing` states. */
const RESERVED_POLICIES: Readonly<Record<string, PromotionPolicy>> = {
  'core.conformance.agents.scripted': { requiredEval: {} },
  'core.conformance.channel-agent': {},
};

export function isFixedPolicy(agentId: string): boolean {
  return Object.hasOwn(RESERVED_POLICIES, agentId);
}

export async function getStoredPolicy(tenant: string, agentId: string): Promise<StoredPolicy | null> {
  const row = await policies.get(policyId(tenant, agentId));
  return row && row.tenant === tenant && row.agentId === agentId ? row : null;
}

/** The policy a transition is judged by. */
export async function effectivePolicy(tenant: string, agentId: string): Promise<PromotionPolicy> {
  if (isFixedPolicy(agentId)) return RESERVED_POLICIES[agentId]!;
  const row = await getStoredPolicy(tenant, agentId);
  if (!row || row.deleted) return {};
  return {
    ...(row.requiredEval ? { requiredEval: row.requiredEval } : {}),
    ...(row.approval ? { approval: row.approval } : {}),
  };
}

function field(message: string, name: string): OpenwopError {
  return new OpenwopError('validation_error', message, 400, { field: name });
}

/** The PUT body, closed. */
export function parsePolicy(raw: unknown): PromotionPolicy {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw field('The request body must be a JSON object.', 'body');
  const b = raw as Record<string, unknown>;
  for (const k of Object.keys(b)) if (k !== 'requiredEval' && k !== 'approval') throw field(`Unknown field \`${k}\`.`, k);
  const out: PromotionPolicy = {};
  if (b.requiredEval !== undefined) {
    const e = b.requiredEval;
    if (typeof e !== 'object' || e === null || Array.isArray(e)) throw field('`requiredEval` must be an object.', 'requiredEval');
    const ev = e as Record<string, unknown>;
    for (const k of Object.keys(ev)) if (k !== 'requiredPassScore') throw field(`Unknown field \`requiredEval.${k}\`.`, `requiredEval.${k}`);
    const s = ev.requiredPassScore;
    if (s !== undefined && (typeof s !== 'number' || !Number.isFinite(s) || s < 0 || s > 1)) {
      throw field('`requiredEval.requiredPassScore` must be a number from 0 to 1.', 'requiredEval.requiredPassScore');
    }
    out.requiredEval = s !== undefined ? { requiredPassScore: s } : {};
  }
  if (b.approval !== undefined) {
    const a = b.approval;
    if (typeof a !== 'object' || a === null || Array.isArray(a) || Object.keys(a).length !== 1 || (a as Record<string, unknown>).onActivate !== true) {
      throw field('`approval` must be `{ "onActivate": true }`.', 'approval');
    }
    out.approval = { onActivate: true };
  }
  return out;
}

function fixed(agentId: string): OpenwopError {
  return new OpenwopError('forbidden', `The promotion policy of ${agentId} is fixed by this host.`, 403, { reason: 'policy_fixed' });
}

function staleRevision(): OpenwopError {
  return new OpenwopError('conflict', 'The policy changed since it was read; read it again and retry.', 409, { reason: 'stale' });
}

/** Create or replace, CAS on `expectedRevision` (0 = must not exist yet; undefined = unconditional). */
export async function putPolicy(tenant: string, agentId: string, policy: PromotionPolicy, by: string, expectedRevision?: number): Promise<StoredPolicy> {
  if (isFixedPolicy(agentId)) throw fixed(agentId);
  const current = await getStoredPolicy(tenant, agentId);
  if (expectedRevision !== undefined && (current?.revision ?? 0) !== expectedRevision) throw staleRevision();
  const next: StoredPolicy = { tenant, agentId, ...policy, revision: (current?.revision ?? 0) + 1, updatedAt: new Date().toISOString(), updatedBy: by };
  if (!(await policies.compareAndSwap(current, next))) throw staleRevision();
  return next;
}

export async function deletePolicy(tenant: string, agentId: string, by: string, expectedRevision?: number): Promise<StoredPolicy | null> {
  if (isFixedPolicy(agentId)) throw fixed(agentId);
  const current = await getStoredPolicy(tenant, agentId);
  if (!current || current.deleted) return null;
  if (expectedRevision !== undefined && current.revision !== expectedRevision) throw staleRevision();
  const tombstone: StoredPolicy = { tenant, agentId, deleted: true, revision: current.revision + 1, updatedAt: new Date().toISOString(), updatedBy: by };
  if (!(await policies.compareAndSwap(current, tombstone))) throw staleRevision();
  return tombstone;
}

/** Who a tombstone written by a user-agent delete names (no person acted on the policy). */
export const AGENT_DELETED_ACTOR = 'system:agent-deleted';

/**
 * RI-13 — a deleted user agent's stored policy goes with it. Its id is derived
 * from its persona, so a re-created agent of the same name would otherwise be
 * judged by a policy written for an agent that no longer exists, set by someone
 * who never saw the new one. A tombstone, not a hard delete, for the reason
 * `deletePolicy` gives: the revision must not restart (no ABA on `If-Match`).
 * Idempotent: an absent or already-tombstoned row is left as it is.
 */
export async function clearPolicyOfDeletedAgent(tenant: string, agentId: string): Promise<boolean> {
  if (isFixedPolicy(agentId)) return false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await getStoredPolicy(tenant, agentId);
    if (!current || current.deleted) return false;
    const tombstone: StoredPolicy = { tenant, agentId, deleted: true, revision: current.revision + 1, updatedAt: new Date().toISOString(), updatedBy: AGENT_DELETED_ACTOR };
    if (await policies.compareAndSwap(current, tombstone)) return true;
  }
  return false;
}

// ── CAT-11 (ADR 1169/1170) — subject erasure and access export ──────────────
// A promotion policy is the workspace's agent-release configuration: erasure
// RE-ATTRIBUTES `updatedBy` (to `ERASED_USER_REF`) and keeps the policy and its
// revision. The revision is NOT bumped: the attribution is not an edit, and an
// editor's `If-Match` on the current revision must still apply.
const POLICY_ACTOR_FIELDS = ['updatedBy'] as const;
const storedPolicyId = (p: StoredPolicy): string => policyId(p.tenant, p.agentId);

export async function eraseAgentDeploymentPolicySubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const rows = (await policies.listForTenantIndexed(tenantId)).filter((p) => p.tenant === tenantId);
  return { rowsTouched: await reattributeSubjectActors(policies, storedPolicyId, rows, POLICY_ACTOR_FIELDS, subjectKeyForms(subjectKey).forms, 'agent-deployment-policies') };
}
registerSubjectEraser(eraseAgentDeploymentPolicySubject);

/** ADR 1170 — the mirror of `eraseAgentDeploymentPolicySubject`: the promotion
 *  policies the person last edited (agent id, revision, deleted flag, when).
 *  Read only. */
export async function exportAgentDeploymentPolicySubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const rows = (await policies.listForTenantIndexed(tenantId)).filter((p) => p.tenant === tenantId);
  const out = exportRowsNamingSubject(rows, POLICY_ACTOR_FIELDS, subjectKeyForms(subjectKey).forms, (p) => ({
    agentId: p.agentId, revision: p.revision, ...(p.deleted ? { deleted: true } : {}), updatedBy: p.updatedBy, updatedAt: p.updatedAt,
  }));
  return out.length ? { agentDeploymentPolicies: out } : {};
}
registerSubjectExporter(exportAgentDeploymentPolicySubject, { mirrors: ['eraseAgentDeploymentPolicySubject'] });

/** ADR 1227 P5 (PRV-7) — the workspace's stored promotion policies (tombstones
 *  included: a tombstone records that an operator cleared one). The reserved
 *  agents' fixed floor is code, not a row, so it is not here. Tenant re-checked
 *  on each row. Read only. */
export async function exportPolicyRows(tenant: string): Promise<StoredPolicy[]> {
  if (!tenant) return [];
  return (await policies.listByPrefix(`${tenant}::`)).filter((p) => p.tenant === tenant);
}
