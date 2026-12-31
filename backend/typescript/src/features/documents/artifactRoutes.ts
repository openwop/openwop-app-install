/**
 * Chat artifact workbench + Library routes (ADR 0069 + ADR 0083) — host-extension,
 * non-normative.
 *
 *   GET /v1/host/openwop-app/artifacts                     (ADR 0083 — the Library list)
 *   GET /v1/host/openwop-app/artifacts/:artifactId
 *   GET /v1/host/openwop-app/artifacts/:artifactId/revisions
 *   GET /v1/host/openwop-app/artifacts/:artifactId/revisions/:revisionId
 *   GET /v1/host/openwop-app/artifacts/:artifactId/diff?from=&to=
 *
 * A type-neutral, READ-ONLY view over durable artifacts (`host/artifactProjection`)
 * spanning THREE sources — documents (ADR 0053), media (RFC 0055), and run-output
 * (ADR 0083). It owns NO data.
 *
 * Gating (ADR 0083 change): NO feature toggle. Run-output artifacts are produced by ANY
 * workflow run — gating on the `documents` toggle (off by default) would hide them and
 * recreate the dead-end. The real boundary is per-RECORD authorization inside the
 * projection (`workspace:read`, resolved FROM the backing record's org), so a non-visible
 * artifact returns 404 (never 403).
 *
 * SUBJECT REQUIRED (ADR 0083 review MED-1): since the route is no longer toggle-gated, the
 * projection's per-record authz is the ONLY gate — and `resolveEffectiveAccess` with no
 * subject falls through to the tenant-OWNER scopes. So these routes fail closed on a missing
 * principal (401) rather than leaning solely on the auth middleware always populating one.
 *
 * Registered from `documentsFeature.registerRoutes` (the feature owns its routes; core
 * never imports the feature).
 *
 * @see src/host/artifactProjection.ts
 */

import type { Request } from 'express';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { OpenwopError } from '../../types.js';
import { getArtifact, listArtifactsForRun, listArtifactsForChatTurn, listArtifactsPage, listArtifactRevisions, getArtifactRevision, diffArtifact } from '../../host/artifactProjection.js';
import type { GateReadCtx } from '../../host/interruptAuthority.js';
import { interruptReadCtx } from '../../routes/interrupts.js';

function tenantOf(req: Request): string {
  return (req as { tenantId?: string }).tenantId ?? 'default';
}
/** The authenticated subject, or throw 401. Fail-closed: an artifact route MUST NOT run with
 *  an absent principal (else the projection authz resolves to tenant-owner). */
function requireSubject(req: Request): string {
  const subject = req.userId ?? req.principal?.principalId;
  if (!subject) throw new OpenwopError('unauthenticated', 'Authentication required.', 401);
  return subject;
}

/** #4543 — who the caller is to a gate whose preview they open, asked once and only then. */
function gatesOf(req: Request): GateReadCtx {
  let ctx: ReturnType<GateReadCtx> | undefined;
  return () => (ctx ??= interruptReadCtx(req, tenantOf(req)));
}

export function registerArtifactRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const BASE = '/host/openwop-app/artifacts';

  // ADR 0083 — the Library: every artifact the caller can see, across sources, newest
  // first. Registered BEFORE `/:artifactId` so the bare collection path isn't swallowed.
  app.get(BASE, async (req, res, next) => {
    try {
      // ADR 0768 follow-up P2 — `?runId=` narrows the Library to ONE run's outputs
      // (the chat's "open in the Workbench"). A filter, never a wider view: the
      // same per-artifact gate as `/:artifactId`. Host-extension, so no wire
      // change (a list under `/v1/runs/:id/artifacts` would be protocol surface).
      // ADR 1017 D2 — `?conversationRunId=&turnMessageId=` narrows to what the chat
      // tools saved during ONE chat turn (the cards under that turn). Same filter
      // discipline as `?runId=`: never wider than `GET /artifacts/:id`.
      if (typeof req.query.conversationRunId === 'string' || typeof req.query.turnMessageId === 'string') {
        const runId = typeof req.query.conversationRunId === 'string' ? req.query.conversationRunId.trim() : '';
        const turnMessageId = typeof req.query.turnMessageId === 'string' ? req.query.turnMessageId.trim() : '';
        if (!runId || runId.length > 200) throw new OpenwopError('validation_error', '`conversationRunId` must be a non-empty run id.', 400, { field: 'conversationRunId' });
        if (!turnMessageId || turnMessageId.length > 400) throw new OpenwopError('validation_error', '`turnMessageId` must be a non-empty turn message id.', 400, { field: 'turnMessageId' });
        res.status(200).json({ artifacts: await listArtifactsForChatTurn(tenantOf(req), requireSubject(req), runId, turnMessageId) });
        return;
      }
      if (typeof req.query.runId === 'string') {
        const runId = req.query.runId.trim();
        if (!runId || runId.length > 200) throw new OpenwopError('validation_error', '`runId` must be a non-empty run id.', 400, { field: 'runId' });
        res.status(200).json({ artifacts: await listArtifactsForRun(tenantOf(req), requireSubject(req), runId, gatesOf(req)) });
        return;
      }
      // ART-1 — bounded, cursor-paginated Library (response: `{ artifacts, nextCursor? }`;
      // `nextCursor` is additive — older clients ignore it and still get the first page).
      const limitRaw = Number(req.query.limit);
      const page = await listArtifactsPage(tenantOf(req), requireSubject(req), {
        gates: gatesOf(req),
        ...(Number.isFinite(limitRaw) && limitRaw > 0 ? { limit: limitRaw } : {}),
        ...(typeof req.query.cursor === 'string' && req.query.cursor ? { cursor: req.query.cursor } : {}),
      });
      res.status(200).json(page);
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/:artifactId`, async (req, res, next) => {
    try {
      const artifact = await getArtifact(tenantOf(req), requireSubject(req), req.params.artifactId, gatesOf(req));
      if (!artifact) throw new OpenwopError('not_found', 'Artifact not found.', 404, { artifactId: req.params.artifactId });
      res.status(200).json(artifact);
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/:artifactId/revisions`, async (req, res, next) => {
    try {
      const revisions = await listArtifactRevisions(tenantOf(req), requireSubject(req), req.params.artifactId, gatesOf(req));
      if (!revisions) throw new OpenwopError('not_found', 'Artifact not found.', 404, { artifactId: req.params.artifactId });
      res.status(200).json({ artifactId: req.params.artifactId, revisions });
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/:artifactId/revisions/:revisionId`, async (req, res, next) => {
    try {
      const revision = await getArtifactRevision(tenantOf(req), requireSubject(req), req.params.artifactId, req.params.revisionId, gatesOf(req));
      if (!revision) throw new OpenwopError('not_found', 'Artifact revision not found.', 404, { revisionId: req.params.revisionId });
      res.status(200).json(revision);
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/:artifactId/diff`, async (req, res, next) => {
    try {
      const from = typeof req.query.from === 'string' ? req.query.from : '';
      const to = typeof req.query.to === 'string' ? req.query.to : '';
      const result = await diffArtifact(tenantOf(req), requireSubject(req), req.params.artifactId, from, to, gatesOf(req));
      if (!result) throw new OpenwopError('not_found', 'Artifact not found.', 404, { artifactId: req.params.artifactId });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });
}
