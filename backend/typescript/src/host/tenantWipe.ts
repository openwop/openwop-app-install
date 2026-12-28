/**
 * Issue 7539 — the steps that delete everything one tenant owns, in the one order that
 * works. Shared by a person deleting their account (`routes/account.ts`) and an operator
 * removing a whole tenant (`tenantRemoval.ts`), so the two cannot drift apart.
 *
 * The caller has made its own refusals, the legal hold among them. The hold is read once
 * more here, right before the first delete: the hold's own row goes with the tenant. Every
 * step is safe to run again (ADR 1191 D4), so a wipe that failed half-way is retried whole.
 */
import type { Storage } from '../storage/storage.js';
import { OpenwopError } from '../types.js';
import { createLogger } from '../observability/logger.js';
import { clearTenantSecretCache } from '../byok/secretResolver.js';
import { eraseTenantOwnedUsage } from '../providers/managedProvider.js';
import { getRetentionHold } from './retentionHold.js';
import { purgeTenantHostExt } from './hostExtPersistence.js';
import { purgeTenantKanban } from './kanbanService.js';
import { purgeTenantDurableSurfaces } from './durable/durableQueue.js';
import { purgeTenantVectors } from './vector/vectorTenantPurge.js';
import { purgeTenantOverrides } from './featureToggles/service.js';
import { deletableOwnedWorkflowIds, purgeTenantOwnedWorkflowDefs } from './workflowOwnership.js';
import { deleteRegisteredWorkflow } from './workflowsRegistry.js';
import { purgeApprovalIndexForTenant } from './approvalService.js';
import { purgeTenantSubjectExports } from './subjectExportLink.js';
import type { TeardownProgressRecorder } from './tenantTeardownWalk.js';

const log = createLogger('host.tenantWipe');

export async function purgeTenantEverywhere(storage: Storage, tenantId: string, progress: TeardownProgressRecorder) {
  const hold = await getRetentionHold(tenantId);
  if (hold) throw new OpenwopError('legal_hold', 'A legal hold was set, so this data cannot be deleted. Lift the hold first.', 409, { held: true, since: hold.createdAt });
  // Wipe Postgres rows first (transactional). The KMS-wrapped DEKs
  // for this tenant become orphaned blobs; without the row in
  // byok_secrets there's no way to recover the plaintext.
  // ADR 0697 follow-up — see `eraseTenantOwnedUsage`: the introspection
  // inside `deleteAllTenantData` matches `tenant_id` EXACTLY, so this
  // tenant's participants' hashed usage buckets are invisible to it.
  await eraseTenantOwnedUsage(storage, tenantId);
  await progress.step('usage-buckets');
  const counts = await storage.deleteAllTenantData(tenantId);
  await progress.step('sql-tables');
  // Drop in-process plaintext cache entries — the rows are already
  // gone via the cascade above; we only need to invalidate caches.
  clearTenantSecretCache(tenantId);
  await progress.step('secret-cache');

  // ADR 0284 — the host-extension half. `deleteAllTenantData` covers the SQL
  // engine tables; the tenant's BUSINESS data (CRM, commerce, boards, agents,
  // conversations meta, …) lives in `host_ext_kv` and previously survived
  // account deletion as ~180 collections of orphans (DATA-ASSESSMENT RI-1).
  // KT-D1 — kanban FIRST: cards have no top-level tenantId (tenant is
  // derivable only via their board), so they must cascade board→card
  // BEFORE the generic walk deletes the board rows and strands them.
  const kanban = await purgeTenantKanban(tenantId);
  await progress.step('kanban');

  // ADR 0473 (grade-data D1) — the tenant's authored workflow DEFINITIONS
  // live under `wfreg:` (no JSON tenantId), outside every generic walk;
  // without this, agent-composed draft bodies survive account deletion.
  // MUST run before the hostext purge below deletes the ownership rows
  // this reads. Defs shared with another tenant (dual-ownership edge) are
  // kept; this tenant's ownership rows are removed either way.
  // ADR 1191 grade fix W3WF-3 — the ids this purge will delete, read first,
  // so the compare can probe their `wfreg:` rows afterwards. Best-effort.
  const ownedWorkflowIds = await deletableOwnedWorkflowIds(tenantId).catch(() => undefined);
  const ownedDefs = await purgeTenantOwnedWorkflowDefs(tenantId, deleteRegisteredWorkflow);
  await progress.step('owned-workflow-defs');

  // ADR 0473 (grade-data D2) — the approvals (tenant, status) index rows
  // carry no JSON tenantId either; the tenant is their key prefix.
  const approvalIx = await purgeApprovalIndexForTenant(tenantId);
  await progress.step('approval-index');

  const purgedNamespaces: string[] = [];
  // ADR 1191 review M3 — each purged namespace is also a heartbeat, so a long
  // hostext walk does not read as stalled (throttled to one write per 30 s).
  const hostExt = await purgeTenantHostExt(tenantId, { onPurged: (ns) => { purgedNamespaces.push(ns); progress.heartbeat(); } });
  await progress.step('hostext');

  // GRADE-DATA 2026-07-17 (ADR 0395 batch) — the DURABLE bus/queue keyspace
  // (`hostsurf:*`) embeds the tenant but sits OUTSIDE the `hostext:` walk;
  // purge it too or queued/dead-lettered payloads survive account deletion.
  // Best-effort: a host without the durable backend bound has nothing here.
  let durableSurfaceRows = 0;
  try { durableSurfaceRows = await purgeTenantDurableSurfaces(tenantId); } catch { /* durable backend unbound */ }
  await progress.step('durable-surfaces');

  // KB-2 — the VECTOR MIRROR. `deleteAllTenantData` enumerates tables whose column
  // is literally `tenant_id`; `host_vectors` names it `tenant`, so the pgvector
  // mirror was never reached — and it may sit on a separate DSN entirely
  // (`OPENWOP_VECTOR_PG_DSN`). KB chunk rows carry the chunk's FULL TEXT in
  // `metadata`, so on a pgvector deployment a deleted tenant's document text
  // survived account deletion forever. Each backend registers its own purger
  // (`host/vector/vectorTenantPurge.ts`); a backend that FAILS is named in the
  // result and logged rather than folded into the success count.
  const vectors = await purgeTenantVectors(tenantId);
  if (vectors.failed.length > 0) {
    log.error('tenant wipe: vector mirror not fully reclaimed', { tenantId, backends: vectors.failed });
  }
  await progress.step('vectors');

  // ADR 1170 P3 (review of #7128) — a stored access export is a full copy of
  // the person's data in the blob backend, outside every tenant walk above.
  // Delete every one under this personal tenant now, not at its expiry.
  const storedExports = await purgeTenantSubjectExports(tenantId);
  // ADR 0292 — strip this tenant's per-tenant feature-toggle overrides. Those
  // live INSIDE the shared, toggle-id-keyed config rows (not tenant-owned
  // rows), so `purgeTenantHostExt`'s tenant walk can't reach them; without
  // this they linger forever (e.g. everything `provision-demo` enabled).
  const toggleOverrides = await purgeTenantOverrides(tenantId);
  await progress.step('toggle-overrides');
  return { counts, kanban, ownedWorkflowIds, ownedDefs, approvalIx, purgedNamespaces, hostExt, durableSurfaceRows, vectors, storedExports, toggleOverrides };
}

export type TenantWipeResult = Awaited<ReturnType<typeof purgeTenantEverywhere>>;
