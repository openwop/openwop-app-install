/**
 * `ctx.canvas` host surface (`host.canvas`, `spec/v1/host-capabilities.md`
 * §host.canvas) — the `vendor.myndhyve.canvas` pack's shared-canvas store.
 *
 * The sample host had no canvas store, so this adds one: a durable, versioned,
 * tenant-scoped document (`DurableCollection`). read/write/create are genuinely
 * functional — optimistic-concurrency writes (expectedVersion), shallow/deep/
 * replace merges, field projection on read, idempotent create/write.
 *
 * crossCanvasInvoke (start a child run of another canvas's workflow) needs the
 * run dispatcher, which isn't injected into host surfaces; it returns an honest
 * acknowledgement (synthetic childRunId, no fabricated terminal status) and the
 * registry note says so. The other three nodes run for real.
 */

import { limitsForChildRun } from './runLimits.js';
import { getOrg, listOrgs, resolveEffectiveAccess, runOrgScopeSubject } from './accessControlService.js';
import { appendAudit, AUDIT_KIND_GOVERNANCE_DECISION } from './auditChainService.js';
import { resolveSubjectOrg } from './subjectOrgScope.js';
import { runPersonHasWorkflowScope } from './workflowWriteAuthority.js';
import { canvasTypeValidator, isPrivilegedCanvasType, resolveCanvasTypeAccess } from './canvasTypeOwnership.js';
import { createHash, randomUUID } from 'node:crypto';
import { chargedAdmission, insertRunWithStartContext } from './runInsert.js';
import { createLogger } from '../observability/logger.js';
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { registerAssetOwnerRefSource } from './assetOwnerRefSources.js';
import { assetTokensInValue } from './assetServePath.js';
import { snapshotRunVariables } from './variablesRuntime.js';
import type { BundleScope } from './inMemorySurfaces.js';
import type { Storage } from '../storage/storage.js';
import { inheritedRunMetadata } from './inheritedRunMetadata.js';
import { inRunStartedByOther, notFoundInRun, runActorOwns } from './runOwnerActor.js';
import type { WorkflowDefinition } from '../executor/types.js';
import type { RunRecord } from '../types.js';
import { OpenwopError } from '../types.js';
import { fireBeforeCanvasStateWrite, fireAfterCanvasStateWrite, fireCanvasDeleted } from './canvasLifecycle.js';
import type { Subject } from './subject.js';
import { subjectReadAllowed, subjectWriteAllowed, type SubjectCaller } from './subjectAccess.js';
import { registerSubjectEraser } from './subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';
import { ERASED, subjectKeyForms } from './subjectErasureRedaction.js';

const log = createLogger('host.canvas');

type Json = Record<string, unknown>;

/** Injected at boot (createApp) so crossCanvasInvoke can spawn a real child
 *  run — host surfaces don't otherwise see the run dispatcher. Mirrors
 *  `setSubWorkflowDispatcher`. */
interface CanvasInvokeDeps {
  storage: Storage;
  /** Tenant-scoped (ADR 0823): a workflow another tenant owns resolves to null. */
  getWorkflow: (tenantId: string, workflowId: string) => Promise<{ definition: WorkflowDef } | null>;
  executeRun: (storage: Storage, run: RunRecord, definition: unknown, options?: unknown) => Promise<unknown>;
}
// ADR 0474 — widened from the old `{ variables?: unknown }` segregation: the
// injected resolver is wired to the catalog funnel (host/index.ts), whose
// object IS the full definition, and the child-run revision pin must hash the
// COMPLETE definition (a partial view would mint a wrong hash).
type WorkflowDef = WorkflowDefinition;
let _invokeDeps: CanvasInvokeDeps | null = null;
export function setCanvasInvokeDispatcher(d: CanvasInvokeDeps): void {
  _invokeDeps = d;
}

/** Max canvas-invoke nesting depth (cycle/runaway guard), matching the
 *  sub-workflow dispatcher's cap. */
const MAX_INVOKE_DEPTH = 8;
const TERMINAL_RUN: readonly string[] = ['completed', 'failed', 'cancelled'];
// Per-tenant::target circuit breaker — consecutive child-run failures.
const _circuit = new Map<string, number>();

interface Canvas {
  canvasId: string;
  tenantId: string;
  canvasTypeId: string;
  name?: string;
  projectId?: string;
  /** ADR 0153 §R6 — additive owning Subject (project/user/agent). Absent ⇒ tenant-
   *  scoped as before (no migration of existing rows). Org/visibility resolves via
   *  `subjectOrgScope`/`subjectAccess` at the editor route; the field is the anchor. */
  ownerSubject?: Subject;
  /** ADR 1160 D1 — the org (workspace) the canvas belongs to, stamped at create.
   *  Absent ⇒ tenant-shared (every canvas before ADR 1160, and the system lanes). */
  orgId?: string;
  state: Json;
  version: number;
  metadata?: Json;
  createdAt: string;
  updatedAt: string;
}

// Grade pass 2026-07-07 (DATA finding 9): a runtime validate guard — canvas state
// feeds the PUBLIC share viewer, so a corrupt/drifted row must not blind-cast.
/** ADR 1220 P9c — what the `by_tenant` projection reads off a canvas row. */
const CANVAS_LIST_PATHS = ['canvasId', 'tenantId', 'canvasTypeId', 'name', 'projectId', 'ownerSubject', 'orgId', 'version', 'updatedAt'] as const;
const canvases = new DurableCollection<Canvas>(
  'canvas',
  (c) => c.canvasId,
  (parsed) => {
    const c = parsed as Canvas | null;
    return c && typeof c.canvasId === 'string' && typeof c.tenantId === 'string'
      && typeof c.canvasTypeId === 'string' && typeof c.version === 'number'
      && c.state !== null && typeof c.state === 'object' ? c : null;
  },
  // Grade pass DATA-CV-3: indexed tenant slice, symmetric with the version +
  // idem sibling rows (tenant purge stops relying on the JSON fallback probe).
  (c) => c.tenantId,
  // GC-CV-11: the tenant-index marker carries a light identity PROJECTION so the
  // browser/picker list (`listCanvasesForTenant`) reads it WITHOUT decoding the
  // full row incl. the potentially large `state` blob. The projection IS the
  // CanvasListRow shape.
  //
  // `ownerSubject` is ALWAYS written (null when org-owned) so a caller-filtered
  // list can decide membership from the marker. A marker WITHOUT the key predates
  // it — `listCanvasesForCaller` treats that as UNKNOWN and reads the full row,
  // never as "org-owned" (a stale marker must not become a leak).
  (c) => ({ canvasId: c.canvasId, canvasTypeId: c.canvasTypeId, ...(c.name ? { name: c.name } : {}), ...(c.projectId ? { projectId: c.projectId } : {}), ownerSubject: c.ownerSubject ?? null, orgId: c.orgId ?? null, version: c.version, updatedAt: c.updatedAt }),
);
declareCollection('canvas', { // ADR 1169 P2
  owner: 'host', description: 'A canvas of any canvas type: type, name, project, owning subject, org, the full canvas state, version and metadata (including the producing user)', tenantKey: 'indexed', pii: ['ownerSubject', 'metadata'], erasure: 'eraser', eraser: 'eraseSubjectCanvas', retention: { kind: 'permanent', reason: 'kept until deleted; app-builder canvases have their own retention purger' }, references: [{ field: 'ownerSubject.id', target: 'projects:project', onDelete: 'cascade', when: { field: 'ownerSubject.kind', in: ['project'] } }, { field: 'ownerSubject.id', target: 'roster', onDelete: 'keep', when: { field: 'ownerSubject.kind', in: ['agent'] } }],
  // ADR 1220 P9c — a tenant's canvases as list rows, read off the rows (never
  // `state`, never a tenant-index marker). The equality field is the row's own
  // tenant: these lists read the whole tenant, and D3 takes 1 to 3 fields.
  indexes: [{ name: 'by_tenant', fields: ['tenantId'], projection: [...CANVAS_LIST_PATHS] }],
});

// ── version history (ADR 0305 Phase E — the CMS ADR 0206 PageVersion pattern) ──
// host.canvas owns snapshots (one owner for canvas persistence across canvas
// types); features expose routes over these. Snapshots capture the POST-save
// state keyed by the new canvas version; retention = distinct-version dedup +
// a 30s throttle + a per-canvas cap.

export interface CanvasVersion {
  versionId: string;
  tenantId: string;
  canvasId: string;
  /** The canvas `version` this snapshot captured. */
  version: number;
  snapshot: Json;
  capturedBy: string;
  capturedAt: string;
  /** Monotonic in-process tiebreaker for same-millisecond captures (restart-safe
   *  sort keys on capturedAt first — the CMS byNewest discipline). */
  seq: number;
}

// Grade pass 2026-07-07 (F6/DATA-4): versionIds are DETERMINISTIC and
// tenant/canvas-prefixed — `${tenantId}:${canvasId}:v<version>` — so (a) a
// same-version double capture is a natural idempotent overwrite (the dedup
// races away), and (b) every read is a bounded `listByPrefix`, never a full
// cross-tenant scan that decodes every snapshot blob. No deployed rows exist
// under the old `cver:<uuid>` scheme (the program is undeployed), so no re-key.
const canvasVersions = new DurableCollection<CanvasVersion>(
  'canvas:version', (v) => v.versionId, undefined, (v) => v.tenantId,
  // DATA-D8: a light identity PROJECTION on the tenant-index marker, so the
  // version-LIST read returns metadata WITHOUT decoding the (large) snapshot
  // blob — a 50-deep ink history stops decoding ~75MB to render 4 fields. The
  // projection is READ-only: destructive eviction stays on the authoritative
  // primary `listByPrefix` (a marker can briefly outlive its row, and driving a
  // delete off a phantom marker would evict a real snapshot).
  (v) => ({ versionId: v.versionId, canvasId: v.canvasId, version: v.version, capturedBy: v.capturedBy, capturedAt: v.capturedAt, seq: v.seq }),
);
declareCollection('canvas:version', { // ADR 1169 P2
  owner: 'host', description: 'A snapshot of a canvas state at one version and the user who captured it', tenantKey: 'indexed', pii: ['capturedBy'], erasure: 'eraser', eraser: 'eraseSubjectCanvas', retention: { kind: 'permanent', reason: 'the newest 50 per canvas are kept; deleted with the canvas' }, references: [{ field: 'canvasId', target: 'canvas', onDelete: 'cascade' }],
});
const versionRowId = (tenantId: string, canvasId: string, version: number): string =>
  `${tenantId}:${canvasId}:v${String(version).padStart(9, '0')}`;
const MAX_CANVAS_VERSIONS = 50;
const SNAPSHOT_THROTTLE_MS = 30_000;
let canvasVersionSeq = 0;
// Architect amendment (Phase E): the rapid-save path must not pay a full
// collection scan per save — this in-process map answers the throttle without
// touching storage. A restart clears it; worst case is one extra snapshot.
const lastCaptureAt = new Map<string, number>();

function byNewestVersion(a: { capturedAt: string; seq: number }, b: { capturedAt: string; seq: number }): number {
  if (a.capturedAt !== b.capturedAt) return a.capturedAt < b.capturedAt ? 1 : -1;
  return (b.seq ?? 0) - (a.seq ?? 0);
}

/** Capture a canvas snapshot (post-save state, keyed by the new version).
 *  Skips inside the 30s throttle window unless `force` (a restore's capture
 *  must always appear); dedups per canvas version (idempotent retries). */
export async function snapshotCanvas(c: { tenantId: string; canvasId: string; state: Json; version: number }, capturedBy: string, opts?: { force?: boolean }): Promise<void> {
  const now = Date.now();
  if (!opts?.force) {
    const last = lastCaptureAt.get(c.canvasId);
    if (last !== undefined && now - last < SNAPSHOT_THROTTLE_MS) return;
  }
  const mine = (await canvasVersions.listByPrefix(`${c.tenantId}:${c.canvasId}:`)).sort(byNewestVersion);
  if (mine[0] && mine[0].version === c.version) return; // idempotent retry
  const v: CanvasVersion = {
    versionId: versionRowId(c.tenantId, c.canvasId, c.version),
    tenantId: c.tenantId,
    canvasId: c.canvasId,
    version: c.version,
    snapshot: JSON.parse(JSON.stringify(c.state)) as Json,
    capturedBy,
    capturedAt: new Date(now).toISOString(),
    seq: ++canvasVersionSeq,
  };
  await canvasVersions.put(v);
  lastCaptureAt.set(c.canvasId, now);
  const evicted = [v, ...mine].sort(byNewestVersion).slice(MAX_CANVAS_VERSIONS);
  for (const old of evicted) {
    await canvasVersions.delete(old.versionId);
  }
  // Grade pass DATA-CV-5: retention evictions were silent — an operator
  // debugging "where did my old version go" had no trace.
  if (evicted.length) log.info('canvas_versions_evicted', { canvasId: c.canvasId, evicted: evicted.length, cap: MAX_CANVAS_VERSIONS });
}

/** Version METADATA (no snapshot blob — DATA-D8), newest-first, tenant+canvas
 *  scoped by the marker prefix (no existence leak). Read from the tenant-index
 *  projection, so a deep history never decodes its snapshots to list them. The
 *  full snapshot is fetched on demand via `getCanvasVersion`. */
export interface CanvasVersionMeta { versionId: string; canvasId: string; version: number; capturedBy: string; capturedAt: string; seq: number }
export async function listCanvasVersions(tenantId: string, canvasId: string): Promise<CanvasVersionMeta[]> {
  const rows = await canvasVersions.listByTenantAndIdPrefixProjected(tenantId, `${tenantId}:${canvasId}:`);
  return rows
    .filter((p): p is CanvasVersionMeta & Record<string, unknown> =>
      typeof p.versionId === 'string' && p.canvasId === canvasId && typeof p.version === 'number' && typeof p.capturedAt === 'string')
    .map((p): CanvasVersionMeta => ({
      versionId: p.versionId, canvasId: p.canvasId, version: p.version,
      capturedBy: typeof p.capturedBy === 'string' ? p.capturedBy : '',
      capturedAt: p.capturedAt, seq: typeof p.seq === 'number' ? p.seq : 0,
    }))
    .sort(byNewestVersion);
}

/** One snapshot row, tenant+canvas IDOR-guarded (the cms getVersion posture). */
export async function getCanvasVersion(tenantId: string, canvasId: string, versionId: string): Promise<CanvasVersion | null> {
  const v = await canvasVersions.get(versionId);
  return v && v.tenantId === tenantId && v.canvasId === canvasId ? v : null;
}

/** ADR 0865 B12 — the captured snapshot of one canvas version, if the history
 *  still holds it (a binding reads its undo back before it writes). */
export async function getCanvasVersionAt(tenantId: string, canvasId: string, version: number): Promise<CanvasVersion | null> {
  return getCanvasVersion(tenantId, canvasId, versionRowId(tenantId, canvasId, version));
}

/** A type-schema validator (the same shape the save route holds as `cfg.validate`). */
export interface CanvasStateValidator { (state: Record<string, unknown>): { errors: { path: string; message: string }[]; warnings: { path: string; message: string }[] } }

/** NON-DESTRUCTIVE restore: write the snapshot's state as a NEW canvas version
 *  (never rewinds), then force-capture so the restore point itself is in the
 *  history. Returns the new head, or null when canvas/version is absent.
 *  DATA-D6: an optional `validate` (the type's schema validator) runs against the
 *  exact snapshot BEFORE any mutation — a drifted/old snapshot must not
 *  blind-restore into the PUBLIC share viewer. `errors` reject as a 422 with
 *  NOTHING mutated (mirrors the save path); `warnings` restore anyway and ride
 *  back in the result (a mid-edit/cross-facet state stays restorable). */
export async function restoreCanvasVersion(
  tenantId: string, canvasId: string, versionId: string, actor: string,
  opts?: { validate?: CanvasStateValidator },
): Promise<{ canvasId: string; newVersion: number; warnings?: { path: string; message: string }[] } | null> {
  const v = await getCanvasVersion(tenantId, canvasId, versionId);
  if (!v) return null;
  // DATA-D6: validate FIRST, before the F7 head capture below — a rejected
  // restore must mutate zero rows (else it would burn a forced snapshot slot,
  // possibly evicting a real old version, for a restore that never happened).
  let warnings: { path: string; message: string }[] = [];
  if (opts?.validate) {
    const snap = v.snapshot;
    if (typeof snap !== 'object' || snap === null || Array.isArray(snap)) {
      throw new OpenwopError('validation_error', `snapshot ${versionId} is not a canvas object`, 422, { errors: [{ path: 'snapshot', message: 'snapshot must be a canvas state object' }] });
    }
    const result = opts.validate(snap as Record<string, unknown>);
    if (result.errors.length) {
      log.warn('canvas restore rejected by validator', { canvasId, versionId, errorCount: result.errors.length, first: result.errors[0]!.message });
      throw new OpenwopError('validation_error', `restored snapshot violates the schema: ${result.errors[0]!.message}`, 422, { errors: result.errors });
    }
    warnings = result.warnings;
  }
  // Grade pass 2026-07-07 (F7): capture the CURRENT head first — inside the 30s
  // throttle window it may never have been snapshotted, and a restore that
  // overwrites it would lose up to 30s of work from history. Best-effort, like
  // the save-path capture: a failed capture never blocks the restore.
  const head = await getCanvasForTenant(tenantId, canvasId);
  if (head) {
    try { await snapshotCanvas({ tenantId, canvasId, state: head.state, version: head.version }, actor, { force: true }); }
    catch (err) { log.warn('canvas_prerestore_snapshot_failed', { canvasId, err: err instanceof Error ? err.message : String(err) }); }
  }
  const result = await updateCanvasForTenant(tenantId, canvasId, v.snapshot, { merge: 'replace' });
  if (!result) return null;
  try { await snapshotCanvas({ tenantId, canvasId, state: v.snapshot, version: result.newVersion }, actor, { force: true }); }
  catch (err) { log.warn('canvas_restore_snapshot_failed', { canvasId, err: err instanceof Error ? err.message : String(err) }); }
  return { ...result, ...(warnings.length ? { warnings } : {}) };
}

/** Tenant-scoped read of a canvas for non-run code (ADR 0056 — document
 *  materialization). Returns null if absent or cross-tenant (no existence leak). */
export interface CanvasRecordView { canvasId: string; canvasTypeId: string; name?: string; projectId?: string; ownerSubject?: Subject; orgId?: string; state: Json; version: number; metadata?: Json }
export async function getCanvasForTenant(tenantId: string, canvasId: string): Promise<CanvasRecordView | null> {
  const c = await canvases.get(canvasId);
  if (!c || c.tenantId !== tenantId) return null;
  // `metadata` passes through additively (grade pass XCH-DATA-1): provenance
  // stamped at create (e.g. the app-builder agent tool's `producedBy`) must be
  // READABLE, not write-only.
  return { canvasId: c.canvasId, canvasTypeId: c.canvasTypeId, ...(c.name ? { name: c.name } : {}), ...(c.projectId ? { projectId: c.projectId } : {}), ...(c.ownerSubject ? { ownerSubject: c.ownerSubject } : {}), ...(c.orgId ? { orgId: c.orgId } : {}), state: c.state, version: c.version, ...(c.metadata !== undefined ? { metadata: c.metadata } : {}) };
}

/**
 * THE canvas read predicate (ADR 0610 D3′ / CPC-15): a project- or user-owned
 * canvas is membership-scoped — the org gate is not sufficient. ONE definition,
 * used by the editor HTTP route AND every agent tool, so the chat lane can never
 * read what the HTTP door refuses (CLAUDE.md: a chat tool SHARES its route's
 * access predicate). Before this existed, `cad`, `drawings`, `slides`,
 * `campaign-studio` and `app-builder` agent tools loaded canvases by tenant
 * alone, so any workspace member could have the agent read — or overwrite — a
 * private project's canvas by id.
 *
 * Delegates to `subjectReadAllowed`, which REFUSES a caller with no subject (a
 * system run has no membership; the resolver would otherwise answer "owner").
 * An org-owned canvas (no `ownerSubject`) keeps the org gate as the whole rule.
 */
/** ADR 1160 D2 — a canvas caller. `orgSystemLane` is how a lane with no person
 *  (a run fired by a schedule or webhook, an inbound sync) says it acts for the
 *  tenant: it is spelled at the call site, with its reason, so an omitted subject
 *  is REFUSED on an org-bound canvas rather than silently tenant-wide. */
export type CanvasCaller = SubjectCaller & { orgSystemLane?: `system:${string}` };

/** ADR 1160 D2 — the org rule, decided in the CANVAS's org (never the path org):
 *  a canvas with an `orgId` needs `workspace:read` (or write) there. Unset ⇒
 *  tenant-shared, unchanged. A fault refuses. */
async function canvasOrgAllowed(tenantId: string, canvas: Pick<CanvasRecordView, 'orgId'>, caller: CanvasCaller, need: 'read' | 'write'): Promise<boolean> {
  if (!canvas.orgId || caller.preAuthorized) return true;
  if (caller.subject) {
    try {
      const access = await resolveEffectiveAccess(tenantId, { subject: caller.subject, orgId: canvas.orgId });
      return access.scopes.includes(need === 'write' ? 'workspace:write' : 'workspace:read');
    } catch { return false; }
  }
  return caller.orgSystemLane !== undefined;
}

export async function canvasReadAllowed(
  tenantId: string,
  canvas: Pick<CanvasRecordView, 'ownerSubject' | 'orgId'>,
  caller: CanvasCaller,
): Promise<boolean> {
  if (!(await canvasOrgAllowed(tenantId, canvas, caller, 'read'))) return false;
  if (!canvas.ownerSubject) return true;
  // User-kind has no membership resolver: its legacy null fall-through means
  // tenant-wide, which is not private ownership. Enforce the canonical actor
  // here so HTTP, listing, tools and sharing all use the same privacy rule.
  if (canvas.ownerSubject.kind === 'user' && !caller.preAuthorized) return runActorOwns(caller.subject, canvas.ownerSubject.id);
  return subjectReadAllowed(tenantId, canvas.ownerSubject, caller);
}

/**
 * ADR 0886 D1 — THE canvas WRITE predicate, the twin of {@link canvasReadAllowed}
 * and shared by every write lane (the editor factory, `ctx.canvas`, the agent
 * tools, the ui-plugin RPC, share-link mint, the collab doors). An org-owned
 * canvas keeps the caller's org/tenant write gate as the whole rule; an owned
 * one needs WRITE on its owner subject, decided in that subject's org.
 * `test/adr0886-canvas-write-gate-ratchet.test.ts` pins every writer to a gate.
 */
export async function canvasWriteAllowed(
  tenantId: string,
  canvas: Pick<CanvasRecordView, 'ownerSubject' | 'orgId'>,
  caller: CanvasCaller,
): Promise<boolean> {
  if (!(await canvasOrgAllowed(tenantId, canvas, caller, 'write'))) return false;
  if (!canvas.ownerSubject) return true;
  if (canvas.ownerSubject.kind === 'user' && !caller.preAuthorized) return runActorOwns(caller.subject, canvas.ownerSubject.id);
  return subjectWriteAllowed(tenantId, canvas.ownerSubject, caller);
}

/** `getCanvasForTenant` + {@link canvasWriteAllowed}: `null` for missing AND for
 *  refused (a lane that must tell "readable but not writable" apart uses the two
 *  predicates directly, as the editor factory does). */
export async function getCanvasForWriter(tenantId: string, canvasId: string, caller: CanvasCaller): Promise<CanvasRecordView | null> {
  const canvas = await getCanvasForTenant(tenantId, canvasId);
  if (!canvas) return null;
  return (await canvasWriteAllowed(tenantId, canvas, caller)) ? canvas : null;
}

/** `getCanvasForTenant` + {@link canvasReadAllowed}: `null` for missing AND for
 *  refused, so callers answer both with the same uniform not-found (no
 *  existence leak). The caller-facing way to load a canvas. */
export async function getCanvasForCaller(tenantId: string, canvasId: string, caller: CanvasCaller): Promise<CanvasRecordView | null> {
  const canvas = await getCanvasForTenant(tenantId, canvasId);
  if (!canvas) return null;
  return (await canvasReadAllowed(tenantId, canvas, caller)) ? canvas : null;
}

/** Light tenant listing for pickers (ADR 0314 — the documents "From a canvas"
 *  picker; ADR 0316 — the canvases browser). Projects each canvas to identity
 *  rows (never `state`), newest first. Callers gate access. Since ADR 1220 P9c the
 *  rows come from the declared `by_tenant` index, whose projection is built from
 *  each canvas row in the statement (on Postgres from the JSONB copy, or from
 *  `v::jsonb` for a row over the copy cap): the large `state` blob is not returned,
 *  and no tenant-index marker is read. Two cases read a row whole and project it in
 *  Node: a value Postgres refuses to cast (a `\u0000` or surrogate escape), and every
 *  row until the index is ready (the tenant-slice fallback). */
export interface CanvasListRow { canvasId: string; canvasTypeId: string; name?: string; projectId?: string; orgId?: string; version: number; updatedAt: string }
function isCanvasListRow(p: Record<string, unknown>): p is CanvasListRow & Record<string, unknown> {
  return typeof p.canvasId === 'string' && typeof p.canvasTypeId === 'string' && typeof p.version === 'number' && typeof p.updatedAt === 'string';
}
/** ADR 1220 P9c — every canvas of the tenant as its `by_tenant` projection, read
 *  off the rows. An absent `ownerSubject` or `orgId` is the row's own: it has none. */
async function tenantCanvasProjections(tenantId: string): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let after: string | undefined;
  do {
    const page = await canvases.listByIndexProjected('by_tenant', { tenantId, equals: [tenantId], limit: 500, ...(after ? { after } : {}) });
    out.push(...page.items);
    after = page.next;
  } while (after);
  return out;
}

export async function listCanvasesForTenant(tenantId: string): Promise<CanvasListRow[]> {
  const projections = await tenantCanvasProjections(tenantId);
  return projections
    .filter(isCanvasListRow)
    .map((p): CanvasListRow => ({ canvasId: p.canvasId, canvasTypeId: p.canvasTypeId, ...(typeof p.name === 'string' ? { name: p.name } : {}), ...(typeof p.projectId === 'string' ? { projectId: p.projectId } : {}), ...(typeof p.orgId === 'string' ? { orgId: p.orgId } : {}), version: p.version, updatedAt: p.updatedAt }))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.canvasId < b.canvasId ? -1 : 1));
}

/** ADR 0839 D2 — the canvases `owner` OWNS in this tenant (its `ownerSubject`, not a
 *  mere `projectId` tag). Read off the rows through the `by_tenant` index (ADR 1220
 *  P9c), so the owner is the row's own, never a marker's. */
export async function listCanvasIdsOwnedBy(tenantId: string, owner: Subject): Promise<string[]> {
  const same = (s: unknown): boolean => {
    const o = s as Subject | null | undefined;
    return !!o && o.kind === owner.kind && o.id === owner.id;
  };
  return (await tenantCanvasProjections(tenantId)).filter(isCanvasListRow)
    .filter((p) => same(p.ownerSubject)).map((p) => p.canvasId);
}

/** {@link listCanvasesForTenant} filtered through THE canvas predicate for a
 *  caller — the list a human (or an MCP principal) is shown. Membership is
 *  resolved once per distinct owner. */
export async function listCanvasesForCaller(tenantId: string, caller: CanvasCaller, opts?: { orgId?: string }): Promise<CanvasListRow[]> {
  const projections = (await tenantCanvasProjections(tenantId)).filter(isCanvasListRow);
  const memo = new Map<string, Promise<boolean>>();
  // Memoized per distinct (owner, org), but ALWAYS through canvasReadAllowed —
  // one predicate; a second copy here is exactly how lanes drift apart.
  const allowed = (owner: Subject | null, orgId: string | undefined): Promise<boolean> => {
    const k = `${owner ? `${owner.kind}:${owner.id}` : '-'}|${orgId ?? '-'}`;
    let v = memo.get(k);
    if (!v) { v = canvasReadAllowed(tenantId, { ...(owner ? { ownerSubject: owner } : {}), ...(orgId ? { orgId } : {}) }, caller); memo.set(k, v); }
    return v;
  };
  const kept = await Promise.all(projections.map(async (p) => {
    // ADR 1220 P9c — read off the row, so an absent owner or org is the row's own:
    // it has none. (A marker could predate the key; a row cannot.)
    const owner: Subject | null = (p.ownerSubject as Subject | undefined) ?? null;
    const orgId = typeof p.orgId === 'string' ? p.orgId : undefined;
    // A list in one org (the path org) shows that org's canvases and the
    // tenant-shared ones, never another org's.
    if (opts?.orgId !== undefined && orgId !== undefined && orgId !== opts.orgId) return null;
    if ((owner || orgId) && !(await allowed(owner, orgId))) return null;
    return p;
  }));
  return kept
    .filter((p): p is NonNullable<typeof p> => p !== null)
    .map((p): CanvasListRow => ({ canvasId: p.canvasId, canvasTypeId: p.canvasTypeId, ...(typeof p.name === 'string' ? { name: p.name } : {}), ...(typeof p.projectId === 'string' ? { projectId: p.projectId } : {}), ...(typeof p.orgId === 'string' ? { orgId: p.orgId } : {}), version: p.version, updatedAt: p.updatedAt }))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.canvasId < b.canvasId ? -1 : 1));
}

/** ADR 1160 D1 — the org a new canvas belongs to. Every create names it: an org
 *  id, or `null` with a `system:` reason for a lane that has no org (a run, a
 *  fixture, a seeder), which leaves the canvas tenant-shared. Optional in the
 *  type only so the test suites need no churn; `adr1160-canvas-create-org-ratchet`
 *  requires it at every call in `src/`. */
export type CanvasOrgArg = { orgId?: string | null; orgWhy?: `system:${string}` };

/** Tenant-scoped, idempotent canvas create for non-run code — the editor "open"
 *  / seed-from-artifact path (ADR 0153 §R1). Reuses the same store + `_idem` cache
 *  as the run-scoped `create`, so the same `idempotencyKey` (e.g. an artifact key)
 *  yields ONE working copy, not duplicates. Additive `ownerSubject` (§R6). */
export async function createCanvasForTenant(tenantId: string, args: {
  canvasTypeId: string; name?: string; projectId?: string; ownerSubject?: Subject; initialState?: Json; metadata?: Json; idempotencyKey?: string;
} & CanvasOrgArg): Promise<CanvasRecordView> {
  const now = new Date().toISOString();
  const canvas: Canvas = {
    canvasId: `canvas-${randomUUID()}`,
    tenantId,
    canvasTypeId: args.canvasTypeId,
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
    ...(args.ownerSubject !== undefined ? { ownerSubject: args.ownerSubject } : {}),
    ...(typeof args.orgId === 'string' ? { orgId: args.orgId } : {}),
    state: args.initialState ?? {},
    version: 1,
    ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const view: CanvasRecordView = { canvasId: canvas.canvasId, canvasTypeId: canvas.canvasTypeId, ...(canvas.name ? { name: canvas.name } : {}), ...(canvas.projectId ? { projectId: canvas.projectId } : {}), ...(canvas.ownerSubject ? { ownerSubject: canvas.ownerSubject } : {}), ...(canvas.orgId ? { orgId: canvas.orgId } : {}), state: canvas.state, version: canvas.version, ...(canvas.metadata !== undefined ? { metadata: canvas.metadata } : {}) };
  // CANVAS-IDEM-ORPHAN-1: claim the key, THEN write the row (see idemCreate).
  if (args.idempotencyKey) return idemCreate(`${tenantId}::ct:${args.idempotencyKey}`, args.idempotencyKey, canvas, view);
  await canvases.put(canvas);
  return view;
}

/** Tenant-scoped, idempotent create-with-a-FIXED-id (no `canvas-<uuid>` generation).
 *  For host seams that address a canvas by a well-known stable id (e.g. the RFC 0238
 *  ui-plugin fixture artifact) — returns the existing record if present, else
 *  creates it at version 1. Distinct from `createCanvasForTenant`, which mints a random id. */
export async function ensureCanvasForTenant(
  tenantId: string, canvasId: string, args: { canvasTypeId: string; initialState?: Json } & CanvasOrgArg,
): Promise<CanvasRecordView> {
  const raw = await canvases.get(canvasId);
  if (raw && raw.tenantId === tenantId) return (await getCanvasForTenant(tenantId, canvasId))!;
  // Canvas ids are GLOBAL keys. A row another tenant owns is not "absent": a put
  // would move it into this tenant. Refuse before writing anything (putIfAbsent
  // writes this tenant's index marker first, which would list a phantom canvas).
  if (raw) throw new OpenwopError('conflict', `canvas id '${canvasId}' is not available in this tenant`, 409);
  const now = new Date().toISOString();
  const canvas: Canvas = { canvasId, tenantId, canvasTypeId: args.canvasTypeId, ...(typeof args.orgId === 'string' ? { orgId: args.orgId } : {}), state: args.initialState ?? {}, version: 1, createdAt: now, updatedAt: now };
  if (!(await canvases.putIfAbsent(canvas))) {
    const raced = await getCanvasForTenant(tenantId, canvasId);
    if (raced) return raced;
    throw new OpenwopError('conflict', `canvas id '${canvasId}' is not available in this tenant`, 409);
  }
  return { canvasId, canvasTypeId: canvas.canvasTypeId, ...(canvas.orgId ? { orgId: canvas.orgId } : {}), state: canvas.state, version: canvas.version };
}

/** Tenant-scoped optimistic write for the editor save path (ADR 0153 Phase 2b) — the
 *  non-run mirror of the surface `write`. `expectedVersion` (if given) must match or it
 *  throws `canvas_version_conflict` (last-writer protection for the live editor); merge
 *  defaults to `replace` (the editor sends the whole canvas state). Returns null when the
 *  canvas is absent or cross-tenant (no existence leak). */
export async function updateCanvasForTenant(
  tenantId: string, canvasId: string, mutation: Json,
  opts?: { expectedVersion?: number; merge?: 'shallow' | 'deep' | 'replace'; snapshot?: { capturedBy: string; force?: boolean }; source?: 'collab'; validate?: boolean },
): Promise<{ canvasId: string; newVersion: number } | null> {
  // Grade pass 2026-07-07 (F1 + F5/DATA-2): the write is a compareAndSwap retry
  // loop (get→check→put allowed a cross-instance lost update), and a stale
  // `expectedVersion` is a TYPED 409 (`OpenwopError`) — the previous plain
  // Error fell through the envelope mapper as a 500, so the editor's conflict
  // UX never fired.
  for (let attempt = 0; attempt < 8; attempt++) {
    const c = await canvases.get(canvasId);
    if (!c || c.tenantId !== tenantId) return null;
    if (opts?.expectedVersion !== undefined && opts.expectedVersion !== c.version) {
      throw new OpenwopError('canvas_version_conflict', `canvas ${canvasId} version conflict: expected ${opts.expectedVersion}, have ${c.version}`, 409, { currentVersion: c.version });
    }
    const merge = opts?.merge ?? 'replace';
    const m = (mutation ?? {}) as Json;
    const next: Canvas = {
      ...c,
      state: merge === 'replace' ? { ...m } : merge === 'deep' ? deepMerge(c.state, m) : { ...c.state, ...m },
      version: c.version + 1,
      updatedAt: new Date().toISOString(),
    };
    // ADR 0865 B19 — the type's registered catalog validator, on the RESULTING
    // state (a merge can make a valid mutation into an invalid canvas). Opt-in:
    // the editor PATCH validates before calling, the run lane asks for it here.
    if (opts?.validate) assertCanvasStateValid(c.canvasTypeId, next.state);
    // ADR 0359 Phase 6 — the EXTERNAL-write veto seam (may throw a typed 409:
    // a live `canvas.document` room has no generic apply path). Collab's own
    // derive writes bypass (`source: 'collab'`) — they ARE the CRDT authority.
    // ADR 0865 B18 — it sees the resulting state, not a partial mutation (the
    // editor sends a whole state with `replace`, so for it the two are equal).
    if (attempt === 0 && opts?.source !== 'collab') {
      await fireBeforeCanvasStateWrite({ tenantId, canvasId, canvasTypeId: c.canvasTypeId, state: next.state as Record<string, unknown> });
    }
    if (!(await canvases.compareAndSwap(c, next))) {
      // Lost the race. With an expectedVersion the caller's basis is now stale
      // (the re-read above will 409 on the next pass); without one, retry.
      continue;
    }
    // ADR 0305 Phase E — opt-in per-save capture (the editor PATCH passes it;
    // the run-path surface `write` does not: runs create canvases, they don't
    // iterate them). Best-effort: a snapshot failure never fails the save.
    if (opts?.snapshot) {
      try { await snapshotCanvas({ tenantId, canvasId, state: next.state, version: next.version }, opts.snapshot.capturedBy, opts.snapshot.force ? { force: true } : undefined); }
      catch (err) { log.warn('canvas_snapshot_failed', { canvasId, err: err instanceof Error ? err.message : String(err) }); }
    }
    // ADR 0359 Phase 6 — post-commit fan-out (best-effort): apply-into-room for
    // element types with a live room; CRDT-store invalidation when no room is
    // live (host.canvas becomes the authority again; the next session re-seeds).
    if (opts?.source !== 'collab') {
      await fireAfterCanvasStateWrite({ tenantId, canvasId, canvasTypeId: next.canvasTypeId, state: next.state as Record<string, unknown> });
    }
    return { canvasId, newVersion: next.version };
  }
  throw new OpenwopError('canvas_version_conflict', `canvas ${canvasId} write contention — retry`, 409, { contended: true });
}

/** Delete a canvas + CASCADE its owned rows (grade-pass DATA-3): version
 *  snapshots (prefix-scoped) and the seed-from-artifact idempotency row (else a
 *  re-open would return a pointer to the dead canvas). Share links are the
 *  sharing feature's rows — the caller purges those (feature layer; host must
 *  not import features). Returns false when absent/cross-tenant (no leak). */
/** ADR 0359 grade pass (DATA-I5): collapse CONSECUTIVE collab auto-derive
 *  versions — after a new `capturedBy: 'collab'` capture, delete the
 *  immediately PRECEDING version row iff it too was a 'collab' capture, so a
 *  multi-hour live session keeps ONE trailing auto-version between user/AI
 *  captures instead of evicting them out of the retention cap. */
export async function pruneConsecutiveCollabVersions(tenantId: string, canvasId: string, newVersion: number): Promise<void> {
  const metas = await listCanvasVersions(tenantId, canvasId);
  const prior = metas
    .filter((v) => v.version < newVersion)
    .sort((a, b) => b.version - a.version)[0];
  if (prior && prior.capturedBy === 'collab') {
    await canvasVersions.delete(prior.versionId);
  }
}

/** ADR 1160 D2 — the editor link an agent or tool hands back for a canvas. It
 *  names the org (`?org=`, which the editor page reads), so a person in several
 *  orgs lands in the canvas's own org instead of the picker, where a wrong pick
 *  is a 404. The canvas's stamped org wins; a tenant-shared canvas takes the
 *  lane's org, which reaches it too. */
export function canvasEditorLink(base: string, canvasId: string, orgId: string | null | undefined): string {
  return `${base}/${encodeURIComponent(canvasId)}${orgId ? `?org=${encodeURIComponent(orgId)}` : ''}`;
}

/** ADR 1160 D1 — the from-artifact idempotency key for one org: two orgs opening
 *  the same run artifact get two working copies, not one shared canvas. JSON, so
 *  an org id that contains `:` (a `ws:` workspace) cannot collide. */
export function fromArtifactOrgKey(orgId: string, artifactKey: string): string {
  return `from-artifact-org:${JSON.stringify([orgId, artifactKey])}`;
}

/** ADR 1160 D1 — the canvas a LEGACY (tenant-wide) idempotency key created, if it
 *  still exists. The from-artifact seed reuses it only when the canvas is still
 *  tenant-shared or already in the caller's org, so a working copy made before
 *  ADR 1160 is not duplicated on the next open. */
export async function canvasForLegacyIdemKey(tenantId: string, idempotencyKey: string): Promise<CanvasRecordView | null> {
  const row = await _idemRows.get(`${tenantId}::ct:${idempotencyKey}`);
  const id = (row?.result as { canvasId?: unknown } | undefined)?.canvasId;
  return typeof id === 'string' ? getCanvasForTenant(tenantId, id) : null;
}

export async function deleteCanvasForTenant(tenantId: string, canvasId: string): Promise<boolean> {
  const c = await canvases.get(canvasId);
  if (!c || c.tenantId !== tenantId) return false;
  for (const v of await canvasVersions.listByPrefix(`${tenantId}:${canvasId}:`)) {
    await canvasVersions.delete(v.versionId);
  }
  const seededKey = (c.metadata as Json | undefined)?.seededFromArtifactKey;
  if (typeof seededKey === 'string' && seededKey) {
    await _idemRows.delete(`${tenantId}::ct:from-artifact:${seededKey}`);
    // ADR 1160 D1 — the org-keyed seed key, so re-opening the artifact seeds afresh.
    if (c.orgId) await _idemRows.delete(`${tenantId}::ct:${fromArtifactOrgKey(c.orgId, seededKey)}`);
  }
  await canvases.delete(canvasId);
  lastCaptureAt.delete(canvasId);
  // ADR 0359 grade pass (DATA-B2): fire the lifecycle seam HERE — the single
  // delete owner — so no caller (the per-type editor route, the Documents
  // browser, demo-clear seeders) can skip the sidecar cascade (collab
  // snapshots/seed claims, comments). Fired AFTER the row is gone, best-effort
  // by contract; handlers are idempotent, so a caller that also fires is safe.
  await fireCanvasDeleted({ tenantId, canvasId, canvasTypeId: c.canvasTypeId });
  return true;
}

/** Test-only: seed a canvas record directly (route tests have no run to create one). */
export async function __putCanvasForTest(c: { canvasId: string; tenantId: string; canvasTypeId: string; name?: string; projectId?: string; state: Json; version?: number; updatedAt?: string }): Promise<void> {
  const now = new Date().toISOString();
  await canvases.put({ canvasId: c.canvasId, tenantId: c.tenantId, canvasTypeId: c.canvasTypeId, ...(c.name ? { name: c.name } : {}), ...(c.projectId ? { projectId: c.projectId } : {}), state: c.state, version: c.version ?? 1, createdAt: c.updatedAt ?? now, updatedAt: c.updatedAt ?? now });
}
// Idempotency for create/write keyed by tenant::idempotencyKey — DURABLE
// (CODEBASE-ASSESSMENT CAS-adoption pass, 2026-07-03): the old in-process Map
// lost idempotency across instances and restarts, so a retried same-key
// create on another instance minted a duplicate canvas. Rows are CAS-inserted
// (the PR #1181 reserveSend pattern): the loser of a concurrent same-key race
// discards its own result and returns the WINNER's, so every caller converges
// on one canvas/version. Cache-after-success semantics are preserved (a
// failed operation stores nothing and retries clean).
// Grade pass 2026-07-07 (DATA finding 1): rows carry a top-level `tenantId` and the
// collection declares `tenantOf`, so ADR 0284 tenant deletion purges them — the
// cached create results hold full canvas STATE, which previously survived erasure.
interface IdemRow { key: string; tenantId: string; result: Json; createdAt: string }
const _idemRows = new DurableCollection<IdemRow>(
  'canvas:idem',
  (r) => r.key,
  (parsed) => {
    const r = parsed as IdemRow | null;
    return r && typeof r.key === 'string' && typeof r.result === 'object' && r.result !== null ? r : null;
  },
  (r) => r.tenantId ?? r.key.split('::')[0] ?? '',
);
declareCollection('canvas:idem', { // ADR 1169 P2
  owner: 'host', description: 'The cached result of an idempotent canvas create or write (including the full canvas view), keyed by tenant and idempotency key', tenantKey: 'indexed', pii: ['result'], erasure: 'eraser', eraser: 'eraseSubjectCanvas', retention: { kind: 'operational', days: 14 }, references: [{ field: 'result', target: 'canvas', onDelete: 'keep' }],
});
async function idemGet<T>(key: string): Promise<T | undefined> {
  const row = await _idemRows.get(key);
  return row ? (row.result as T) : undefined;
}
/** Store `result` under `key`; on a concurrent-writer loss, return the winner's. */
async function idemPut<T>(key: string, result: T): Promise<T> {
  // The tenant is the key's `::`-prefix by construction (both call sites).
  const tenantId = key.split('::')[0] ?? '';
  const won = await _idemRows.compareAndSwap(null, { key, tenantId, result: result as Json, createdAt: new Date().toISOString() });
  if (won) return result;
  const winner = await _idemRows.get(key);
  return winner ? (winner.result as T) : result;
}

// CANVAS-IDEM-ORPHAN-1 — an idempotent CREATE claims its key BEFORE it writes the
// canvas row. It used to write the row first and settle the key after (`idemPut`),
// so the loser of a same-key race returned the winner's canvas and left its OWN row
// behind: listed in the tenant, referenced by nothing. Now only the claim's winner
// writes a row, and a failed write releases the claim, so a failed create still
// caches nothing ("cache-after-success" above).
//
// The id stays a random uuid on purpose. An id derived from the key would be REUSED
// after a delete, and everything keyed by canvasId (share links, comments, collab,
// versions) is cleaned only by best-effort `onCanvasDeleted` hooks — a lagging hook
// would attach stale data to the new canvas.
//
// The claim lands before the row, so a caller that finds a FRESH claim (younger than
// IDEM_INFLIGHT_GRACE_MS) whose row is not there yet is looking at an in-flight
// winner: it waits briefly for the row, and answers `idempotency_in_flight` (409 +
// Retry-After, `idempotency.md` §"Concurrent duplicates") if the row never lands. A claim OLDER than the grace with no row is ABANDONED — its winner died
// between claim and write (a revision retiring mid-request does this on every
// deploy), or the canvas was deleted within the idem TTL. The next caller takes it
// over with a CAS on the stale claim's exact value (so exactly one taker) and writes
// its own row. So a same-key retry after a delete makes a NEW canvas with a new id,
// where it used to replay the dead id. A same-key create with a different body still
// replays the first result while that canvas exists.
const IDEM_INFLIGHT_GRACE_MS = 30_000;
const IDEM_INFLIGHT_WAIT_MS = 2_000;
async function awaitCanvasRow(canvasId: string): Promise<boolean> {
  const deadline = Date.now() + IDEM_INFLIGHT_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    if (await canvases.get(canvasId)) return true;
  }
  return false;
}
async function idemCreate<T extends { canvasId: string }>(key: string, idempotencyKey: string, canvas: Canvas, result: T): Promise<T> {
  const tenantId = key.split('::')[0] ?? '';
  const claim = (): IdemRow => ({ key, tenantId, result: result as unknown as Json, createdAt: new Date().toISOString() });
  const writeOwnRow = async (claimRow: IdemRow): Promise<T> => {
    try {
      await canvases.put(canvas);
    } catch (err) {
      // Release only OUR claim: a CAS back to absent is not available, so check it is
      // still ours before deleting.
      const current = await _idemRows.get(key).catch(() => null);
      if (current && current.createdAt === claimRow.createdAt && (current.result as { canvasId?: unknown }).canvasId === canvas.canvasId) {
        await _idemRows.delete(key).catch(() => false);
      }
      throw err;
    }
    return result;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await _idemRows.get(key);
    if (!existing) {
      const row = claim();
      if (await _idemRows.compareAndSwap(null, row)) return writeOwnRow(row);
      continue; // lost the claim: read the winner's on the next pass
    }
    const view = existing.result as unknown as T;
    if (await canvases.get(view.canvasId)) return view;
    if (Date.now() - Date.parse(existing.createdAt) <= IDEM_INFLIGHT_GRACE_MS) {
      if (await awaitCanvasRow(view.canvasId)) return view;
      if (!(await _idemRows.get(key))) continue; // the winner's write failed and released the claim
      throw new OpenwopError('idempotency_in_flight', 'A request with this idempotency key is still creating the canvas; retry after it completes.', 409, { idempotencyKey, retryAfter: 1 });
    }
    const row = claim();
    if (await _idemRows.compareAndSwap(existing, row)) return writeOwnRow(row);
    // another caller took the abandoned claim over first: read theirs on the next pass
  }
  throw new OpenwopError('idempotency_in_flight', 'The canvas create did not settle; retry.', 409, { idempotencyKey, retryAfter: 1 });
}

const IDEM_DAY_MS = 24 * 60 * 60 * 1000;
const IDEM_TTL_MS_DEFAULT = 14 * IDEM_DAY_MS;
const IDEM_SWEEP_DELETE_CAP = 500;
function idemTtlMs(): number {
  const days = Number(process.env.OPENWOP_CANVAS_IDEM_TTL_DAYS);
  return Number.isFinite(days) && days > 0 ? days * IDEM_DAY_MS : IDEM_TTL_MS_DEFAULT;
}

/** DATA-D7 — retention sweep for the EPHEMERAL create/write idempotency rows
 *  (`::c:`, `::w:`, and non-from-artifact `::ct:`). These are keyed by
 *  idempotencyKey, so they can't be reverse-cascaded when a canvas is deleted —
 *  after a delete they're orphan pointers to a dead canvas (and they cache the
 *  full CanvasRecordView incl. `state`, so they're not tiny). They're retry-window
 *  keys (seconds-to-minutes), so a multi-day TTL sits far beyond any real retry.
 *  The `ct:from-artifact:` reopen-dedup rows are EXEMPT — a legitimate reopen of
 *  the same artifact months later must still dedup, and the delete cascade already
 *  lifecycles them (deleteCanvasForTenant). Bounded (`SWEEP_DELETE_CAP`) and
 *  fail-contained (a bad row can't wedge the worker tick); an unparseable
 *  `createdAt` is KEPT. Piggybacks the webhook-delivery worker tick. */
export async function sweepExpiredCanvasIdem(now: number = Date.now()): Promise<number> {
  const cutoff = now - idemTtlMs();
  let all: IdemRow[];
  try { all = await _idemRows.list(); }
  catch (err) { log.warn('canvas idem sweep list failed', { error: err instanceof Error ? err.message : String(err) }); return 0; }
  let deleted = 0;
  for (const row of all) {
    if (deleted >= IDEM_SWEEP_DELETE_CAP) break;
    const op = row.key.split('::')[1] ?? ''; // the namespaced op after `${tenantId}::`
    if (op.startsWith('ct:from-artifact:')) continue; // exempt: reopen-dedup, cascade-lifecycled
    if (op.startsWith('ct:from-artifact-org:')) continue; // ADR 1160 D1: the org-keyed twin, same lifecycle
    const stamped = Date.parse(row.createdAt);
    if (!Number.isFinite(stamped) || stamped >= cutoff) continue; // keep fresh / unparseable
    try { if (await _idemRows.delete(row.key)) deleted++; }
    catch (err) { log.warn('canvas idem sweep delete failed', { key: row.key, error: err instanceof Error ? err.message : String(err) }); }
  }
  if (deleted > 0) log.info('canvas idem sweep', { deleted });
  return deleted;
}

// ── ADR 0464 P2 — DSAR subject erasure ───────────────────────────────────────
// Canvas version snapshots and canvas ownership are structurally-needed rows
// (version history + the ownership anchor must survive; deleting them would
// destroy other editors' history and drop the canvas), so a DSAR ANONYMIZES the
// subject's identifiers in place: `capturedBy` on EVERY version snapshot the
// subject captured (the ADR 0464 named fix — `canvasEditorRoutes` stamps a
// userId there for every canvas type app-wide), and a canvas's user-kind
// `ownerSubject`. The snapshot BYTES (canvas content) are untouched — they are
// other people's work; only the actor id is redacted. Written via the raw
// collections (no version bump, no lifecycle fan-out). Idempotent; tenant-scoped
// (versions by key prefix, canvases by their tenant field); fail-closed on
// falsy input.

/** DSAR eraser — anonymize `capturedBy` on the subject's version snapshots,
 *  their user-kind canvas `ownerSubject` and `metadata.producedBy`, tenant-wide. */
export async function eraseSubjectCanvas(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return;
  const { forms } = subjectKeyForms(subjectKey);
  // Version snapshots — tenant-bounded by the `${tenantId}:` key prefix.
  for (const v of await canvasVersions.listByPrefix(`${tenantId}:`)) {
    if (forms.has(v.capturedBy)) await canvasVersions.put({ ...v, capturedBy: ERASED });
  }
  // Canvas ownership — the tenant's canvases whose owner IS the erased subject —
  // and (ADR 0886 D4) the agent tools' provenance stamp `metadata.producedBy`
  // (slides / drawings / cad / campaign-studio / app-builder write
  // `{kind:'user', id}` when no agent profile drove the turn). One put per row.
  for (const c of await canvases.list()) {
    if (c.tenantId !== tenantId) continue;
    const ownerHit = Boolean(c.ownerSubject && c.ownerSubject.kind === 'user' && forms.has(c.ownerSubject.id));
    const meta = c.metadata && typeof c.metadata === 'object' && !Array.isArray(c.metadata) ? (c.metadata as Record<string, unknown>) : null;
    const pb = meta?.producedBy as { kind?: unknown; id?: unknown } | undefined;
    const producedHit = Boolean(pb && typeof pb === 'object' && pb.kind === 'user' && typeof pb.id === 'string' && forms.has(pb.id));
    if (!ownerHit && !producedHit) continue;
    await canvases.put({
      ...c,
      ...(ownerHit ? { ownerSubject: { kind: 'user' as const, id: ERASED } } : {}),
      ...(producedHit && meta ? { metadata: { ...meta, producedBy: { kind: 'user', id: ERASED } } as Json } : {}),
      updatedAt: new Date().toISOString(),
    });
  }
  // ADR 1169/1170 CAT-9 — the idempotency cache (`canvas:idem`) holds a COPY of
  // each created canvas's view, and `idemCreate` serves that copy back on a
  // same-key retry. The 14-day sweep reaches only the retry-window keys: the
  // `ct:from-artifact:` reopen-dedup rows are exempt from it and live as long as
  // their canvas. So the same two fields are scrubbed in every cached view.
  for (const row of await _idemRows.listForTenantIndexed(tenantId)) {
    if (row.tenantId !== tenantId) continue;
    const next = redactIdemResultSubject(row.result, forms);
    if (next) await _idemRows.put({ ...row, result: next });
  }
}

/** The subject-erasure redaction of one cached canvas view (pure): its user-kind
 *  `ownerSubject` and `metadata.producedBy`, the fields the canvas row loses.
 *  `null` when the view names nobody in `forms`. */
function redactIdemResultSubject(result: Json, forms: ReadonlySet<string>): Json | null {
  const owner = result.ownerSubject as { kind?: unknown; id?: unknown } | undefined;
  const ownerHit = Boolean(owner && typeof owner === 'object' && owner.kind === 'user' && typeof owner.id === 'string' && forms.has(owner.id));
  const meta = result.metadata && typeof result.metadata === 'object' && !Array.isArray(result.metadata) ? (result.metadata as Record<string, unknown>) : null;
  const pb = meta?.producedBy as { kind?: unknown; id?: unknown } | undefined;
  const producedHit = Boolean(pb && typeof pb === 'object' && pb.kind === 'user' && typeof pb.id === 'string' && forms.has(pb.id));
  if (!ownerHit && !producedHit) return null;
  return {
    ...result,
    ...(ownerHit ? { ownerSubject: { kind: 'user', id: ERASED } } : {}),
    ...(producedHit && meta ? { metadata: { ...meta, producedBy: { kind: 'user', id: ERASED } } as Json } : {}),
  };
}

/** ADR 1160 D4 — place a tenant-shared canvas in an org. A compare-and-swap that
 *  only SETS an unset `orgId` (a placed canvas is never re-homed here); the org
 *  must be one of the tenant's, and a project-owned canvas only goes to its
 *  project's org. Audited with ids only (`by` is a user id or `system:<reason>`).
 *  The row's content, version and `updatedAt` are untouched. */
export type CanvasOrgClaim = 'claimed' | 'already' | 'conflict' | 'not_found' | 'wrong_org';
export async function claimCanvasOrg(tenantId: string, canvasId: string, orgId: string, by: string): Promise<CanvasOrgClaim> {
  const org = await getOrg(orgId);
  if (!org || org.tenantId !== tenantId) return 'wrong_org';
  for (let attempt = 0; attempt < 3; attempt++) {
    const c = await canvases.get(canvasId);
    if (!c || c.tenantId !== tenantId) return 'not_found';
    if (c.orgId) return c.orgId === orgId ? 'already' : 'conflict';
    if (c.ownerSubject?.kind === 'project') {
      const projectOrg = await resolveSubjectOrg(tenantId, c.ownerSubject);
      if (projectOrg !== orgId) return 'wrong_org';
    }
    if (await canvases.compareAndSwap(c, { ...c, orgId })) {
      await appendAudit(tenantId, AUDIT_KIND_GOVERNANCE_DECISION, { domain: 'canvas', action: 'canvas.org-claim', canvasId, orgId, by })
        .catch((err: unknown) => log.warn('canvas_org_claim_audit_failed', { tenantId, canvasId, error: err instanceof Error ? err.message : String(err) }));
      return 'claimed';
    }
  }
  return 'conflict';
}

/** ADR 1211 D6 — the backfill's `refs` source for canvases: every asset token a
 *  canvas's state shows, with the canvas's org (the root when it predates ADR 1160's
 *  stamp) and its owning project. Registered once, at module load. */
registerAssetOwnerRefSource('canvases', async function* (tenantId) {
  for (const c of await canvases.listForTenantIndexed(tenantId)) {
    if (c.tenantId !== tenantId) continue;
    const projectId = c.ownerSubject?.kind === 'project' ? c.ownerSubject.id : c.projectId;
    for (const token of assetTokensInValue(c.state)) {
      yield { token, orgId: c.orgId || tenantId, ...(projectId ? { ownerSubject: { kind: 'project', id: projectId } } : {}) };
    }
  }
});

/** ADR 1160 D4 — where each tenant-shared canvas of a tenant would go, WITHOUT
 *  writing: a one-org tenant's canvases to that org, a project-owned canvas to its
 *  project's org, and everything else left shared (never guessed from the
 *  creator). Counts and ids only. `applyCanvasOrgPlan` performs it; the
 *  production run of that is a data write that needs the user's go. */
export interface CanvasOrgPlan { tenantId: string; unstamped: number; place: Array<{ canvasId: string; orgId: string; why: 'one-org-tenant' | 'project-owned' }>; leftShared: number }
export async function planCanvasOrgBackfill(tenantId: string): Promise<CanvasOrgPlan> {
  const orgs = await listOrgs(tenantId);
  const only = orgs.length === 1 ? orgs[0]!.orgId : undefined;
  const plan: CanvasOrgPlan = { tenantId, unstamped: 0, place: [], leftShared: 0 };
  for (const c of await canvases.listForTenantIndexed(tenantId)) {
    if (c.tenantId !== tenantId || c.orgId) continue;
    plan.unstamped++;
    if (c.ownerSubject?.kind === 'project') {
      const projectOrg = await resolveSubjectOrg(tenantId, c.ownerSubject);
      if (projectOrg && orgs.some((o) => o.orgId === projectOrg)) { plan.place.push({ canvasId: c.canvasId, orgId: projectOrg, why: 'project-owned' }); continue; }
    }
    if (only) plan.place.push({ canvasId: c.canvasId, orgId: only, why: 'one-org-tenant' });
    else plan.leftShared++;
  }
  return plan;
}
/** ADR 1160 D4 — the backfill plan for every tenant that holds an unstamped
 *  canvas, with a digest of exactly what would be placed. The operator route
 *  shows the counts and the digest; an apply must send the digest back, so it
 *  writes only the plan that was reviewed (a canvas created or placed since
 *  changes the digest). */
export async function planCanvasOrgBackfillAll(): Promise<{ plans: CanvasOrgPlan[]; digest: string }> {
  const tenants = new Set<string>();
  for (const c of await canvases.list()) if (!c.orgId) tenants.add(c.tenantId);
  const plans: CanvasOrgPlan[] = [];
  for (const t of [...tenants].sort()) plans.push(await planCanvasOrgBackfill(t));
  const lines = plans.flatMap((p) => p.place.map((x) => `${p.tenantId}\u0000${x.canvasId}\u0000${x.orgId}`)).sort();
  return { plans, digest: createHash('sha256').update(lines.join('\n')).digest('hex') };
}

export async function applyCanvasOrgPlan(plan: CanvasOrgPlan, by: `system:${string}`): Promise<Record<CanvasOrgClaim, number>> {
  const out: Record<CanvasOrgClaim, number> = { claimed: 0, already: 0, conflict: 0, not_found: 0, wrong_org: 0 };
  for (const p of plan.place) out[await claimCanvasOrg(plan.tenantId, p.canvasId, p.orgId, by)]++;
  return out;
}

/** Register the canvas DSAR eraser (idempotent — the seam dedupes by reference).
 *  Called from the host-erasers boot step (host/hostSubjectErasers.ts). */
export function registerCanvasErasure(): void {
  registerSubjectEraser(eraseSubjectCanvas);
  registerSubjectExporter(exportSubjectCanvas, { mirrors: ['eraseSubjectCanvas'] });
}

function deepMerge(base: Json, patch: Json): Json {
  const out: Json = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    const cur = out[k];
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !Array.isArray(cur)
      ? deepMerge(cur as Json, v as Json)
      : v;
  }
  return out;
}

function project(state: Json, fields: unknown): Json {
  if (!Array.isArray(fields) || fields.length === 0) return state;
  const out: Json = {};
  for (const f of fields) if (typeof f === 'string' && f in state) out[f] = state[f];
  return out;
}

/** ADR 0865 B19 — the type's registered catalog validator (the SAME function the
 *  editor PATCH runs) over a whole state. Errors refuse with `validation_error`;
 *  warnings pass, as in the editor. A type with no validator passes. */
export function assertCanvasStateValid(canvasTypeId: string, state: Json): void {
  const validate = canvasTypeValidator(canvasTypeId);
  if (!validate) return;
  const { errors } = validate(state as Record<string, unknown>);
  if (errors.length) {
    throw new OpenwopError('validation_error', `canvas state violates the component catalog: ${errors[0]!.message}`, 422, { errors: [...errors] });
  }
}

const runCanvasRefusal = (code: string, message: string, extra: Record<string, unknown> = {}): Error =>
  Object.assign(new Error(message), { code, ...extra });

/** ONE not-found for the run lane: a missing canvas and a refused one read the same. */
const canvasNotFound = (canvasId: string): Error => runCanvasRefusal('canvas_not_found', notFoundInRun(`canvas ${canvasId} not found`));

/**
 * ADR 0865 B17 — THE run-lane canvas gate. `ctx.canvas` read/write/create and
 * `ctx.dataIntegration.applyBinding` call it, and nothing in the run lane reaches
 * a canvas around it. The editor's own gate takes a `Request`, so what is shared
 * with it is every part that is not request-shaped, read from the one type
 * registration `registerCanvasEditorRoutes` writes:
 *
 *   1. tenant (the caller loaded the row; a foreign row never reaches here);
 *   2. the type's owning feature (toggle + plan), `host_capability_disabled`;
 *   3. a PRIVILEGED type (its routes add an `authorize(req)` gate) is refused —
 *      no run can satisfy a request predicate, so the lane fails closed;
 *   4. the role floor: the run's person (actor, else causing member) holds
 *      `workspace:read|write` in the tenant (ADR 0837's floor; no person ⇒ no
 *      check, as for every feature surface), `forbidden_scope`. It is ADR
 *      0822's `hasWorkflowScope` (through `runPersonHasWorkflowScope`, which
 *      also knows a child run's personal workspace), the in-run twin of the HTTP door, so a
 *      configured operator key's run is the tenant's own principal here too;
 *   5. a subject-owned canvas needs a person who may read it
 *      (`canvasReadAllowed`, shared with the editor + chat tools) — refused as
 *      the SAME `canvas_not_found` a missing id answers. A PERSON's own canvas
 *      needs that person as the run's ACTOR: the causing member only narrows
 *      (ADR 0832 D3), so an owner who merely caused the run is refused too, and
 *      told why (`forbidden`: they know the canvas exists). A run somebody else
 *      started (`runOwnerActor.ts`) is read by that person, so it gets the
 *      not-found of a missing canvas, which says why it may be one;
 *   6. ADR 0886 D1 — a WRITE additionally needs `canvasWriteAllowed` (write on
 *      the owner subject, in its own org), `forbidden_scope`.
 */
export async function assertCanvasRunAccess(
  scope: BundleScope,
  canvas: { canvasId: string; canvasTypeId: string; ownerSubject?: Subject; orgId?: string },
  need: 'read' | 'write',
): Promise<void> {
  const access = await resolveCanvasTypeAccess(canvas.canvasTypeId, { tenantId: scope.tenantId, ...(scope.actingUserId ? { userId: scope.actingUserId } : {}) });
  if (!access.allowed) {
    throw runCanvasRefusal('host_capability_disabled', `feature '${access.toggleId}' is not enabled for this tenant — ctx.canvas cannot use '${canvas.canvasTypeId}' canvases`,
      { capability: 'host.canvas', canvasTypeId: canvas.canvasTypeId, feature: access.toggleId, blockedBy: access.blockedBy });
  }
  if (isPrivilegedCanvasType(canvas.canvasTypeId)) {
    throw runCanvasRefusal('host_capability_disabled', `'${canvas.canvasTypeId}' canvases are privileged and cannot be used from a workflow run`,
      { capability: 'host.canvas', canvasTypeId: canvas.canvasTypeId, blockedBy: 'privileged' });
  }
  const person = runOrgScopeSubject(scope);
  if (person) {
    const needed = need === 'write' ? 'workspace:write' : 'workspace:read';
    if (!(await runPersonHasWorkflowScope(scope, needed))) {
      throw new OpenwopError('forbidden_scope', `Missing required scope: ${needed}`, 403, { requiredScope: needed });
    }
  }
  if (canvas.ownerSubject?.kind === 'user' && canvas.ownerSubject.id === person && !scope.actingUserId && !inRunStartedByOther()) {
    throw new OpenwopError(
      'forbidden',
      'This canvas is private to one person. This run was started on their behalf, for example by another workflow, so it cannot use the canvas. Use it in the workflow that person starts, or share it with a project first.',
      403,
      { canvasId: canvas.canvasId, reason: 'private_canvas_needs_its_owner' },
    );
  }
  // ADR 1160 D2/D6 — a run with no person (a schedule, a webhook) has no org
  // to be checked in; it keeps the tenant-wide reach it had, said explicitly.
  const runCaller: CanvasCaller = person ? { subject: person } : { orgSystemLane: 'system:run-without-person' };
  if (!(await canvasReadAllowed(scope.tenantId, canvas, runCaller))) {
    throw canvasNotFound(canvas.canvasId);
  }
  // ADR 0886 D1 — a write needs WRITE on the owner subject (its own org), not
  // the run person's tenant-wide write plus read.
  if (need === 'write' && !(await canvasWriteAllowed(scope.tenantId, canvas, runCaller))) {
    throw new OpenwopError('forbidden_scope', 'Missing required scope: workspace:write on the canvas owner', 403, { requiredScope: 'workspace:write' });
  }
}

export interface CanvasSurface {
  read(canvasId: string, opts?: { fields?: unknown; consistency?: unknown }): Promise<{ canvasId: string; state: Json; canvasTypeId: string; version: number }>;
  write(canvasId: string, mutation: Json, opts?: { expectedVersion?: number; merge?: 'shallow' | 'deep' | 'replace'; idempotencyKey?: string }): Promise<{ canvasId: string; newVersion: number }>;
  create(args: { canvasTypeId: string; projectId?: string; name?: string; initialState?: Json; metadata?: Json; idempotencyKey?: string }): Promise<{ canvasId: string; canvasTypeId: string; name?: string; projectId?: string; createdAt: string }>;
  invoke(targetCanvasId: string, workflowId: string, args: Json, opts?: { awaitTerminal?: boolean; timeoutMs?: number; circuitBreaker?: unknown; idempotencyKey?: string }): Promise<{ childRunId: string; result?: unknown; circuitOpen?: boolean; terminalStatus?: string; error?: unknown }>;
}

export function createCanvasSurface(scope: BundleScope): CanvasSurface {
  const tenantId = scope.tenantId;
  const idem = (key: string): string => `${tenantId}::${key}`;

  async function load(canvasId: string): Promise<Canvas> {
    const c = await canvases.get(canvasId);
    if (!c || c.tenantId !== tenantId) throw canvasNotFound(canvasId);
    return c;
  }

  return {
    async read(canvasId, opts) {
      const c = await load(canvasId);
      // ADR 0865 B17 — the one run-lane gate (ADR 0820 G3's type gate is step 2).
      await assertCanvasRunAccess(scope, c, 'read');
      return { canvasId, state: project(c.state, opts?.fields), canvasTypeId: c.canvasTypeId, version: c.version };
    },

    async write(canvasId, mutation, opts) {
      // B17 — the gate runs before the idempotency cache, so a cached result is
      // not a way around a refusal.
      await assertCanvasRunAccess(scope, await load(canvasId), 'write');
      if (opts?.idempotencyKey) {
        const cached = await idemGet<{ canvasId: string; newVersion: number }>(idem(`w:${opts.idempotencyKey}`));
        if (cached) return cached;
      }
      // ADR 0865 B18/B19 — the editor's write path: CAS retry, the live-room
      // veto and the after-write fan-out, plus the type's validator on the
      // resulting state. The run lane keeps its `shallow` default and takes no
      // snapshot (runs create canvases; they don't iterate them).
      const out = await updateCanvasForTenant(tenantId, canvasId, (mutation ?? {}) as Json, {
        merge: opts?.merge ?? 'shallow',
        ...(opts?.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
        validate: true,
      });
      if (!out) throw canvasNotFound(canvasId);
      if (opts?.idempotencyKey) return idemPut(idem(`w:${opts.idempotencyKey}`), out);
      return out;
    },

    async create({ canvasTypeId, projectId, name, initialState, metadata, idempotencyKey }) {
      // B17 on a canvas that does not exist yet: tenant-owned, so steps 2–4 apply.
      await assertCanvasRunAccess(scope, { canvasId: '(new)', canvasTypeId }, 'write');
      assertCanvasStateValid(canvasTypeId, ((initialState as Json) ?? {}));
      const now = new Date().toISOString();
      const canvas: Canvas = {
        canvasId: `canvas-${randomUUID()}`,
        tenantId,
        canvasTypeId,
        ...(name !== undefined ? { name } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        state: (initialState as Json) ?? {},
        version: 1,
        ...(metadata !== undefined ? { metadata: metadata as Json } : {}),
        createdAt: now,
        updatedAt: now,
      };
      const out = { canvasId: canvas.canvasId, canvasTypeId, ...(name ? { name } : {}), ...(projectId ? { projectId } : {}), createdAt: now };
      // CANVAS-IDEM-ORPHAN-1: claim the key, THEN write the row (see idemCreate).
      if (idempotencyKey) return idemCreate(idem(`c:${idempotencyKey}`), idempotencyKey, canvas, out);
      await canvases.put(canvas);
      return out;
    },

    async invoke(targetCanvasId, workflowId, args, opts) {
      // Surface-direct callers (no app boot) have no dispatcher — stay honest.
      if (!_invokeDeps) {
        log.info('canvas invoke: dispatcher not initialized (surface-direct)', { targetCanvasId, workflowId });
        return { childRunId: `canvas-invoke-${randomUUID()}`, result: { demo: 'run dispatcher not initialized' } };
      }
      const { storage, getWorkflow, executeRun } = _invokeDeps;

      // Circuit breaker: after N consecutive child-run failures for this
      // target, open the circuit (configurable threshold; default 5).
      const cbKey = `${tenantId}::${targetCanvasId}`;
      const threshold = Number((opts?.circuitBreaker as { threshold?: number } | undefined)?.threshold ?? 5);
      if ((_circuit.get(cbKey) ?? 0) >= threshold) {
        log.warn('canvas invoke: circuit open', { targetCanvasId, failures: _circuit.get(cbKey) });
        return { childRunId: '', circuitOpen: true };
      }

      // Recursion/depth guard — walk the parentRunId ancestor chain.
      const ancestors: string[] = [];
      let cursor = scope.runId;
      while (cursor && ancestors.length < MAX_INVOKE_DEPTH) {
        const a = await storage.getRun(cursor);
        if (!a) {
          if (cursor === scope.runId) throw new OpenwopError('not_found', 'Parent run not found in this tenant.', 404);
          break;
        }
        if (a.tenantId !== tenantId) throw new OpenwopError('not_found', 'Parent run not found in this tenant.', 404);
        ancestors.push(a.workflowId);
        cursor = a.parentRunId;
      }
      if (ancestors.length >= MAX_INVOKE_DEPTH) {
        throw Object.assign(new Error(`canvas invoke depth ${ancestors.length} exceeds ${MAX_INVOKE_DEPTH}`), { code: 'canvas_invoke_depth_exceeded' });
      }
      if (ancestors.includes(workflowId)) {
        throw Object.assign(new Error(`canvas invoke cycle: '${workflowId}' already in ancestor chain`), { code: 'canvas_invoke_cycle_detected' });
      }

      const wf = await getWorkflow(tenantId, workflowId);
      if (!wf) {
        throw Object.assign(new Error(`canvas invoke: workflow '${workflowId}' not found`), { code: 'canvas_invoke_workflow_not_found' });
      }

      const parentRow = scope.runId ? await storage.getRun(scope.runId) : null;
      if (scope.runId && (!parentRow || parentRow.tenantId !== tenantId)) throw new OpenwopError('not_found', 'Parent run not found in this tenant.', 404);
      const inherited = inheritedRunMetadata(parentRow?.metadata as Record<string, unknown> | undefined);
      const childRunId = randomUUID();
      const now = new Date().toISOString();
      const childRun: RunRecord = {
        runId: childRunId,
        workflowId,
        tenantId,
        ...(scope.scopeId ? { scopeId: scope.scopeId } : {}),
        status: 'pending',
        inputs: (args as Json) ?? {},
        // ADR 0832 D3 — the invoking run's person bounds the child's orgs (it
        // narrows; the child still acts for nobody, as before).
        metadata: { causationCanvasId: targetCanvasId, ...inherited, ...limitsForChildRun(parentRow?.metadata as Record<string, unknown> | undefined), ...(runOrgScopeSubject(scope) ? { orgScopeSubject: runOrgScopeSubject(scope) } : {}) },
        configurable: {},
        ...(scope.runId ? { parentRunId: scope.runId } : {}),
        createdAt: now,
        updatedAt: now,
      };
      // ADR 0987 D3 / Q1 — a cross-canvas child: a new run for the monthly plan,
      // inside its parent's concurrency slot.
      await insertRunWithStartContext(storage, childRun, { definition: wf.definition, admission: chargedAdmission() });

      // awaitTerminal:false → fire-and-forget; return the id immediately.
      if (opts?.awaitTerminal === false) {
        void executeRun(storage, childRun, wf.definition, {}).catch((err) => log.warn('canvas child run (async) failed', { childRunId, error: err instanceof Error ? err.message : String(err) }));
        return { childRunId };
      }

      // Await terminal (executeRun resolves at terminal/suspend). Optional
      // timeout: stop waiting but let the run continue in the background.
      const runP = executeRun(storage, childRun, wf.definition, {}).catch(() => undefined);
      let timedOut = false;
      if (opts?.timeoutMs && opts.timeoutMs > 0) {
        await Promise.race([runP, new Promise<void>((r) => setTimeout(() => { timedOut = true; r(); }, opts.timeoutMs))]);
        if (timedOut) return { childRunId, result: { timedOut: true } };
      } else {
        await runP;
      }

      const finalChild = await storage.getRun(childRunId);
      const status = finalChild?.status ?? 'failed';
      // Circuit-breaker bookkeeping: count failures, reset on success.
      _circuit.set(cbKey, status === 'failed' ? (_circuit.get(cbKey) ?? 0) + 1 : 0);

      const result = snapshotRunVariables(childRunId) ?? {};
      const out: { childRunId: string; result?: unknown; circuitOpen?: boolean; terminalStatus?: string; error?: unknown } = {
        childRunId,
        ...(TERMINAL_RUN.includes(status) ? { terminalStatus: status } : {}),
        result,
        ...(finalChild?.error ? { error: finalChild.error } : {}),
      };
      return out;
    },
  };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSubjectCanvas`, matched the
 * SAME way (`subjectKeyForms`, the tenant's version key prefix and canvases):
 *  - `canvasVersionsCaptured`: the version snapshots the person captured, as
 *    metadata only. The snapshot bytes are the canvas's content, which other
 *    editors wrote too, and the eraser keeps them for the same reason;
 *  - `canvasesOwned`: canvases the person owns (a user-kind owner), with their
 *    state: a personal canvas is the person's own work;
 *  - `canvasesProduced`: canvases an agent tool stamped as produced for the
 *    person (`metadata.producedBy`) that they do not own, as a reference only.
 * Read only.
 */
export async function exportSubjectCanvas(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const captured: unknown[] = [];
  for (const v of await canvasVersions.listByPrefix(`${tenantId}:`)) {
    if (v.tenantId !== tenantId || !forms.has(v.capturedBy)) continue;
    captured.push({ versionId: v.versionId, canvasId: v.canvasId, version: v.version, capturedBy: v.capturedBy, capturedAt: v.capturedAt });
  }
  const owned: unknown[] = [];
  const produced: unknown[] = [];
  for (const c of await canvases.list()) {
    if (c.tenantId !== tenantId) continue;
    const ownerHit = Boolean(c.ownerSubject && c.ownerSubject.kind === 'user' && forms.has(c.ownerSubject.id));
    const meta = c.metadata && typeof c.metadata === 'object' && !Array.isArray(c.metadata) ? (c.metadata as Record<string, unknown>) : null;
    const pb = meta?.producedBy as { kind?: unknown; id?: unknown } | undefined;
    const producedHit = Boolean(pb && typeof pb === 'object' && pb.kind === 'user' && typeof pb.id === 'string' && forms.has(pb.id));
    const ref = { canvasId: c.canvasId, canvasTypeId: c.canvasTypeId, ...(c.name ? { name: c.name } : {}), ...(c.orgId ? { orgId: c.orgId } : {}), version: c.version, createdAt: c.createdAt, updatedAt: c.updatedAt };
    if (ownerHit) owned.push({ ...ref, ownerSubject: c.ownerSubject, state: c.state, ...(producedHit ? { producedBy: pb } : {}) });
    else if (producedHit) produced.push({ ...ref, producedBy: pb });
  }
  return {
    ...(captured.length ? { canvasVersionsCaptured: captured } : {}),
    ...(owned.length ? { canvasesOwned: owned } : {}),
    ...(produced.length ? { canvasesProduced: produced } : {}),
  };
}
