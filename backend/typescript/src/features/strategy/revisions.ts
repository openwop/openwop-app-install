/**
 * Strategy version snapshots (ADR 0230 §B4) — append-only revision rows, the
 * CMS PageVersion pattern. A revision snapshots the strategy AS PERSISTED
 * (appended after the successful `strategies.put`, never before) with
 * distinct-content dedupe: the hash EXCLUDES `updatedAt`, so a no-op PATCH
 * appends nothing. Best-effort: a revision failure must never fail the
 * mutation (callers `void`+catch).
 *
 * Storage (architect Q3): its own DurableCollection keyed
 * `${tenantId}::${strategyId}::${n}` with a tenant secondary index — reads are
 * per-tenant slices, never cross-tenant scans (the CRMGAP-3 rule). Cap: the
 * newest {@link STRATEGY_REVISION_CAP} revisions per strategy are kept (an
 * implementation guard against unbounded growth, not policy).
 *
 * Concurrency note: two racing mutations can compute the same `n`; the loser's
 * snapshot is overwritten (one history row lost, the entity itself is fine).
 * Revisions are a best-effort trail, not a ledger — acceptable by design.
 */
import { createHash } from 'node:crypto';
import { ERASED_USER_REF, freeTextMentionForms } from '../../host/subjectErasureRedaction.js';
import { redactStrategyText, strategyTextMentions } from './erasureText.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import type { Strategy } from './types.js';

export interface StrategyRevision {
  /** `${tenantId}::${strategyId}::${n}` — deterministic, per-strategy ordered. */
  revisionId: string;
  tenantId: string;
  strategyId: string;
  n: number;
  /** The full strategy as persisted (content restore reads from this). */
  snapshot: Strategy;
  /** sha256 over the snapshot EXCLUDING `updatedAt` (dedupe key). */
  contentHash: string;
  /** Opaque actor id — principal for HTTP callers, `run:<runId>` for verbs. */
  actor: string;
  createdAt: string;
}

const revisions = new DurableCollection<StrategyRevision>(
  'strategy:revision',
  (r) => r.revisionId,
  undefined,
  (r) => r.tenantId,
);
declareCollection('strategy:revision', { // ADR 1169 P2
  owner: 'strategy', description: 'A full snapshot of a strategy after a content change, with its content hash and the acting principal', tenantKey: 'indexed', pii: ['actor', 'snapshot'], erasure: 'eraser', eraser: 'eraseSubjectStrategy', retention: { kind: 'permanent', reason: 'the newest 50 per strategy are kept; deleted when the strategy is hard-deleted' }, references: [{ field: 'strategyId', target: 'strategy:record', onDelete: 'cascade' }],
});

export const STRATEGY_REVISION_CAP = 50;

function contentHash(s: Strategy): string {
  const { updatedAt: _updatedAt, ...rest } = s;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

/** All revisions for one strategy, oldest→newest. Per-tenant indexed read. */
export async function listStrategyRevisions(tenantId: string, strategyId: string): Promise<StrategyRevision[]> {
  return (await revisions.listForTenantIndexed(tenantId))
    .filter((r) => r.strategyId === strategyId)
    .sort((a, b) => a.n - b.n);
}

export async function getStrategyRevision(tenantId: string, strategyId: string, n: number): Promise<StrategyRevision | null> {
  const r = await revisions.get(`${tenantId}::${strategyId}::${n}`);
  return r && r.tenantId === tenantId && r.strategyId === strategyId ? r : null;
}

/**
 * Append a revision of the just-persisted strategy unless its content matches
 * the newest existing revision (dedupe). Prunes beyond the cap (oldest first).
 */
export async function appendStrategyRevision(strategy: Strategy, actor: string): Promise<StrategyRevision | null> {
  const hash = contentHash(strategy);
  // ADR 0695 sweep (2026-12-19) — `n` is part of the row KEY, and this was a
  // read-max-then-put: two concurrent saves both computed n+1 and the second put
  // OVERWROTE the first revision. Insert-if-absent (`compareAndSwap(null, …)`),
  // re-reading the list each attempt, the shape `cdp/eventSchemaService.ts` and
  // `documentsService.ts` use for their version rows.
  for (let attempt = 0; attempt < REVISION_CAS_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await new Promise((res) => setTimeout(res, Math.random() * 25));
    const existing = await listStrategyRevisions(strategy.tenantId, strategy.id);
    const last = existing[existing.length - 1];
    if (last && last.contentHash === hash) return null;
    const n = (last?.n ?? 0) + 1;
    const rev: StrategyRevision = {
      revisionId: `${strategy.tenantId}::${strategy.id}::${n}`,
      tenantId: strategy.tenantId,
      strategyId: strategy.id,
      n,
      snapshot: structuredClone(strategy),
      contentHash: hash,
      actor,
      createdAt: new Date().toISOString(),
    };
    if (!(await revisions.compareAndSwap(null, rev))) continue;
    const over = existing.length + 1 - STRATEGY_REVISION_CAP;
    for (let i = 0; i < over; i++) await revisions.delete(existing[i]!.revisionId);
    return rev;
  }
  // Never report an unwritten revision as appended.
  throw new Error(`strategy revision contention: ${strategy.id} lost ${REVISION_CAS_ATTEMPTS} insert attempts`);
}

/** ADR 0695 sweep — the bound `usageRollup.ts` / `workflowBudgets.ts` use. */
const REVISION_CAS_ATTEMPTS = 8;

/** Hard-delete cascade (called from `hardDeleteStrategy`). */
export async function deleteStrategyRevisions(tenantId: string, strategyId: string): Promise<void> {
  for (const r of await listStrategyRevisions(tenantId, strategyId)) await revisions.delete(r.revisionId);
}

/**
 * R2 STR2-M7 — the revision trail keeps its shape; the person-links are severed.
 *
 * CORRECTION (review): the first version anonymised `actor` ONLY, and `snapshot` is a full
 * clone of the strategy — `createdBy`, `ownerUserId` and every `initiative.ownerUserId`
 * live inside it, up to 50 snapshots per strategy. So a DSAR reported success while the id
 * survived in the history, and a version RESTORE wrote it straight back onto the live row.
 * `contentHash` is deliberately left alone: it is a dedupe key, not a ledger.
 */
export async function eraseRevisionSubject(tenantId: string, forms: ReadonlySet<string>): Promise<void> {
  const mention = freeTextMentionForms(forms);
  for (const r of await revisions.list()) {
    if (r.tenantId !== tenantId) continue;
    const next = { ...r };
    let touched = false;
    if (forms.has(r.actor)) { next.actor = ERASED_USER_REF; touched = true; }
    const snap = r.snapshot;
    if (snap) {
      // ADR 1169/1170 CAT-9 — the snapshot is a full COPY of the strategy, so its
      // summary / rationale / accountableExecutive get the same redaction as the
      // row (`erasureText.ts`). `contentHash` is left as written: it is a dedupe
      // key over the pre-erasure content, not a claim about this snapshot.
      if (strategyTextMentions(snap, mention)) touched = true;
      const nextSnap = { ...redactStrategyText(snap, mention) };
      if (forms.has(nextSnap.createdBy)) { nextSnap.createdBy = ERASED_USER_REF; touched = true; }
      if (nextSnap.ownerUserId !== undefined && forms.has(nextSnap.ownerUserId)) { nextSnap.ownerUserId = ERASED_USER_REF; touched = true; }
      nextSnap.initiatives = nextSnap.initiatives.map((i) => {
        if (i.ownerUserId === undefined || !forms.has(i.ownerUserId)) return i;
        touched = true;
        return { ...i, ownerUserId: ERASED_USER_REF };
      });
      if (touched) next.snapshot = nextSnap;
    }
    if (touched) await revisions.put(next);
  }
}

/** ADR 1170 P2 — the read twin of `eraseRevisionSubject` (same tenant, same
 *  fields, same `forms` match): the revisions it would redact. Read only. */
export async function listRevisionsForSubjectExport(tenantId: string, forms: ReadonlySet<string>): Promise<StrategyRevision[]> {
  return (await revisions.list()).filter((r) => {
    if (r.tenantId !== tenantId) return false;
    if (forms.has(r.actor)) return true;
    const snap = r.snapshot;
    return !!snap && (forms.has(snap.createdBy) || strategyTextMentions(snap, freeTextMentionForms(forms))
      || (snap.ownerUserId !== undefined && forms.has(snap.ownerUserId))
      || snap.initiatives.some((i) => i.ownerUserId !== undefined && forms.has(i.ownerUserId)));
  });
}
