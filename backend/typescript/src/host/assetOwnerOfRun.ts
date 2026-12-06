/**
 * ADR 1211 D4 — who owns bytes a run generated (an AI image, video or speech
 * output, the generic image-emit node).
 *
 * Derived from the run's host-written attribution only, the same keys the other
 * run-scoped gates read, so a caller cannot point its output at someone else's
 * org or project:
 *  - the client org, from `runClientStamp` (ADR 0944 D2; `runClientOrg.ts`);
 *  - the project, from `runProject` (ADR 1133; a project board card, a
 *    project-fired schedule, or a feature resolver);
 *  - when both exist and differ, the project's org (`resolveSubjectOrg`) wins,
 *    because a project's bytes must be read by the project's rule (D1: the
 *    project's org always equals `orgId`).
 *
 * Nothing is stamped on the run (ADR 1133's "derived, never stamped" holds). A
 * fork copies its metadata verbatim, so a fork that generates again is owned by
 * the same org.
 *
 * Never throws: storing a generated image must not fail on this. A run that
 * cannot be read, or carries a refused stamp, is owned by the workspace root
 * (`{ orgId: tenantId }`, the tenant floor). A read that throws, or a run of
 * another tenant, logs `asset_owner_run_unreadable`; an absent run (a chat
 * turn's synthetic scope) does not. One run read per call.
 */
import { hostExtStorage } from './hostExtPersistence.js';
import { runClientStamp } from './runClientOrg.js';
import { runProject } from './runProjectBinding.js';
import { resolveSubjectOrg } from './subjectOrgScope.js';
import type { MediaOwner } from './inMemorySurfaces.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.assetOwnerOfRun');

export async function ownerFromRun(tenantId: string, runId: string | undefined): Promise<Extract<MediaOwner, { orgId: string }>> {
  return (await knownOwnerOfRun(tenantId, runId)) ?? { orgId: tenantId };
}

/**
 * ADR 1211 D6 — the owner a run's attribution names, or `undefined` when it names
 * none (no run id, the run is gone or another tenant's, a refused stamp, no client
 * and no project). The backfill's `run` source: "no answer" there must stay
 * distinct from "the root", or the backfill would stamp every orphaned output as
 * workspace-wide when the next source might know better.
 */
export async function knownOwnerOfRun(tenantId: string, runId: string | undefined): Promise<Extract<MediaOwner, { orgId: string }> | undefined> {
  if (!runId) return undefined;
  try {
    const run = await hostExtStorage().getRun(runId);
    // An absent run is routine (a chat turn's synthetic scope, a run swept since);
    // only a foreign-tenant row is worth a line.
    if (!run) return undefined;
    if (run.tenantId !== tenantId) {
      log.warn('asset_owner_run_unreadable', { tenantId, reason: 'foreign_tenant' });
      return undefined;
    }
    const metadata = (run.metadata ?? {}) as Record<string, unknown>;
    const stamp = runClientStamp(metadata);
    const clientOrg = stamp && !('refused' in stamp) ? stamp.orgId : undefined;
    const projectId = await runProject(tenantId, metadata);
    if (projectId) {
      const projectOrg = await resolveSubjectOrg(tenantId, { kind: 'project', id: projectId });
      if (projectOrg) return { orgId: projectOrg, ownerSubject: { kind: 'project', id: projectId } };
      // The project is gone (or no resolver): fall back to the client org.
    }
    return clientOrg ? { orgId: clientOrg } : undefined;
  } catch (err) {
    log.warn('asset_owner_run_unreadable', { tenantId, error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}
