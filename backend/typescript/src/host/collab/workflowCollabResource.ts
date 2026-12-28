/**
 * ADR 0481 — the WORKFLOW collab resource (ADR 0364 P2): builder multiplayer
 * over the existing collab transport. One room per workflow
 * (`wf:<workflowId>` — namespaced so the two resource kinds can never
 * collide in the room map, leases, snapshots, or seed claims).
 *
 * Authority (the D2 lock/derive doctrine): while a room lives, the room is
 * the head's ONLY writer — REST save/rollback/lifecycle 409
 * (`workflow_room_live`, checked via `workflowRoomLive` below). The derive
 * reads the `definition` ROOT SCALAR each client writes on its autosave
 * cadence (the FE-serialized head candidate — NO server-side serializer to
 * drift; every room member is an authorized editor with identical REST save
 * authority, so the scalar grants nothing new), validates it closed-world,
 * and writes the head through the full save trio — the ADR 0474 pairing
 * ratchet holds at the derive site. A failing validation SKIPS the derive
 * (stale beats invalid — the canvas doctrine).
 */
import type * as Y from 'yjs';
import type { Request } from 'express';
import { registerCollabResourceDriver, hasLiveRoomGlobal, pruneCollabSnapshot, type RoomMeta } from './collabRoom.js';
import { COLLAB_TOGGLE_ID, mintCollabTicket, claimCollabSeed, deleteCollabSeedClaim, deleteCollabSeedClaimsAnyTenant } from './collabServer.js';
import { getOwned, recordOwnership, SHARED_WORKFLOW_ID } from '../workflowOwnership.js';
import { isHostDriverWorkflowId } from '../workflowId.js';
import { lifecycleOf } from '../workflowLifecycle.js';
import { recordRevision } from '../workflowRevisions.js';
import { requireWorkflowWrite } from '../workflowWriteAuthority.js';
import { registerWorkflowIfUnchanged, onWorkflowDeleted, readRegisteredWorkflowFresh } from '../workflowsRegistry.js';
import { validateWorkflowDefinition } from '../workflowDefinitionValidation.js';
import { getChainBackedWorkflow } from '../chainBackedWorkflows.js';
import { assertNoDisabledPacks } from '../packEnablement.js';
import { preserveDroppedFields } from '../preserveDroppedFields.js';
import { requireFeatureEnabled, toggleSubjectOf } from '../../features/featureRoute.js';
import { resolveOne } from '../featureToggles/service.js';
import { tenantOf } from '../requestSubject.js';
import { OpenwopError } from '../../types.js';
import { createLogger } from '../../observability/logger.js';
import type { BackendFeature } from '../../features/types.js';
import type { WorkflowDefinition } from '../../executor/types.js';
import { definitionWriterKey, type WorkflowWriter } from '../workflowWriter.js';
import { workflowClientReader } from '../workflowClientAccess.js';

const log = createLogger('host.collab.workflow');

export const WORKFLOW_COLLAB_TOGGLE_ID = 'workflow-collab';
export const WORKFLOW_ROOM_PREFIX = 'wf:';

/** Shared definitions never open rooms — every tenant can read them, and a room
 *  would make one tenant their author. Single-sourced (ADR 0788); widened to the
 *  ADR 0789 SHARED predicate, which adds the two seeded demo walkthroughs (their
 *  one row is shared by every seeded tenant exactly like `wf.seed.*`). */
const RESERVED_PUBLIC_ID = SHARED_WORKFLOW_ID;

export const workflowRoomId = (workflowId: string): string => `${WORKFLOW_ROOM_PREFIX}${workflowId}`;

/** The REST-lock predicate (save/rollback/lifecycle call this): true iff ANY
 *  instance holds a live room for the workflow. */
export async function workflowRoomLive(workflowId: string): Promise<boolean> {
  return hasLiveRoomGlobal(workflowRoomId(workflowId));
}

/** Shared eligibility: which workflows may open rooms at all. */
export async function workflowCollabEligible(tenantId: string, workflowId: string): Promise<boolean> {
  if (!workflowId || RESERVED_PUBLIC_ID.test(workflowId)) return false;
  if (isHostDriverWorkflowId(workflowId)) return false; // the host is the author
  if (getChainBackedWorkflow(workflowId)) return false; // the chain is the author
  return (await getOwned(tenantId, workflowId)) !== null;
}

/* ── the derive driver ──────────────────────────────────────────────────── */

/**
 * Write what `next` makes of the stored head, only while it is still the head, with its
 * ownership row and revision. `null` when the workflow was deleted meanwhile.
 */
async function saveHead(
  tenantId: string, workflowId: string, writer: WorkflowWriter, createdBy: string | undefined,
  next: (head: WorkflowDefinition | null) => WorkflowDefinition,
): Promise<WorkflowDefinition | null> {
  let def: WorkflowDefinition | null = null;
  for (let attempt = 0; attempt < 8 && !def; attempt++) {
    const head = await readRegisteredWorkflowFresh(workflowId);
    def = await registerWorkflowIfUnchanged(next(head.def), head.raw, writer);
  }
  if (!def) throw new Error(`workflow ${workflowId} kept changing while its room was saved`);
  // Code-review H2 — the delete-resurrection TOCTOU: a DELETE landing between
  // the eligibility check and the register would be silently undone (and
  // the orphan def publicly readable). Re-check ownership AFTER the register;
  // gone ⇒ tear the resurrection back down (hook prunes are idempotent).
  if (!(await getOwned(tenantId, workflowId))) {
    const { deleteRegisteredWorkflow } = await import('../workflowsRegistry.js');
    deleteRegisteredWorkflow(workflowId, [tenantId]);
    log.warn('collab save raced a delete — resurrection torn down', { workflowId });
    return null;
  }
  const name = typeof def.metadata?.name === 'string' ? def.metadata.name : undefined;
  // Code-review M2 — pass the denormalized lifecycle flags like every other
  // write site (omitting them CLEARED transient/archivedAt on the row).
  const lc = lifecycleOf(def);
  await recordOwnership(tenantId, workflowId, {
    ...(name !== undefined ? { name } : {}),
    nodeCount: def.nodes.length,
    ...(lc.transient !== undefined ? { transient: lc.transient } : {}),
    ...(lc.archivedAt !== undefined ? { archivedAt: lc.archivedAt } : {}),
  });
  await recordRevision(tenantId, def, createdBy !== undefined ? { createdBy } : undefined);
  return def;
}

async function deriveWorkflowHead(roomId: string, doc: Y.Doc, meta: RoomMeta): Promise<void> {
  const workflowId = roomId.slice(WORKFLOW_ROOM_PREFIX.length);
  const root = doc.getMap<unknown>('doc');
  const raw = root.get('definition');
  if (typeof raw !== 'string' || raw.length === 0) return; // nothing serialized yet
  let candidate: WorkflowDefinition;
  try {
    candidate = JSON.parse(raw) as WorkflowDefinition;
  } catch {
    log.warn('collab workflow derive skipped — definition scalar is not JSON', { workflowId });
    return;
  }
  // The scalar must be for THIS workflow (a client bug writing another id
  // would otherwise cross-write heads through the derive's authority).
  if (candidate.workflowId !== workflowId) {
    log.warn('collab workflow derive skipped — definition id mismatch', { workflowId, got: candidate.workflowId });
    return;
  }
  // The tenant must still own the head (deletion raced the derive) and it
  // must remain room-eligible (a chain-conversion mid-session).
  if (!(await workflowCollabEligible(meta.tenantId, workflowId))) {
    log.warn('collab workflow derive skipped — no longer eligible', { workflowId });
    return;
  }
  // validateWorkflowDefinition THROWS on a bad body (the route contract) —
  // here a failing candidate SKIPS the derive (stale beats invalid).
  let validated: WorkflowDefinition;
  try {
    validated = validateWorkflowDefinition(candidate);
  } catch (err) {
    log.warn('collab workflow derive skipped — failed validation (stale beats invalid)', { workflowId, error: err instanceof Error ? err.message : String(err) });
    return;
  }
  candidate = validated;
  // Code-review M1 — the ADR 0194 registration choke applies to EVERY
  // registration path: a room member must not register nodes from packs the
  // workspace disabled (REST would 403 the same write).
  try {
    await assertNoDisabledPacks(candidate, meta.tenantId);
  } catch (err) {
    log.warn('collab workflow derive skipped — disabled packs', { workflowId, error: err instanceof Error ? err.message : String(err) });
    return;
  }
  // The room carries content, NEVER lifecycle (verb-owned): strip whatever
  // the client serialized (code-review M3 — a headless-lifecycle workflow
  // would otherwise register a client-chosen transient/archivedAt verbatim),
  // then reapply the CURRENT head's.
  //
  // ADR 0524 — a room peer on an older bundle serializes a definition with no
  // node `inputs` (and no def-level `variables`), and the room's `definition`
  // scalar is last-writer-wins, so that peer would erase what a corrected peer
  // just restored — with REST autosave suspended, nothing corrects it.
  //
  // The derive MERGES, exactly like the REST route, reusing the head read above.
  //
  // §Correction (code review): an earlier cut SKIPPED the derive here, on the
  // reasoning that "the room re-derives on the next edit, so skipping costs one
  // derive rather than the data". Both halves of that were wrong. `evict()`
  // runs a FORCED derive at room close — the documented canonical parity point —
  // so a skip there means the entire session's graph never reaches the head,
  // while REST save 409s (`workflow_room_live`) for the whole session. And it is
  // STICKY: a pre-0523 peer writes stripped nodes into the durable Y snapshot,
  // so every later peer deserializes stripped, serializes stripped, and skips
  // again — across sessions, until someone retypes the values by hand.
  //
  // So this lane MERGES, exactly like the REST route. Consistency is the point:
  // two write paths with different loss semantics is how this class started.
  // ADR 0770 D2 (grade-code WBCD-7) — durable before the ownership/revision writes
  // below, like every REST write lane.
  //
  // ADR 0787 (note of 2026-12-26): the room holds many hands and its snapshot names none
  // of them, so a derive keeps the writer the head already has. `recordRoomKey` may set
  // it on ANOTHER instance, so the head is read from storage, not from this instance's
  // cache, and written only if it is still that one.
  const content = candidate;
  const def = await saveHead(meta.tenantId, workflowId, 'unchanged', 'collab', (current) => {
    const collabMerge = preserveDroppedFields(content, current);
    if (collabMerge.preserved.length > 0) {
      log.warn('collab workflow derive restored fields a peer dropped', {
        workflowId, preserved: collabMerge.preserved,
      });
    }
    const merged = collabMerge.preserved.length > 0 ? collabMerge.definition : content;
    const lifecycle = (current?.metadata as { lifecycle?: unknown } | undefined)?.lifecycle;
    const strippedMeta = { ...(merged.metadata ?? {}) } as Record<string, unknown>;
    delete strippedMeta.lifecycle;
    return {
      ...merged,
      metadata: (lifecycle !== undefined ? { ...strippedMeta, lifecycle } : strippedMeta) as WorkflowDefinition['metadata'],
    } as WorkflowDefinition;
  });
  if (def) log.info('collab derived workflow head', { workflowId, nodes: def.nodes.length });
}

/**
 * A key was let into the workflow's room, where it can change the content. Edits in a
 * room carry no author (not across instances, not in its snapshot), so the key counts
 * as the last writer from the moment it joins. The room's own derives keep that; a
 * person's save after the room closes ends it.
 */
export async function recordRoomKey(tenantId: string, workflowId: string, keySubject: string): Promise<void> {
  const { def } = await readRegisteredWorkflowFresh(workflowId);
  if (!def || definitionWriterKey(def) === keySubject) return;
  await saveHead(tenantId, workflowId, { by: keySubject }, undefined, (head) => {
    if (!head) throw new Error(`workflow ${workflowId} was deleted`);
    return head;
  });
}

registerCollabResourceDriver('workflow', {
  derive: (roomId, doc, meta) => deriveWorkflowHead(roomId, doc, meta),
});

/* ── deletion hygiene ───────────────────────────────────────────────────── */

onWorkflowDeleted(async (workflowId, tenantIds) => {
  const roomId = workflowRoomId(workflowId);
  await pruneCollabSnapshot(roomId);
  // Code-review H1 — the seed claim MUST die with the workflow: a stale
  // consumed claim over an empty snapshot means seed:false for every client
  // of a recreated id, forever (no heal path in this lane).
  if (tenantIds && tenantIds.length > 0) {
    for (const t of tenantIds) await deleteCollabSeedClaim(t, roomId);
  } else {
    await deleteCollabSeedClaimsAnyTenant(roomId);
  }
});

/* ── the feature: toggle + ticket/claim-seed routes ─────────────────────── */

async function requireWorkflowCollabAccess(req: Request): Promise<{ tenantId: string; workflowId: string }> {
  await requireFeatureEnabled(req, COLLAB_TOGGLE_ID, 'Real-time collaboration');
  // ADR 0770 D1 — a room's derive registers the head, so a ticket IS a write:
  // the same `workspace:write` gate as the REST write verbs (a viewer joining
  // a room could otherwise rewrite the workflow the REST routes refuse them).
  await requireWorkflowWrite(req);
  const tenantId = tenantOf(req);
  const workflowId = req.params.workflowId ?? '';
  // The resource's own toggle — same UNIFORM 404 body as every other miss.
  const assignment = await resolveOne(WORKFLOW_COLLAB_TOGGLE_ID, toggleSubjectOf(req));
  if (!assignment?.enabled) throw new OpenwopError('not_found', 'workflow not found', 404, {});
  if (!(await workflowCollabEligible(tenantId, workflowId))) {
    throw new OpenwopError('not_found', 'workflow not found', 404, {});
  }
  // ADR 1132 — a ticket is a write, so a client's definition needs write in that client.
  if (!(await workflowClientReader(req, tenantId, 'workspace:write')(await getOwned(tenantId, workflowId)))) {
    throw new OpenwopError('not_found', 'workflow not found', 404, {});
  }
  return { tenantId, workflowId };
}

export const workflowCollabFeature: BackendFeature = {
  id: WORKFLOW_COLLAB_TOGGLE_ID,
  registerRoutes: ({ app }) => {
    app.post('/host/openwop-app/workflow-collab/:workflowId/ticket', (req, res, next) => {
      void (async () => {
        try {
          const { tenantId, workflowId } = await requireWorkflowCollabAccess(req);
          // The ticket is scoped to the NAMESPACED room id — it can never
          // authorize a canvas room for a same-named id (and vice versa).
          res.json({ ticket: mintCollabTicket(tenantId, workflowRoomId(workflowId), Date.now(), req.principal?.principalId) });
        } catch (err) { next(err); }
      })();
    });
    app.post('/host/openwop-app/workflow-collab/:workflowId/claim-seed', (req, res, next) => {
      void (async () => {
        try {
          const { tenantId, workflowId } = await requireWorkflowCollabAccess(req);
          const seed = await claimCollabSeed(tenantId, workflowRoomId(workflowId), req.principal?.principalId ?? tenantId);
          res.json({ seed });
        } catch (err) { next(err); }
      })();
    });
  },
  toggleDefault: {
    id: WORKFLOW_COLLAB_TOGGLE_ID,
    label: 'Workflow builder multiplayer',
    description:
      'Real-time co-editing of workflow drafts in the builder (Yjs CRDT over the shared collab transport). Live only when BOTH this and realtime-collab are on.',
    category: 'Documents',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'workflow-collab',
  },
};
