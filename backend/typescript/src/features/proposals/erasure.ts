/**
 * PROPC-ERASURE-DSAR — the per-subject (GDPR data-subject) eraser for the
 * reviewable-learning proposals store (RFC 0096).
 *
 * WHAT WAS WRONG. `features/proposals` registered ZERO `registerSubjectEraser`
 * and ZERO `declarePiiFields`, while every proposal carries `owner.principal` —
 * and that field is NOT an opaque RFC 0048 service principal: the ONE real
 * producer, the ambient-work-graph `accept` route, passes `user.userId`
 * (`features/ambient-work-graph/routes.ts:82`). So `owner.principal` is the
 * accepting person's subject key, exactly the identifier `eraseSubject` is
 * called with on user deletion (`features/users/routes.ts:269` →
 * `eraseSubject(tenantOf(req), req.params.id)`). PROPC-ERASURE-TEARDOWN (the
 * `tenantOf` 4th arg on the collection) covers WHOLE-TENANT deletion, but the
 * per-subject DSAR case ADR 0464 exists for was uncovered: a single member's
 * erasure left their `owner.principal` on every proposal they had accepted.
 *
 * SEMANTICS — REDACT the attribution, KEEP the row (the `assistant:commitment`
 * precedent, `features/assistant/erasure.ts`). A proposal is the workspace's
 * record of a proposed automation (an inert artifact `apply` can install
 * verbatim), not the subject's personal record; deleting it on the accepter's
 * DSAR would destroy org content the org relies on. Only `owner.principal` is
 * the subject datum: the `artifact` byte image is org content (a tool sequence),
 * and `provenance.sourceRunIds` are run pointers, erased via the run lifecycle,
 * not here. The keyFn is `${owner.tenant}::${id}` (NOT `principal`), so redacting
 * the principal never moves or orphans the row.
 */

import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { createLogger } from '../../observability/logger.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import type { Proposal } from './types.js';

/** The shared tombstone `owner.principal` becomes — the SAME literal
 *  `crm/erasure.ts`, `assistant/erasure.ts` and `documents/erasure.ts` use, so
 *  one grep finds every tombstone in the app. Not `''` — an empty principal
 *  reads as "nobody set it", a different fact from "erased on request". */
const ERASED_VALUE = 'erased:subject';

const ERASE_CAS_ATTEMPTS = 5;
const log = createLogger('proposals.erasure');

// The SAME namespace + key + tenant functions as `proposalsService.ts` — this
// module reads and writes the SAME rows. Declared here rather than exported from
// the service so the erasure seam does not widen the service's public surface
// (the `features/assistant/erasure.ts` / `features/crm/erasure.ts` precedent).
// `test/proposals-erasure.test.ts` asserts the two declarations stay identical.
const proposals = new DurableCollection<Proposal>('proposals', (p) => `${p.owner.tenant}::${p.id}`, undefined, (p) => p.owner.tenant);

/**
 * PII declaration — the CLASSIFICATION seam (distinct from erasure). `owner` is
 * declared entity-AWARE only (`maskGloballyByFieldName: false`, the assistant
 * `owner` precedent): `owner` is a generic field name, so adding it to the
 * app-wide log-mask union would rewrite unrelated operational log keys to
 * `pii_<sha>`. Entity-aware callers (erasure, export, retention) still see it.
 */
declarePiiFields('proposals', ['owner'], { maskGloballyByFieldName: false });

/**
 * The registered eraser. `subjectKey` is a CANDIDATE identifier from any identity
 * space (`subjectErasure.ts` contract); one that matches no `owner.principal` is
 * the harmless no-op the contract describes. Idempotent — an already-tombstoned
 * principal never re-matches, so a re-run reports `rowsTouched: 0`. Fail-closed:
 * an empty tenant or key returns without touching anything (never a tenant sweep).
 */
export async function eraseSubjectProposals(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  // CAT-11 — every spelling of the key: `owner.principal` may hold `user:<id>`.
  const { forms } = subjectKeyForms(subjectKey);
  const isSubject = (v: string | undefined): boolean => v !== undefined && forms.has(v);
  let touched = 0;
  const exhausted: string[] = [];
  for (const listed of await proposals.listByPrefix(`${tenantId}::`)) {
    // ADR 0938 D9 — CAS on the row read, re-read and retried on a lost race: a blind
    // put here would overwrite a revise that landed between the scan and the write.
    let p: Proposal | null = listed;
    let done = false;
    for (let attempt = 0; attempt < ERASE_CAS_ATTEMPTS && p && !done; attempt++) {
      if (p.owner.tenant !== tenantId) break; // defensive: the prefix scan is tenant-exact, but never write across it
      if (p.owner.principal === undefined || p.owner.principal === ERASED_VALUE) break; // no subject / already erased
      if (!isSubject(p.owner.principal)) break;
      const next: Proposal = {
        ...p,
        owner: { ...p.owner, principal: ERASED_VALUE },
        revision: (typeof p.revision === 'number' ? p.revision : 0) + 1,
        updatedAt: new Date().toISOString(),
      };
      if (await proposals.compareAndSwap(p, next)) { touched += 1; done = true; break; }
      p = await proposals.get(`${listed.owner.tenant}::${listed.id}`);
    }
    // PROP2CD-4 — an erasure that kept losing the race must not vanish silently.
    if (!done && p && isSubject(p.owner.principal)) exhausted.push(listed.id);
  }
  if (exhausted.length > 0) {
    // A throw is how the fan-out reports an incomplete eraser (`failedFeatures`).
    log.error('proposals_erase_cas_exhausted', { tenantId, proposalIds: exhausted, attempts: ERASE_CAS_ATTEMPTS });
    throw new Error(`proposals: ${exhausted.length} row(s) still name the subject after ${ERASE_CAS_ATTEMPTS} attempts`);
  }
  return { rowsTouched: touched };
}

registerSubjectEraser(eraseSubjectProposals);

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSubjectProposals`, matched the
 * SAME way (the tenant prefix scan, `owner.principal` equal to a key form).
 *  - `reviewableProposals`: each proposal the person accepted (and so owns): id,
 *    kind, state, title, when. The proposal is workspace content the eraser
 *    keeps; it is returned because it is what the person's name is attached to.
 * The artifact (an inert tool sequence, org content), rationale and source run
 * ids are left out. Read only.
 */
export async function exportSubjectProposals(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const out = (await proposals.listByPrefix(`${tenantId}::`))
    .filter((p) => p.owner.tenant === tenantId && p.owner.principal !== undefined && forms.has(p.owner.principal))
    .map((p) => ({
      id: p.id, kind: p.kind, state: p.state, ...(p.title !== undefined ? { title: p.title } : {}),
      ...(p.owner.workspace !== undefined ? { workspace: p.owner.workspace } : {}), principal: p.owner.principal,
      createdAt: p.createdAt, ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
    }));
  return out.length ? { reviewableProposals: out } : {};
}
registerSubjectExporter(exportSubjectProposals, { mirrors: ['eraseSubjectProposals'] });
