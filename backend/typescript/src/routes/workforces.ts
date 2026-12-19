/**
 * Governed Workforce — host-extension routes (non-normative).
 *
 * Surface under `/v1/host/openwop-app/workforces`:
 *   GET  /                       list workforce definitions
 *   GET  /:workforceId           one workforce (the full bundle)
 *   GET  /:workforceId/metrics   aggregate telemetry for the caller's tenant
 *   GET  /:workforceId/governance graduated-autonomy timeline + governance posture
 *
 *   PATCH /:workforceId           the CALLER'S TENANT's cutover status (ADR 0775 D2)
 *   PATCH /:workforceId/migration the caller's tenant's migration journey
 *   GET  /:workforceId/migration/targets the workflows a journey may target
 * VENDOR-NEUTRAL: no external-framework branding. The entity itself is seeded
 * and shared; every write is tenant state behind `requireTenantWrite` (ADR 0775
 * D1). Metrics aggregate from the
 * caller's runs alone (cost + cycle time are stashed in run metadata by the
 * generator), so this is a single `listRuns` read — no per-run event fan-out.
 *
 * @see src/host/workforceService.ts
 */

import type { Express, Request, Response } from 'express';
import { OpenwopError } from '../types.js';
import type { Storage } from '../storage/storage.js';
import {
  aggregateAutonomyGraduation,
  aggregateGovernancePosture,
  aggregateShadowEval,
  aggregateWorkforceMetrics,
  getWorkforce,
  listWorkforces,
  searchWorkforceTrace,
  setWorkforceStatus,
  SHOWCASE_TENANT,
  workforceEtag,
} from '../host/workforceService.js';
import type { Workforce, WorkforceStatus } from '../host/workforce.js';
import {
  getMigrationJourney,
  migrationEtag,
  patchMigrationJourney,
  type MigrationJourneyPatch,
} from '../host/migrationService.js';
import { MIGRATION_STAGE_KEYS, type MigrationJourney, type MigrationStageKey, type StageStatus } from '../host/migrationJourney.js';
import { evalSuiteEnabled, runWorkforceLiveShadowEval } from '../host/workforceEval.js';
import { demoMode } from '../host/demoMode.js';
import { requireTenantWrite } from '../features/featureRoute.js';
import { etagHeader, parseIfMatch } from '../host/entityVersion.js';
import type { HostAdapterSuite } from '../host/index.js';
import { resolveTenantWorkflow } from '../host/resolveLaunchDefinition.js';
import { listOwned } from '../host/workflowOwnership.js';
import { filterClientReadableRuns } from '../host/runClientAccess.js';
import { withTenantScope } from '../storage/eventEraAdapter.js';

const WORKFORCE_STATUSES: readonly WorkforceStatus[] = ['shadow', 'piloting', 'production'];

/** Parse + validate the migration-journey PATCH body (light, host-extension). */
function parseMigrationPatch(body: unknown): MigrationJourneyPatch {
  const b = (body ?? {}) as Record<string, unknown>;
  const patch: MigrationJourneyPatch = {};
  if ('target' in b) {
    const t = b.target as { workflowId?: unknown; targetOutcome?: unknown } | null;
    patch.target = t === null ? null : {
      workflowId: typeof t?.workflowId === 'string' ? t.workflowId : '',
      targetOutcome: typeof t?.targetOutcome === 'string' ? t.targetOutcome : '',
    };
  }
  if ('dataManifest' in b) {
    const d = b.dataManifest as { dataSources?: unknown; sensitivity?: unknown; approvalModel?: unknown } | null;
    patch.dataManifest = d === null ? null : {
      dataSources: typeof d?.dataSources === 'string' ? d.dataSources : '',
      sensitivity: typeof d?.sensitivity === 'string' ? d.sensitivity : '',
      approvalModel: typeof d?.approvalModel === 'string' ? d.approvalModel : '',
    };
  }
  if ('boundaries' in b) {
    const bd = b.boundaries as { auto?: unknown; review?: unknown } | null;
    const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    patch.boundaries = bd === null ? null : { auto: strArr(bd?.auto), review: strArr(bd?.review) };
  }
  if ('stageStatus' in b && b.stageStatus && typeof b.stageStatus === 'object') {
    const ss: Partial<Record<MigrationStageKey, StageStatus>> = {};
    for (const [k, v] of Object.entries(b.stageStatus as Record<string, unknown>)) {
      if (MIGRATION_STAGE_KEYS.includes(k as MigrationStageKey) && (v === 'pending' || v === 'done')) {
        ss[k as MigrationStageKey] = v;
      }
    }
    patch.stageStatus = ss;
  }
  return patch;
}

interface Deps {
  storage: Storage;
  workflowCatalog: HostAdapterSuite['workflowCatalog'];
}

/** One workflow the migration wizard may offer as a journey's target. */
interface MigrationTarget {
  workflowId: string;
  name: string;
  /** `workforce` = the workforce's own catalog; `owned` = the tenant's builder list. */
  source: 'workforce' | 'owned';
}

/**
 * ARWF-15 — the workflows a migration journey may target: the workforce's own
 * catalog entries that RESOLVE for this tenant, then the tenant's own
 * non-archived workflows (the ownership index the builder lists). The catalog
 * named 15 ids that resolved nowhere for a release after ADR 0775 P2d, and the
 * wizard offered exactly those, so every saved target was a dead id.
 */
async function migrationTargets(deps: Deps, tenantId: string, wf: Workforce): Promise<MigrationTarget[]> {
  const out: MigrationTarget[] = [];
  const seen = new Set<string>();
  for (const id of wf.workflowCatalog) {
    if (seen.has(id)) continue;
    const resolved = await resolveTenantWorkflow(deps.workflowCatalog, tenantId, id);
    if (!resolved) continue;
    seen.add(id);
    const name = (resolved.definition as { name?: unknown }).name;
    out.push({ workflowId: id, name: typeof name === 'string' && name ? name : id, source: 'workforce' });
  }
  for (const o of await listOwned(tenantId)) {
    if (o.archivedAt || seen.has(o.workflowId)) continue;
    seen.add(o.workflowId);
    out.push({ workflowId: o.workflowId, name: o.name ?? o.workflowId, source: 'owned' });
  }
  return out;
}

/** ARWF-15 — a journey target must name a workflow this tenant can resolve.
 *  The catalog is the authority (not the targets list), so a workflow saved in
 *  another tab since the list loaded is still accepted. */
async function assertTargetResolves(deps: Deps, tenantId: string, patch: MigrationJourneyPatch): Promise<void> {
  if (!patch.target) return;
  const workflowId = patch.target.workflowId;
  if (!workflowId || !(await resolveTenantWorkflow(deps.workflowCatalog, tenantId, workflowId))) {
    throw new OpenwopError(
      'validation_error',
      workflowId
        ? `Target workflow \`${workflowId}\` does not exist in this workspace.`
        : 'Field `target.workflowId` is required.',
      400,
      { field: 'target.workflowId', reason: 'target_workflow_unresolved', workflowId },
    );
  }
}

function tenantOf(req: Request): string {
  return (req as { tenantId?: string }).tenantId ?? 'default';
}

/** Where a dashboard's runs came from — drives the UI's "Showcase data" badge.
 *  `tenant` = the caller's own real runs; `showcase` = the synthetic
 *  `__showcase__` demo data (illustrative, must be badged). */
type RunSource = 'tenant' | 'showcase';

/**
 * Runs to render a workforce dashboard from: the caller's own runs, OR — only in
 * a demo deployment (OPENWOP_DEMO_MODE) and when the caller has none for this
 * workforce (e.g. an anonymous demo visitor) — the synthetic `__showcase__`
 * tenant. The fallback is a READ of synthetic demo data only (never another real
 * tenant). On a clean / white-label install (demo mode off) there is NO
 * fallback: an empty tenant returns its own (empty) runs, so nothing synthetic
 * is ever shown as real. The returned `source` lets the UI badge showcase data.
 * Used by the read endpoints only — the cutover mutation stays caller-scoped.
 */
async function dashboardRuns(
  deps: Deps,
  req: Request,
  workforceId: string,
): Promise<{ runs: Awaited<ReturnType<Storage['listRuns']>>; source: RunSource }> {
  // ADR 1121 — the dashboards (and the trace search, which returns run content)
  // read only runs whose client the caller may read.
  const own = await filterClientReadableRuns(req, await deps.storage.listRuns({ tenantId: tenantOf(req), limit: 5000 }));
  if (own.some((r) => (r.metadata as { workforceId?: string }).workforceId === workforceId)) {
    return { runs: own, source: 'tenant' };
  }
  if (demoMode()) {
    // ADR 1185 D2a (review MEDIUM-6) — a request-time read of ANOTHER tenant's
    // runs, by design: the demo showcase. Rescoped to that tenant (not a host
    // scope), so under enforcement it reads the showcase tenant's rows and only those.
    return { runs: await withTenantScope(SHOWCASE_TENANT, () => deps.storage.listRuns({ tenantId: SHOWCASE_TENANT, limit: 5000 })), source: 'showcase' };
  }
  return { runs: own, source: 'tenant' };
}

/** ADR 0775 P4 — a workforce / journey read carries its version as an `ETag`
 *  header and an `etag` body field, which a later PATCH may send as `If-Match`. */
function sendWorkforce(res: Response, wf: Workforce): void {
  const etag = workforceEtag(wf);
  res.setHeader('ETag', etagHeader(etag));
  res.json({ ...wf, etag });
}

function sendJourney(res: Response, journey: MigrationJourney): void {
  const etag = migrationEtag(journey);
  res.setHeader('ETag', etagHeader(etag));
  res.json({ ...journey, etag });
}

export function registerWorkforceRoutes(app: Express, deps: Deps): void {
  app.get('/host/openwop-app/workforces', async (req, res, next) => {
    try {
      res.json({ workforces: await listWorkforces(tenantOf(req)) });
    } catch (err) {
      next(err);
    }
  });

  app.get('/host/openwop-app/workforces/:workforceId', async (req, res, next) => {
    try {
      const wf = await getWorkforce(tenantOf(req), req.params.workforceId);
      if (!wf) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      sendWorkforce(res, wf);
    } catch (err) {
      next(err);
    }
  });

  app.get('/host/openwop-app/workforces/:workforceId/metrics', async (req, res, next) => {
    try {
      const wf = await getWorkforce(tenantOf(req), req.params.workforceId);
      if (!wf) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      // Caller's runs, or the synthetic showcase fallback (see dashboardRuns).
      const { runs, source } = await dashboardRuns(deps, req, req.params.workforceId);
      res.json({ ...aggregateWorkforceMetrics(runs, req.params.workforceId), source });
    } catch (err) {
      next(err);
    }
  });

  app.get('/host/openwop-app/workforces/:workforceId/governance', async (req, res, next) => {
    try {
      const wf = await getWorkforce(tenantOf(req), req.params.workforceId);
      if (!wf) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      const { runs, source } = await dashboardRuns(deps, req, req.params.workforceId);
      res.json({
        autonomy: aggregateAutonomyGraduation(runs, req.params.workforceId),
        posture: aggregateGovernancePosture(runs, req.params.workforceId),
        source,
      });
    } catch (err) {
      next(err);
    }
  });

  // MG-6 — graduated production cutover. Forward to `production` is GATED on
  // the agent having graduated to bounded-autonomous (currentTier === 'auto'),
  // so cutover is evidence-based, not a toggle. Rollback to shadow/piloting is
  // ALWAYS allowed (the kill-switch is always available).
  app.patch('/host/openwop-app/workforces/:workforceId', async (req, res, next) => {
    try {
      await requireTenantWrite(req); // ADR 0775 D1
      const status = (req.body as { status?: unknown } | undefined)?.status;
      if (typeof status !== 'string' || !WORKFORCE_STATUSES.includes(status as WorkforceStatus)) {
        throw new OpenwopError('validation_error', `Field \`status\` must be one of: ${WORKFORCE_STATUSES.join(', ')}.`, 400, {
          field: 'status',
        });
      }
      const wf = await getWorkforce(tenantOf(req), req.params.workforceId);
      if (!wf) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      if (status === 'production') {
        const grad = aggregateAutonomyGraduation(
          await deps.storage.listRuns({ tenantId: tenantOf(req), limit: 5000 }),
          req.params.workforceId,
        );
        if (grad.currentTier !== 'auto') {
          throw new OpenwopError(
            'conflict',
            `Cannot cut over to production: the workforce must graduate to bounded-autonomous first (current tier: ${grad.currentTier ?? 'unknown'}).`,
            409,
            { workforceId: req.params.workforceId, currentTier: grad.currentTier, reason: 'cutover_not_eligible' },
          );
        }
      }
      const updated = await setWorkforceStatus(tenantOf(req), req.params.workforceId, status as WorkforceStatus, {
        ifMatch: parseIfMatch(req.header('If-Match')),
      });
      if (!updated) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      sendWorkforce(res, updated);
    } catch (err) {
      next(err);
    }
  });

  // MG-0 — Workflow Migration journey state (per workforce).
  app.get('/host/openwop-app/workforces/:workforceId/migration', async (req, res, next) => {
    try {
      const wf = await getWorkforce(tenantOf(req), req.params.workforceId);
      if (!wf) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      sendJourney(res, await getMigrationJourney(tenantOf(req), req.params.workforceId));
    } catch (err) {
      next(err);
    }
  });

  app.patch('/host/openwop-app/workforces/:workforceId/migration', async (req, res, next) => {
    try {
      await requireTenantWrite(req); // ADR 0775 D1
      const wf = await getWorkforce(tenantOf(req), req.params.workforceId);
      if (!wf) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      const patch = parseMigrationPatch(req.body);
      await assertTargetResolves(deps, tenantOf(req), patch);
      sendJourney(
        res,
        await patchMigrationJourney(tenantOf(req), req.params.workforceId, patch, {
          ifMatch: parseIfMatch(req.header('If-Match')),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  app.get('/host/openwop-app/workforces/:workforceId/migration/targets', async (req, res, next) => {
    try {
      const wf = await getWorkforce(tenantOf(req), req.params.workforceId);
      if (!wf) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      res.json({ targets: await migrationTargets(deps, tenantOf(req), wf) });
    } catch (err) {
      next(err);
    }
  });

  // GA-2 — cross-run trace/audit search by correlationId / batchId / runId /
  // outcome / status. Single listRuns read; pure metadata search.
  app.get('/host/openwop-app/workforces/:workforceId/trace', async (req, res, next) => {
    try {
      const wf = await getWorkforce(tenantOf(req), req.params.workforceId);
      if (!wf) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const { runs, source } = await dashboardRuns(deps, req, req.params.workforceId);
      res.json({ ...searchWorkforceTrace(runs, req.params.workforceId, q), source });
    } catch (err) {
      next(err);
    }
  });

  // MG-5 — "Shadow & Prove": a host-ext stand-in for RFC 0081's `live-shadow`
  // EvalSummary (NOT a bespoke shadow surface — see workforceService). The
  // canonical surface is RFC 0081 + the RFC 0082 promotion gate.
  app.get('/host/openwop-app/workforces/:workforceId/shadow', async (req, res, next) => {
    try {
      const wf = await getWorkforce(tenantOf(req), req.params.workforceId);
      if (!wf) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      const { runs } = await dashboardRuns(deps, req, req.params.workforceId);
      res.json(aggregateShadowEval(runs, req.params.workforceId));
    } catch (err) {
      next(err);
    }
  });

  // MG-5 (real) — run an actual RFC 0081 `live-shadow` eval of the workforce's
  // supervisor agent over the embedded suite, returning a real EvalSummary (vs
  // the runs-derived `/shadow` stand-in). GATED on the host advertising the eval
  // capability, so the disabled default stays honest (RFC 0031).
  app.post('/host/openwop-app/workforces/:workforceId/eval', async (req, res, next) => {
    try {
      await requireTenantWrite(req); // ADR 0775 D1
      if (!evalSuiteEnabled()) {
        throw new OpenwopError(
          'host_capability_missing',
          'This host does not enable the agent eval suite (set OPENWOP_AGENT_EVAL_SUITE_ENABLED=true).',
          501,
          { capability: 'agents.evalSuite' },
        );
      }
      const wf = await getWorkforce(tenantOf(req), req.params.workforceId);
      if (!wf) {
        throw new OpenwopError('not_found', `Workforce \`${req.params.workforceId}\` not found.`, 404, {
          workforceId: req.params.workforceId,
        });
      }
      const summary = await runWorkforceLiveShadowEval(deps.storage, tenantOf(req), wf, Date.now());
      res.status(200).json(summary);
    } catch (err) {
      next(err);
    }
  });
}
