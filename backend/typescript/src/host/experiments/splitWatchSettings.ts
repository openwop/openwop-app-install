/**
 * Campaign Studio EXP-09 — what the split watch does for one client when a running
 * test's traffic split is broken (user decision 2026-12-19: hourly for every client
 * by default, the test's owner told, a client may choose notice only).
 *
 *   - `stop` (the default, also for a client that never chose): stop the test and
 *     tell its owner.
 *   - `notify`: leave it running and tell its owner, once.
 *
 * The row holds no person: who changed it goes to the audit chain.
 */
import { DurableCollection } from '../hostExtPersistence.js';
import { declareCollection } from '../dataCatalog.js';
import { appendAudit } from '../auditChainService.js';

export const SPLIT_WATCH_MODES = ['stop', 'notify'] as const;
export type SplitWatchMode = (typeof SPLIT_WATCH_MODES)[number];

export interface SplitWatchSettingsRow {
  tenantId: string;
  orgId: string;
  mode: SplitWatchMode;
  changedAt: string;
}

const key = (tenantId: string, orgId: string): string => `${tenantId}::${orgId}`;

const rows = new DurableCollection<SplitWatchSettingsRow>(
  'experiments:split-watch',
  (r) => key(r.tenantId, r.orgId),
  undefined,
  (r) => r.tenantId,
);
declareCollection('experiments:split-watch', {
  owner: 'host', description: 'Whether the hourly split watch stops a client\'s running test whose traffic split is broken, or only tells its owner, and when that last changed', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'a setting of the org, kept until it is changed' },
  schema: {
    type: 'object',
    required: ['tenantId', 'orgId', 'mode', 'changedAt'],
    additionalProperties: false,
    properties: {
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      mode: { type: 'string', enum: [...SPLIT_WATCH_MODES] },
      changedAt: { type: 'string', minLength: 1 },
    },
  },
});

/** The client's choice; a client that never chose stops (the default). */
export async function getSplitWatchSettings(tenantId: string, orgId: string): Promise<{ mode: SplitWatchMode; changedAt?: string }> {
  const row = await rows.get(key(tenantId, orgId));
  return row && row.tenantId === tenantId && row.orgId === orgId ? { mode: row.mode, changedAt: row.changedAt } : { mode: 'stop' };
}

export async function setSplitWatchMode(tenantId: string, orgId: string, mode: SplitWatchMode, actor: string): Promise<{ mode: SplitWatchMode; changedAt?: string; changed: boolean }> {
  const cur = await getSplitWatchSettings(tenantId, orgId);
  if (cur.mode === mode && cur.changedAt) return { ...cur, changed: false };
  const changedAt = new Date().toISOString();
  await rows.put({ tenantId, orgId, mode, changedAt });
  await appendAudit(tenantId, 'experiment.split-watch', { orgId, mode, actor });
  return { mode, changedAt, changed: true };
}
