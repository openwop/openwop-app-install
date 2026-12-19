/**
 * Pack REVOCATION routes — the operator kill switch (ADR 0826 D5; core-shrink
 * S10, ADR 1241 P5 Wave 2).
 *
 *   GET    /host/openwop-app/marketplace/revocations                       list (SUPERADMIN)
 *   POST   /host/openwop-app/marketplace/packs/:packName/revocations       revoke (SUPERADMIN)
 *   DELETE /host/openwop-app/marketplace/packs/:packName/revocations/:ver  lift (SUPERADMIN)
 *
 * These used to be registered by the `marketplace` feature. They were never
 * behind its toggle (the ADR 0575 operator-remediation class: a kill switch must
 * not vanish because a feature, or an incident, turned it off), and the store and
 * its enforcement were always host code (`host/packRevocations.ts`, `packTrust`,
 * the executor). Once marketplace became an optional package a build could leave
 * out, keeping the routes there would have removed the only write path to the
 * kill switch from such a build. So they live here, in a core route module, with
 * the SAME paths, gates, validation, audit rows and log lines as before. The
 * paths keep their `/marketplace/` segment so every existing caller (the
 * marketplace console's revoke dialog, scripts, runbooks) keeps working.
 *
 * Distinct from tombstone (removal from authoring; the pack still runs), which
 * stays a marketplace route.
 */

import type { Express } from 'express';
import type { Storage } from '../storage/storage.js';
import { OpenwopError } from '../types.js';
import { requireSuperadmin } from '../host/superadmin.js';
import { callerSubject } from '../host/requestSubject.js';
import { listPackRevocations, revokePack, unrevokePack, REVOKE_ALL_VERSIONS } from '../host/packRevocations.js';
import { isSafePackName } from '../packs/registryInstaller.js';
import { PACK_SEMVER_RE } from '../packs/installLane.js';
import { BACKEND_FEATURES } from '../features/index.js';
import { requireString } from '../features/featureRoute.js';
import { createLogger } from '../observability/logger.js';

// The logger name and the log/audit event names are the ones the marketplace
// routes used, so dashboards and alerts keyed on them keep matching.
const log = createLogger('features.marketplace');

const BASE = '/host/openwop-app/marketplace';

/** A non-empty, path-safe pack name (the same check the marketplace routes use). */
function safePackName(raw: unknown): string {
  const name = requireString(raw, 'packName');
  if (!isSafePackName(name)) {
    throw new OpenwopError('invalid_pack_name', 'Pack name is malformed.', 400, { packName: name });
  }
  return name;
}

/** Feature ids whose `requiredPacks` pin `packName` at ANY version — what a
 *  revocation of it takes down (ADR 0826 /architect A6). */
function featuresRequiring(packName: string): string[] {
  return BACKEND_FEATURES.filter((f) => (f.requiredPacks ?? []).includes(packName)).map((f) => f.id).sort();
}

export function registerPackRevocationRoutes(app: Express, deps: { storage: Storage }): void {
  /** ADR 0826 D5 — revocations land in the durable audit log. Best-effort: the
   *  revocation has already taken effect, so an audit-store failure is logged,
   *  never turned into a 500 that reads as "not revoked". */
  const auditRevocation = (action: string, by: string, packName: string, version: string, payload: Record<string, unknown>): Promise<void> =>
    deps.storage.appendAudit({ timestamp: new Date().toISOString(), principalId: by, action, resource: `pack:${packName}@${version}`, outcome: 'success', payload })
      .catch((err: unknown) => log.error('marketplace_revocation_audit_failed', { packName, version, error: err instanceof Error ? err.message : String(err) }));

  // ADR 0555 built the store and its enforcement; these routes are its only
  // writer. A revocation stops a version executing on every instance within one
  // refresh tick (`startPackRevocationRefresh`), refuses its (re)install, and
  // breaks replay of runs that used it — deliberately (ADR 0555).
  app.get(`${BASE}/revocations`, async (req, res, next) => {
    try {
      requireSuperadmin(req, 'Pack revocations');
      const rows = await listPackRevocations();
      res.json({ revocations: rows.sort((a, b) => b.revokedAt.localeCompare(a.revokedAt)) });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/packs/:packName/revocations`, async (req, res, next) => {
    try {
      requireSuperadmin(req, 'Pack revocation');
      const packName = safePackName(req.params.packName);
      const body = (req.body ?? {}) as { version?: unknown; reason?: unknown };
      const version = typeof body.version === 'string' ? body.version : '';
      if (version !== REVOKE_ALL_VERSIONS && !PACK_SEMVER_RE.test(version)) {
        throw new OpenwopError('validation_error', '`version` must be a SemVer string, or "*" for every version.', 400, { field: 'version' });
      }
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (reason.length === 0 || reason.length > 500) {
        throw new OpenwopError('validation_error', 'A reason (1–500 characters) is required — it is what the next operator reads.', 400, { field: 'reason' });
      }
      const by = callerSubject(req) ?? 'superadmin';
      const row = await revokePack({ packName, version, by, reason });
      // /architect A6 — the blast radius, stated: the features that pin this pack
      // stop working. Not refused (a compromised core pack must be killable).
      const requiredBy = featuresRequiring(packName);
      log.warn('marketplace_pack_revoked', { packName, version, by, reason, requiredBy });
      // A security action outlives its log line: the durable audit log (ADR 0028).
      await auditRevocation('marketplace.pack.revoked', by, packName, version, { reason, requiredBy });
      res.status(201).json({ revocation: row, requiredBy });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/packs/:packName/revocations/:version`, async (req, res, next) => {
    try {
      requireSuperadmin(req, 'Pack revocation');
      const packName = safePackName(req.params.packName);
      const version = String(req.params.version);
      if (version !== REVOKE_ALL_VERSIONS && !PACK_SEMVER_RE.test(version)) {
        throw new OpenwopError('validation_error', '`version` must be a SemVer string, or "*".', 400, { field: 'version' });
      }
      const existed = await unrevokePack(packName, version);
      if (!existed) throw new OpenwopError('not_found', 'No such revocation.', 404, { packName, version });
      const by = callerSubject(req) ?? 'superadmin';
      log.warn('marketplace_pack_unrevoked', { packName, version, by });
      await auditRevocation('marketplace.pack.unrevoked', by, packName, version, {});
      res.status(204).end();
    } catch (err) { next(err); }
  });
}
