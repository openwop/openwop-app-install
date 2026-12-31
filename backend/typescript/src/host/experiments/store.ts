/**
 * ADR 0949 D1 — the experiment store: `experiments:experiment`, keyed
 * `tenant::orgId::experimentId`, with a tenant index. Every read is scoped to a
 * tenant and an org (a prefix on the key, never a cross-tenant scan), and a
 * by-id read in the wrong org is the same `null` as a missing row (ADR 0921 D3).
 */
import { DurableCollection } from '../hostExtPersistence.js';
import { declareCollection } from '../dataCatalog.js';
import { ERASED_USER_REF, subjectKeyForms } from '../subjectErasureRedaction.js';
import type { SubjectEraseReport } from '../subjectErasure.js';
import type { SubjectExportSections } from '../subjectExport.js';
import { OpenwopError } from '../../types.js';
import type { Experiment } from './types.js';

const key = (tenantId: string, orgId: string, experimentId: string): string => `${tenantId}::${orgId}::${experimentId}`;

const experiments = new DurableCollection<Experiment>(
  'experiments:experiment',
  (e) => key(e.tenantId, e.orgId, e.experimentId),
  undefined,
  (e) => e.tenantId,
);
declareCollection('experiments:experiment', { // ADR 1169 P2
  owner: 'host', description: 'One experiment of a page, funnel step or other surface: hypothesis, plan, arms, allocation epochs, status and lifecycle times, with the member who created it', tenantKey: 'indexed', pii: ['createdBy'], erasure: 'eraser', eraser: 'eraseExperimentCreatorSubject', retention: { kind: 'permanent', reason: 'the pre-registered experiment and its outcome are kept as the record of what was tested' },
});

export async function getExperimentRow(tenantId: string, orgId: string, experimentId: string): Promise<Experiment | null> {
  const e = await experiments.get(key(tenantId, orgId, experimentId));
  return e && e.tenantId === tenantId && e.orgId === orgId ? e : null;
}

/** One org's experiments, optionally on one surface. */
export async function listExperimentRows(tenantId: string, orgId: string, surface?: { kind: string; ref?: string }): Promise<Experiment[]> {
  const rows = await experiments.listByPrefix(`${tenantId}::${orgId}::`);
  return rows.filter((e) => e.tenantId === tenantId && e.orgId === orgId
    && (!surface || (e.surface.kind === surface.kind && (surface.ref === undefined || e.surface.ref === surface.ref))));
}

/** Every experiment of a tenant (tenant index; for erasure and export). */
export async function listTenantExperimentRows(tenantId: string): Promise<Experiment[]> {
  return (await experiments.listForTenantIndexed(tenantId)).filter((e) => e.tenantId === tenantId);
}

/** Every experiment of every tenant, one page at a time. Host sweeps only. */
async function* everyRow(pageSize: number): AsyncGenerator<Experiment> {
  let afterId: string | undefined;
  for (;;) {
    const page = await experiments.listByPrefixPage('', { ...(afterId !== undefined ? { afterId } : {}), limit: pageSize });
    yield* page.items;
    if (page.lastId === undefined) return;
    afterId = page.lastId;
  }
}

/** EXP-09 — every client with a running Decide experiment, across tenants, for the
 *  hourly split watch only. Paged, so one pass never holds the whole store; the
 *  rows' own tenant and org are returned, never a key's text. */
export async function listRunningDecideClients(pageSize = 200): Promise<Array<{ tenantId: string; orgId: string }>> {
  const seen = new Map<string, { tenantId: string; orgId: string }>();
  for await (const e of everyRow(pageSize)) {
    if (e.status !== 'running' || e.mode !== 'decide' || e.legacy === true || !e.plan) continue;
    seen.set(`${e.tenantId}\u0000${e.orgId}`, { tenantId: e.tenantId, orgId: e.orgId });
  }
  return [...seen.values()];
}

/** ADR 0949 D14 — the experiments, across tenants, that `due` picks: for the hourly
 *  pass only. Ids are returned, not rows, so one pass never holds the whole store. */
export async function listExperimentIdsWhere(due: (e: Experiment) => boolean, pageSize = 200): Promise<Array<{ tenantId: string; orgId: string; experimentId: string }>> {
  const out: Array<{ tenantId: string; orgId: string; experimentId: string }> = [];
  for await (const e of everyRow(pageSize)) if (due(e)) out.push({ tenantId: e.tenantId, orgId: e.orgId, experimentId: e.experimentId });
  return out;
}

export async function putExperimentRow(e: Experiment): Promise<void> {
  await experiments.put(e);
}

/** Insert only when absent (a migration must never overwrite a newer row). */
export async function insertExperimentRowIfAbsent(e: Experiment): Promise<boolean> {
  return experiments.putIfAbsent(e);
}

export async function deleteExperimentRow(tenantId: string, orgId: string, experimentId: string): Promise<boolean> {
  return experiments.delete(key(tenantId, orgId, experimentId));
}

/**
 * Read-modify-write under compare-and-swap (ADR 0949 P2a). `fn` returns the next
 * row, or `null` to leave the row as it is; it may throw a typed refusal. Null
 * when the row does not exist in this org. A lost race re-reads and re-applies.
 */
export async function mutateExperimentRow(
  tenantId: string, orgId: string, experimentId: string,
  fn: (current: Experiment) => Experiment | null,
): Promise<Experiment | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await getExperimentRow(tenantId, orgId, experimentId);
    if (!current) return null;
    const next = fn(current);
    if (!next) return current;
    if (await experiments.compareAndSwap(current, next)) return next;
  }
  throw new OpenwopError('conflict', 'The experiment changed while this update ran. Try again.', 409, { reason: 'concurrent_update' });
}

/**
 * ADR 1169/1170 CAT-9 — DSAR erasure of experiment creator attribution, owned by
 * the store. The experiment and its result are org data and are KEPT; a
 * `createdBy` naming the subject becomes `user:[erased]`, by compare-and-swap so a
 * concurrent lifecycle write is not lost. Before this, the only path was the cms
 * eraser (`erasePageExperimentSubject`), so a host without cms never erased it.
 * Both may run; each skips a row that no longer names the subject.
 */
export async function eraseExperimentCreatorSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 };
  const { forms } = subjectKeyForms(subjectKey);
  let rowsTouched = 0;
  for (const e of await listTenantExperimentRows(tenantId)) {
    if (!forms.has(e.createdBy)) continue;
    const next = await mutateExperimentRow(tenantId, e.orgId, e.experimentId, (cur) => (forms.has(cur.createdBy) ? { ...cur, createdBy: ERASED_USER_REF } : null));
    if (next && next.createdBy === ERASED_USER_REF) rowsTouched += 1;
  }
  return { rowsTouched };
}

/** ADR 1170 — the read twin of `eraseExperimentCreatorSubject`: the experiments
 *  the person created (id, org, name, surface, status, when). Read only. */
export async function exportExperimentCreatorSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const out = (await listTenantExperimentRows(tenantId))
    .filter((e) => forms.has(e.createdBy))
    .map((e) => ({ experimentId: e.experimentId, orgId: e.orgId, name: e.name, surface: e.surface, status: e.status, createdBy: e.createdBy }));
  return out.length ? { experimentsCreated: out } : {};
}
