/**
 * Per-tenant workflow ownership index (ADR 0163 Phase 1 — the security gate).
 *
 * The workflow REGISTRY (`workflowsRegistry.ts`) is a GLOBAL by-id store — its job
 * is to resolve a `workflowId` to a definition on any instance for run/`:fork`/
 * agent/project dispatch (workflowIds are globally unique). It is deliberately NOT
 * tenant-scoped, so it must never back a per-tenant "your workflows" listing
 * directly — doing so would leak every tenant's workflows to every other tenant.
 *
 * This module is the **ownership/authz layer OVER** the global registry: a durable
 * index keyed by `${tenantId}:${workflowId}` recording which tenant owns a workflow
 * (+ minimal list metadata so the dashboard renders without N registry reads). The
 * registry stays the resolver; this gates the list + delete. Pure read-model —
 * zero replay impact (it never resolves a run).
 *
 * `tenantId` is the isolation boundary the auth middleware already computes
 * (`anon:<sid>` for anonymous sessions, `ws:<id>`/personal for signed-in) — so
 * anon callers are isolated per session and workspace members share a workspace's
 * workflows (matching CRM/projects scoping).
 *
 * @see docs/adr/0155-workflow-pack-templates.md (R1–R5)
 * @see src/host/workflowsRegistry.ts (the global by-id resolver this layers over)
 */

import { defineCollection } from './dataCatalog.js';
import { isHostExtPersistenceInitialized } from './hostExtPersistence.js';
import { createLogger } from '../observability/logger.js';
import { OpenwopError } from '../types.js';
import { getRegisteredWorkflowAsync, getRegisteredWorkflow } from './workflowsRegistry.js';
import { registerCredentialRefConsumer } from './credentialRefRegistry.js';
// NOTE: this is a CYCLE — `chainBackedWorkflows` imports `recordOwnership` from here.
// Both directions are used only INSIDE functions at runtime, never at module top
// level, so the live bindings are populated by the time either is called. That is
// asserted, not assumed: `workflow-author-builtin-guard.test.ts` calls
// `isBuiltinWorkflowId` on a chain-backed id, which is exactly the path that would
// throw or return undefined if the cycle bit.
import { getChainBackedWorkflow } from './chainBackedWorkflows.js';

// ADR 0794 D2 — the shared-id predicates live beside the mint (`workflowId.ts`),
// because they are an authorization rule that depends on the id grammar.
export { PUBLIC_WORKFLOW_ID, SHARED_WORKFLOW_ID, isSharedWorkflowId } from './workflowId.js';
import { isSharedWorkflowId, isSingleOwnerWorkflowId } from './workflowId.js';

const log = createLogger('host.workflowOwnership');

export interface WorkflowOwnershipRecord {
  /** `${tenantId}:${workflowId}` */
  key: string;
  tenantId: string;
  workflowId: string;
  /** List-render metadata (avoids N+1 registry reads on the scoped list). */
  name?: string;
  nodeCount: number;
  createdAt: string;
  /** Refreshed on every (re-)save so the dashboard can show "Updated …". */
  updatedAt: string;
  /** ADR 0369 — denormalized lifecycle (same rationale as name/nodeCount:
   *  the scoped list renders without N registry reads). Source of truth is
   *  `definition.metadata.lifecycle`; refreshed on save + lifecycle verbs. */
  transient?: boolean;
  archivedAt?: string;
  /** ADR 0474 — the revision hash the promote verb published (publish=pin).
   *  Absent until first promote; preserved across metadata refreshes. */
  publishedRevision?: string;
  /** ADR 0596 (`WFAC-9` / `WFAU-2`) — model provenance, denormalized for the
   *  same reason as name/nodeCount: the scoped list projects from THESE rows
   *  precisely to avoid N registry reads, so provenance that lives only in
   *  `definition.metadata.authoring` cannot reach the surface that needs it.
   *  STICKY like `publishedRevision`: a later save from another lane (the
   *  builder's autosave, a revision restore) omits it and MUST NOT erase it —
   *  a machine-authored workflow does not stop being machine-authored because
   *  a human edited it. */
  authoredVia?: string;
  /** ADR 0913 — a feature-owned label (`<feature>:<id>`, e.g. `bookai:<org>:<book>`)
   *  stamped at `from-chain` so the feature can later find, and erase, exactly
   *  the workflows (and through them the runs) it created for one subject.
   *  STICKY like `authoredVia`: a later save omits it and MUST NOT erase it. */
  subject?: string;
  /** ADR 1132 — the CLIENT org this definition is for (a non-root org of the
   *  tenant). Set by the instantiate lane, or once by a root admin (D6).
   *  STICKY and SET-ONCE: a later save omits it and MUST NOT erase it, and no
   *  path changes it. Read through `host/workflowClientAccess.ts` only. */
  clientOrgId?: string;
  /** ADR 0770 D3 — for a sub-chain child co-registered by `from-chain`: the
   *  revision hash of the definition the HOST minted. A later instantiation
   *  compares the head against it — equal ⇒ pristine, safe to refresh with a
   *  fresh expansion; different ⇒ the user edited it, reuse it untouched.
   *  STICKY like `publishedRevision`: only the mint lane sets it. */
  mintedRevision?: string;
  /** ADR 0789 — set on a copy-on-write fork of a SHARED definition: the shared id
   *  it was forked from. STICKY (only the fork lane sets it). Lets a re-seed see
   *  that this tenant already holds its own copy and skip the shared one, instead
   *  of listing an "X" beside the tenant's edited "X". */
  forkedFrom?: string;
  /** ADR 0163 (the picker-templates ADR) — the chain template this workflow was
   *  instantiated from (`metadata.expandedFrom.chainId`, denormalized for the
   *  same reason as `authoredVia`: the scoped list projects from these rows).
   *  Lets the chat `/` picker show an owned copy instead of offering the
   *  template again. STICKY: only the instantiate lane sets it. */
  fromChainId?: string;
  /** ADR 0789 — on the SHARED id's row: the fork this tenant's first edit claimed
   *  (a compare-and-swap, so two concurrent first saves converge on ONE fork).
   *  Preserved across refreshes; only `claimForkOf` sets it. */
  forkedTo?: string;
  /** ADR 0789 — on a FORK's row: fork hooks that threw, so their references still
   *  point at the shared id. Re-run on the fork's next save; cleared when they
   *  all succeed. Only `setRepointPending` writes it. */
  repointPending?: string[];
}

/** Metadata captured at ownership time for cheap listing. */
export interface OwnershipMeta {
  name?: string;
  nodeCount: number;
  transient?: boolean;
  archivedAt?: string;
  /** ADR 0474 — set by the promote verb; omitted meta preserves the existing value. */
  publishedRevision?: string;
  /** ADR 0596 — set by the workflow-author write lane; omitted meta preserves it. */
  authoredVia?: string;
  /** ADR 0770 D3 — set by the from-chain child mint lane; omitted meta preserves it. */
  mintedRevision?: string;
  /** ADR 0789 — set by the shared-definition fork lane; omitted meta preserves it. */
  forkedFrom?: string;
  /** The picker-templates ADR — set by the instantiate lane; omitted meta preserves it. */
  fromChainId?: string;
  /** ADR 0913 — set by `from-chain` when the caller names a subject; omitted meta preserves it. */
  subject?: string;
  /** ADR 1132 — set by the instantiate lane; omitted meta preserves it, and an
   *  existing stamp is never replaced. */
  clientOrgId?: string;
}

const store = defineCollection<WorkflowOwnershipRecord>({
  name: 'workflow:ownership',
  idOf: (r) => r.key,
  tenantOf: (r) => r.tenantId,
  owner: 'host',
  description: 'Which tenant owns a registered workflow definition, so it shows in the builder and the / picker',
  tenantKey: 'indexed',
  pii: [],
  erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'kept for as long as the workflow exists; removed with it' },
  references: [{ field: 'workflowId', target: 'wfreg', onDelete: 'cascade' }],
  // ADR 1182 P5 (DOC-7) — the row shape, checked on every write (warn outside the
  // test runner). Mirrors `WorkflowOwnershipRecord`; a new field needs a line here.
  schema: {
    type: 'object',
    required: ['key', 'tenantId', 'workflowId', 'nodeCount', 'createdAt', 'updatedAt'],
    additionalProperties: false,
    properties: {
      key: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      workflowId: { type: 'string', minLength: 1 },
      name: { type: 'string' },
      nodeCount: { type: 'integer', minimum: 0 },
      createdAt: { type: 'string', minLength: 1 },
      updatedAt: { type: 'string', minLength: 1 },
      transient: { type: 'boolean' },
      archivedAt: { type: 'string' },
      publishedRevision: { type: 'string' },
      authoredVia: { type: 'string' },
      subject: { type: 'string' },
      clientOrgId: { type: 'string' },
      mintedRevision: { type: 'string' },
      forkedFrom: { type: 'string' },
      fromChainId: { type: 'string' },
      forkedTo: { type: 'string' },
      repointPending: { type: 'array', items: { type: 'string' } },
    },
  },
});

const ownKey = (tenantId: string, workflowId: string): string => `${tenantId}:${workflowId}`;
const tenantPrefix = (tenantId: string): string => `${tenantId}:`;

/** Record (idempotent upsert) that `tenantId` owns `workflowId`. Re-registering
 *  preserves the original `createdAt`; only the list metadata refreshes. */
export async function recordOwnership(
  tenantId: string,
  workflowId: string,
  meta: OwnershipMeta,
  now: Date = new Date(),
): Promise<void> {
  const key = ownKey(tenantId, workflowId);
  const iso = now.toISOString();
  // ADR 0482 grade-fix H2 — CAS loop (matches setPublishedRevision). A blind
  // get→put here captured `publishedRevision` at read time and could clobber
  // a concurrent environments pin-restore (setPublishedRevision's CAS win),
  // OR omit the key entirely when its read saw undefined — silently reverting
  // production launches after a "green" apply (the exact B4 half-truth ADR
  // 0479 closes). Both pin writers now compare-and-swap on the same row, so
  // neither can lose. Re-read `publishedRevision` INSIDE the loop so a pin set
  // between our reads is preserved.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await store.get(key);
    const next: WorkflowOwnershipRecord = {
      key,
      tenantId,
      workflowId,
      ...(meta.name !== undefined ? { name: meta.name } : {}),
      ...(meta.transient !== undefined ? { transient: meta.transient } : {}),
      ...(meta.archivedAt !== undefined ? { archivedAt: meta.archivedAt } : {}),
      // ADR 0474 — publish pin: sticky across ordinary saves (only promote sets it).
      ...((meta.publishedRevision ?? existing?.publishedRevision) !== undefined
        ? { publishedRevision: meta.publishedRevision ?? existing?.publishedRevision }
        : {}),
      // ADR 0596 — provenance: sticky, same rule (only the authoring lane sets it).
      ...((meta.authoredVia ?? existing?.authoredVia) !== undefined
        ? { authoredVia: meta.authoredVia ?? existing?.authoredVia }
        : {}),
      // ADR 0770 D3 — sticky, same rule (only the from-chain child mint sets it).
      ...((meta.mintedRevision ?? existing?.mintedRevision) !== undefined
        ? { mintedRevision: meta.mintedRevision ?? existing?.mintedRevision }
        : {}),
      ...((meta.forkedFrom ?? existing?.forkedFrom) !== undefined
        ? { forkedFrom: meta.forkedFrom ?? existing?.forkedFrom }
        : {}),
      ...((meta.fromChainId ?? existing?.fromChainId) !== undefined
        ? { fromChainId: meta.fromChainId ?? existing?.fromChainId }
        : {}),
      ...((meta.subject ?? existing?.subject) !== undefined
        ? { subject: meta.subject ?? existing?.subject }
        : {}),
      // ADR 1132 — set-once: an existing stamp wins over anything a caller passes.
      ...((existing?.clientOrgId ?? meta.clientOrgId) !== undefined
        ? { clientOrgId: existing?.clientOrgId ?? meta.clientOrgId }
        : {}),
      ...(existing?.forkedTo !== undefined ? { forkedTo: existing.forkedTo } : {}),
      ...(existing?.repointPending !== undefined ? { repointPending: existing.repointPending } : {}),
      nodeCount: meta.nodeCount,
      createdAt: existing?.createdAt ?? iso,
      updatedAt: iso,
    };
    if (await store.compareAndSwap(existing ?? null, next)) return;
  }
  // Persistent contention (rare) — a last-writer put keeps the write live;
  // the pin's own CAS writer is the authority that must never lose.
  const existing = await store.get(key);
  await store.put({
    key, tenantId, workflowId,
    ...(meta.name !== undefined ? { name: meta.name } : {}),
    ...(meta.transient !== undefined ? { transient: meta.transient } : {}),
    ...(meta.archivedAt !== undefined ? { archivedAt: meta.archivedAt } : {}),
    ...((meta.publishedRevision ?? existing?.publishedRevision) !== undefined
      ? { publishedRevision: meta.publishedRevision ?? existing?.publishedRevision }
      : {}),
    ...((meta.authoredVia ?? existing?.authoredVia) !== undefined
      ? { authoredVia: meta.authoredVia ?? existing?.authoredVia }
      : {}),
    ...((meta.mintedRevision ?? existing?.mintedRevision) !== undefined
      ? { mintedRevision: meta.mintedRevision ?? existing?.mintedRevision }
      : {}),
    ...((meta.forkedFrom ?? existing?.forkedFrom) !== undefined
      ? { forkedFrom: meta.forkedFrom ?? existing?.forkedFrom }
      : {}),
    ...((meta.fromChainId ?? existing?.fromChainId) !== undefined
      ? { fromChainId: meta.fromChainId ?? existing?.fromChainId }
      : {}),
    ...((meta.subject ?? existing?.subject) !== undefined
      ? { subject: meta.subject ?? existing?.subject }
      : {}),
    ...((existing?.clientOrgId ?? meta.clientOrgId) !== undefined
      ? { clientOrgId: existing?.clientOrgId ?? meta.clientOrgId }
      : {}),
    ...(existing?.forkedTo !== undefined ? { forkedTo: existing.forkedTo } : {}),
    ...(existing?.repointPending !== undefined ? { repointPending: existing.repointPending } : {}),
    nodeCount: meta.nodeCount,
    createdAt: existing?.createdAt ?? iso,
    updatedAt: iso,
  });
}

/** ADR 0479 — the environments workflow-pins domain's restore seam: point an
 *  EXISTING ownership row's publish pin at a revision. Fail-closed: never
 *  creates a row (an unknown/foreign workflowId is the caller's per-item
 *  error), and there is deliberately NO clear variant — the domain restores
 *  apply-only (clearing a pin would flip production launches back to head).
 *  The promote route keeps `recordOwnership`'s sticky-merge path. */
export async function setPublishedRevision(
  tenantId: string,
  workflowId: string,
  revisionHash: string,
): Promise<boolean> {
  const key = ownKey(tenantId, workflowId);
  // Code-review H1 — CAS loop (the environments setProtection pattern): a
  // plain get→put here raced the builder autosave's recordOwnership sticky
  // merge, which could resurrect the OLD pin after a "green" apply (the
  // silently-wrong-revision failure this seam exists to prevent), and the
  // reverse put could clobber a concurrent rename/archive.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await store.get(key);
    if (!existing) return false;
    if (existing.publishedRevision === revisionHash) return true; // idempotent
    const next = { ...existing, publishedRevision: revisionHash, updatedAt: new Date().toISOString() };
    if (await store.compareAndSwap(existing, next)) return true;
  }
  return false; // persistent contention — the caller reports a named failure
}

/**
 * ADR 0789 — claim the fork of `sharedId` for `tenantId`: compare-and-swap
 * `forkedTo` onto the tenant's ownership row of the shared id. Returns the fork id
 * that won (the candidate, or an earlier claimant's), or `null` when the tenant no
 * longer owns the shared id (a concurrent fork already completed and removed it).
 */
export async function claimForkOf(tenantId: string, sharedId: string, candidateId: string): Promise<string | null> {
  const key = ownKey(tenantId, sharedId);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await store.get(key);
    if (!existing) return null;
    if (existing.forkedTo) return existing.forkedTo;
    if (await store.compareAndSwap(existing, { ...existing, forkedTo: candidateId })) return candidateId;
  }
  const settled = await store.get(key);
  return settled?.forkedTo ?? null;
}

/** ADR 0789 — record (or clear, with an empty list) the fork hooks still owed on a
 *  fork's row. CAS so a concurrent save's `recordOwnership` is never clobbered. */
export async function setRepointPending(tenantId: string, workflowId: string, pending: readonly string[]): Promise<void> {
  const key = ownKey(tenantId, workflowId);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await store.get(key);
    if (!existing) return;
    const { repointPending: _prior, ...rest } = existing;
    const next: WorkflowOwnershipRecord = pending.length > 0 ? { ...rest, repointPending: [...pending] } : rest;
    if (await store.compareAndSwap(existing, next)) return;
  }
}

/** The workflows owned by one tenant (newest first) — list-metadata only. */
/** ADR 1132 D6 — stamp an EXISTING, unstamped ownership row with its client,
 *  once (compare-and-swap). `missing` when the tenant owns no such workflow;
 *  `already` when it carries a stamp (the same org or another: never replaced). */
export async function stampOwnershipClientOnce(tenantId: string, workflowId: string, clientOrgId: string): Promise<'stamped' | 'missing' | 'already'> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await store.get(ownKey(tenantId, workflowId));
    if (!existing) return 'missing';
    if (existing.clientOrgId !== undefined) return 'already';
    if (await store.compareAndSwap(existing, { ...existing, clientOrgId })) return 'stamped';
  }
  throw new OpenwopError('conflict', 'The workflow changed while it was being stamped; try again.', 409, { workflowId });
}

export async function listOwned(tenantId: string): Promise<WorkflowOwnershipRecord[]> {
  const rows = await store.listByPrefix(tenantPrefix(tenantId));
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** ADR 0913 — the tenant's workflows carrying one feature subject label. A
 *  per-tenant prefix read of the ownership rows (the same read the builder's
 *  list makes on every load), never a cross-tenant scan. */
export async function listOwnedBySubject(tenantId: string, subject: string): Promise<WorkflowOwnershipRecord[]> {
  if (!subject) return [];
  return (await listOwned(tenantId)).filter((r) => r.subject === subject);
}

/** ADR 0913 — the label grammar: a lowercase feature prefix, a colon, then an
 *  id of up to 200 safe characters. Validated at the route boundary. */
export const WORKFLOW_SUBJECT_PATTERN = /^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9:._-]{1,200}$/;

/** A workflow name unique among the tenant's owned workflows: returns `base`
 *  if free, else `base-2`, `base-3`, … — so instantiating the same template
 *  twice yields "Daily Executive Briefing", "Daily Executive Briefing-2", … */
export async function uniqueOwnedName(tenantId: string, base: string): Promise<string> {
  const taken = new Set((await listOwned(tenantId)).map((r) => r.name));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** The ownership record iff `tenantId` owns `workflowId` (the IDOR guard). */
export async function getOwned(tenantId: string, workflowId: string): Promise<WorkflowOwnershipRecord | null> {
  return store.get(ownKey(tenantId, workflowId));
}

/** Whether purging `tenantId` deletes this definition, or only its ownership row. */
async function purgeDeletesDef(tenantId: string, workflowId: string): Promise<boolean> {
  if (isSharedWorkflowId(workflowId)) return false;
  return isSingleOwnerWorkflowId(workflowId) || !(await isAuthoredByOtherTenant(tenantId, workflowId));
}

/** ADR 0473 (grade-data D1) — tenant-teardown purge of the tenant's authored
 *  workflow DEFINITIONS. Registry rows live under `wfreg:` (not `hostext:`,
 *  no JSON tenantId), so the generic teardown walk never reaches them and
 *  agent-composed draft bodies — exactly the "may embed user prose" class the
 *  redactor residual names — would survive account deletion. Deletes a def
 *  only when NO other tenant also owns the id (the dual-ownership edge), except
 *  an id that can only have one owner: its definition goes with either row;
 *  ownership rows themselves are removed for this tenant either way (their
 *  store is hostext-purged too — this keeps ordering-independence). MUST run
 *  BEFORE `purgeTenantHostExt`, which deletes the ownership rows this reads. */
export async function purgeTenantOwnedWorkflowDefs(
  tenantId: string,
  deleteDef: (workflowId: string) => void,
): Promise<{ defsDeleted: number; ownershipRows: number }> {
  const owned = await listOwned(tenantId);
  let defsDeleted = 0;
  for (const row of owned) {
    // ADR 0789 — a SHARED definition is never this tenant's to delete, even when
    // it is the last owner: tenants that forked away (or were retracted) still
    // have runs stamped with the id, and the deletion cascade drops every
    // tenant's revisions. Only this tenant's ownership row goes.
    if (await purgeDeletesDef(tenantId, row.workflowId)) {
      deleteDef(row.workflowId);
      defsDeleted += 1;
    }
    await store.delete(ownKey(tenantId, row.workflowId));
  }
  return { defsDeleted, ownershipRows: owned.length };
}

/**
 * ADR 1191 grade fix W3WF-3 — the workflow ids `purgeTenantOwnedWorkflowDefs`
 * WILL delete for `tenantId` (the one rule both ask is `purgeDeletesDef`),
 * read BEFORE the purge. The teardown compare then probes each `wfreg:` row:
 * one still there after the teardown is a leftover the ownership purge alone
 * would hide. Read-only.
 */
export async function deletableOwnedWorkflowIds(tenantId: string): Promise<string[]> {
  const out: string[] = [];
  for (const row of await listOwned(tenantId)) {
    if (await purgeDeletesDef(tenantId, row.workflowId)) out.push(row.workflowId);
  }
  return out;
}

/** ADR 0473 (grade-data D4) — every ownership row grouped by workflowId, for
 *  the transient-GC's legal-hold check (one full list per retention tick, over
 *  a store bounded by authored-workflow volume — never a hot path). */
export async function allOwnershipByWorkflow(): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  for (const row of await store.list()) {
    const tenants = map.get(row.workflowId) ?? [];
    tenants.push(row.tenantId);
    map.set(row.workflowId, tenants);
  }
  return map;
}

/** True iff SOME tenant has authored `workflowId` (2026-07 vuln-scan M7). Lets a
 *  read distinguish a tenant-authored def (owner-only) from an UN-owned public
 *  fixture / premade template (openwop-app.uppercase, tmpl.*), which stay public.
 *  Narrowed in the database (`ownersOf`) — this table grows with every tenant
 *  and the read is on request paths, so it must not materialize the table. */
export async function isAuthoredByAnyTenant(workflowId: string): Promise<boolean> {
  return (await ownersOf(workflowId)).length > 0;
}

/**
 * Every ownership row for ONE `workflowId`, across tenants (EVID-1). The key is
 * `${tenantId}:${workflowId}` and the only index is by tenant, so the by-workflow
 * question used to be answered with `store.list()` — the whole table, on every
 * by-id read of a workflow the caller does not own. The row's JSON carries the
 * id verbatim, so the database narrows to the rows that contain it and the exact
 * `workflowId ===` test below decides (ids are prefixes of each other, and a
 * tenant id can contain one — a containing row is only a candidate).
 */
async function ownersOf(workflowId: string): Promise<WorkflowOwnershipRecord[]> {
  return store.listContainingText(workflowId, (r) => r.workflowId === workflowId);
}

/** ORS-4 — the tenants holding an ownership row for `workflowId` (one narrowed
 *  read, `ownersOf`), for the orphan scan's cross-tenant check. */
export async function workflowOwnerTenants(workflowId: string): Promise<string[]> {
  return (await ownersOf(workflowId)).map((r) => r.tenantId);
}

/** Every workflowId owned by SOME tenant, materialized in ONE scan — so a
 *  listing can partition the (host-global) registry into "authored by a tenant"
 *  vs BUILT-IN without paying an O(rows) ownership scan per id. */
export async function authoredWorkflowIds(): Promise<Set<string>> {
  return new Set((await store.list()).map((r) => r.workflowId));
}

/** A workflowId is a BUILT-IN when it is registered on this host yet owned by
 *  NO tenant — the host's own system / example / premade-template definitions
 *  (registered at boot via `registerWorkflow` with no ownership row). Built-ins
 *  are readable + extensible by every tenant (a `get` grounds a revision on
 *  them), but an authoring WRITE must never overwrite one — doing so would
 *  poison a shared definition for every tenant (the ADR 0440 P4 hole the
 *  `isWriteProtected` route guard closes). This is the authz layer's read of the
 *  registry it sits over — a point lookup, never a run resolution. */
export async function isBuiltinWorkflowId(workflowId: string): Promise<boolean> {
  // ADR 0703 D5 — BOTH host registries. This asked only `getRegisteredWorkflowAsync`
  // (the raw registry), and chain-backed definitions live in `chainBackedWorkflows`'
  // own one. So the ADR 0701/0703 pin-site drains made their workflows invisible HERE
  // too, not just to the route guard: `workflowAuthorService.ts:257` uses this to 409
  // an overwrite of a host built-in, so the AI workflow AUTHOR could overwrite
  // `openwop-app.scheduled-chat.turn` / `openwop-app.channel.turn`.
  //
  // Found by sweeping every reader of the raw registry after the route-guard hole
  // (D4) — one predicate was fixed and this was the second. The lane's own comment
  // above D4's fix warns about exactly this asymmetry: "curation was enforced on the
  // doors a HUMAN uses and skipped on the doors a MODEL uses".
  if (!(await getRegisteredWorkflowAsync(workflowId)) && !getChainBackedWorkflow(workflowId)) return false;
  return !(await isAuthoredByAnyTenant(workflowId));
}

/**
 * Whether `workflowId` is owned by SOME tenant OTHER than `tenantId` (ADR 0440
 * P4). The authz guards call this on request paths (a by-id read of an un-owned
 * workflow, the 1.5s autosave), so it reads only that workflow's rows.
 *
 * CORRECTED 2026-10-02 (EVID-1): this comment used to say it "short-circuits on
 * the first foreign owner instead of materializing the whole list". It did the
 * opposite — `for (… of await store.list())` materialized the whole table and
 * then stopped early in memory.
 */
export async function isAuthoredByOtherTenant(tenantId: string, workflowId: string): Promise<boolean> {
  return (await ownersOf(workflowId)).some((r) => r.tenantId !== tenantId);
}

/**
 * ADR 0823 D1 — THE cross-tenant predicate for a workflow id: `true` when
 * `tenantId` must neither read nor EXECUTE it, because another tenant owns it.
 *
 * - a SHARED id (ADR 0789) is one definition every tenant runs — never foreign;
 * - an id derived from one workspace (`isSingleOwnerWorkflowId`) — foreign when any
 *   other tenant holds a row, even beside the caller's own. It has one rightful
 *   owner, so with two rows nobody runs it until one is gone;
 * - an id the tenant owns — never foreign (point lookup, the common case);
 * - otherwise foreign iff some OTHER tenant owns it. An UNOWNED id (host system
 *   workflows, catalog source A, conformance fixtures) stays open to everyone.
 *
 * The launch funnel (`resolveLaunchDefinition.ts`), `resolveRunDefinition` and
 * the M7 read guard (`routes/workflows.ts` `isForeignOwned`) all ask THIS, so a
 * definition a tenant cannot read is one it cannot run (the gap ADR 0823 closed:
 * `POST /runs` with another tenant's id ran it, keys and all).
 *
 * D5 — fails CLOSED by THROWING, never by answering. A store error propagates,
 * so each caller takes its error path (500, retry) instead of concluding the
 * workflow is gone — a `true` here would make a resume, an interrupt decision or
 * the dispatch sweeper treat a database blip as a permanent "workflow not found".
 * The one non-throwing exception is a TEST process that never initialised
 * host-ext persistence (executor-arm unit tests): no rows exist, so nothing is
 * foreign. Outside tests an unbound store throws like every other host-ext read.
 */
export async function isWorkflowForeignTo(tenantId: string, workflowId: string): Promise<boolean> {
  if (isSharedWorkflowId(workflowId)) return false;
  if (!isHostExtPersistenceInitialized() && (process.env.VITEST || process.env.NODE_ENV === 'test')) return false;
  try {
    if (!isSingleOwnerWorkflowId(workflowId) && await getOwned(tenantId, workflowId)) return false;
    return await isAuthoredByOtherTenant(tenantId, workflowId);
  } catch (err) {
    log.error('workflow_ownership_check_failed', {
      tenantId, workflowId, error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/** Drop the ownership record (after the registry definition is deleted). */
/** ADR 0371 P4 (the ADR 0369 GC) — drop EVERY tenant's ownership row for a
 *  definition the GC is hard-deleting (rare, small: runs only for archived
 *  transient defs with zero remaining runs). */
export async function removeOwnershipByWorkflowId(workflowId: string): Promise<number> {
  let removed = 0;
  for (const r of await ownersOf(workflowId)) {
    if (await store.delete(r.key)) removed += 1;
  }
  return removed;
}

export async function removeOwnership(tenantId: string, workflowId: string): Promise<boolean> {
  return store.delete(ownKey(tenantId, workflowId));
}

// ADR 0499 — a workflow node may pin a BYOK ref in `config.credentialRef`
// (executor/types.ts). Migrated here from the hand-kept list in
// `routes/adminVault.ts` so it rides the same registry as every other holder.
// Bounded by the tenant's OWN authored workflows via the ownership index, so
// this is a point-lookup per owned id, not a registry scan.
registerCredentialRefConsumer({
  id: 'workflow:node-config',
  async describe(tenantId, ref) {
    const out: string[] = [];
    for (const row of await listOwned(tenantId)) {
      const def = getRegisteredWorkflow(row.workflowId);
      if (!def) continue;
      for (const node of def.nodes ?? []) {
        // `config` is `Record<string, unknown>`, so the member read is already
        // `unknown` — no cast needed to narrow it.
        if (node.config?.credentialRef === ref) {
          out.push(`workflow \`${row.name}\` node \`${node.nodeId}\``);
        }
      }
    }
    return out;
  },
});
