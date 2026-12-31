/**
 * Anon → user migration route (P3.5).
 *
 *   POST /v1/host/openwop-app/migrate-tenant
 *
 * Called by the SPA immediately after Firebase Auth sign-in to
 * reassign every artifact owned by the visitor's anonymous session to
 * their new permanent user tenant. This is the moment "register to
 * keep your work" actually delivers — without it, signed-in users
 * would have to recreate workflows they built while anonymous.
 *
 * Auth requirements (BOTH must be present):
 *   - Bearer OIDC ID token            → identifies destination user tenant
 *   - openwop.session cookie          → identifies source anon tenant
 *
 * The global auth middleware only honors one principal per request,
 * so this handler MUST run AFTER auth (req.tenantId = user) but ALSO
 * peek at the raw cookie to discover the source anon tenant. The
 * source must start with `anon:` and must not equal the destination.
 *
 * Storage migration (transactional in Postgres, txn in sqlite):
 *   - runs.tenant_id      anon:* → user:*
 *   - workflows.tenant_id anon:* → user:*
 *
 * BYOK migration (in-memory):
 *   - Anon ephemeral secrets get re-encrypted under the user's
 *     KMS-wrapped DEK and written to `byok_tenant_secrets`. Requires
 *     KMS to be configured; if unset, secret migration is skipped
 *     with a logged warning (runs + workflows still migrate).
 *
 * BYOK, anonymous persisted lane (ADR 1202 D5): BEFORE the fold re-keys
 * `tenant_id` tables, live anon secret rows are carried to the user (KMS
 * only; a ref the user already holds is skipped, destination wins) and every
 * anon secret row is then deleted — the fold must never re-key a secret,
 * whose ciphertext is bound to the anon tenant.
 *
 * After migration the response includes a Set-Cookie that expires the
 * anon cookie, so the next request the client sends carries only the
 * OIDC bearer.
 */

import type { Express, Request } from 'express';
import { OpenwopError } from '../types.js';
import { COOKIE_NAME, readCookie, verifySession, type SessionPayload } from '../middleware/cookieSession.js';
import { createLogger } from '../observability/logger.js';
import type { Storage } from '../storage/storage.js';
import {
  foldAnonPersistedSecrets,
  migrateEphemeralSecretsToTenant,
} from '../byok/secretResolver.js';
import { isKmsConfigured } from '../byok/kmsEncryption.js';
import { personalTenantOf } from '../host/requestSubject.js';
import { TENANT_MOVE_ACTION } from '../host/movedVisitor.js';
import { dedupePersonasBeforeAdopt } from '../host/adoptDedup.js';
import { purgeTenantAnalyticsFiles } from '../host/analytics/analyticsExporter.js';

const log = createLogger('routes.migrate');

/** The anon sandbox cookie, if this request carries a valid one. ADR 0833 D1 —
 *  through the SHARED cookie verifier: this file used to hand-roll its own copy
 *  of the HMAC check (and its own secret resolution), a second verifier the
 *  hardening of the first could never reach. */
function verifyAnonSessionCookie(req: Request): SessionPayload | null {
  const raw = readCookie(req.header('cookie'), COOKIE_NAME);
  return raw ? verifySession(raw) : null;
}

export function registerMigrateRoute(app: Express, deps: { storage: Storage }): void {
  app.post('/host/openwop-app/migrate-tenant', async (req, res, next) => {
    try {
      // ADR 0015: migrate the anon sandbox into the caller's PERSONAL tenant —
      // NOT `req.tenantId`, which is the active workspace and may be a shared
      // `ws:` (migrating your personal sandbox into a team workspace would be
      // wrong). Use the intrinsic personal tenant the auth middleware resolved.
      const userTenantId = personalTenantOf(req);
      if (!userTenantId || !userTenantId.startsWith('user:')) {
        throw new OpenwopError(
          'unauthenticated',
          'Migration requires a signed-in user (OIDC Bearer token).',
          401,
        );
      }

      const anonSession = verifyAnonSessionCookie(req);
      if (!anonSession || !anonSession.tenantId.startsWith('anon:')) {
        // No anon cookie → nothing to migrate. Idempotent success.
        res.json({ migrated: false, runs: 0, workflows: 0, secrets: 0 });
        return;
      }
      const anonTenantId = anonSession.tenantId;
      if (anonTenantId === userTenantId) {
        throw new OpenwopError(
          'invalid_request',
          'Anon tenant equals user tenant — nothing to migrate.',
          400,
        );
      }

      // Dedup per-persona demo entities BEFORE the fold — otherwise every
      // adopted anon session folds in another "Chief of Staff" etc. (the
      // agent-allowlists duplication). Preserves the anon-populated demo; only
      // drops what the user tenant already has. Best-effort, idempotent.
      await dedupePersonasBeforeAdopt(anonTenantId, userTenantId, deps.storage);

      // ADR 1202 D5 — carry or drop the anonymous persisted secrets BEFORE
      // `reassignTenant`, which would re-key them into rows that can never
      // decrypt. A failure here is logged, never a failed sign-in; the delete
      // inside still ran if the carry loop did.
      let persisted = { migrated: 0, skipped: 0, failed: 0, dropped: 0 };
      try {
        persisted = await foldAnonPersistedSecrets(anonTenantId, userTenantId);
      } catch (err) {
        log.warn('anonymous persisted secret fold failed; continuing', {
          anonTenantId, userTenantId,
          error: err instanceof Error ? err.message : String(err),
        });
        // Grade fix ANS-3 — the fold threw before its own delete, so the anon
        // rows are still there and `reassignTenant` below would re-key them onto
        // the user, where their (anon tenant, ref) binding never decrypts. Drop
        // them: an anonymous key is lost, the user's own keys are untouched.
        try {
          persisted.dropped = await deps.storage.deleteAllTenantSecrets(anonTenantId);
        } catch (delErr) {
          log.warn('anonymous persisted secret drop failed after a failed fold', {
            anonTenantId, userTenantId,
            error: delErr instanceof Error ? delErr.message : String(delErr),
          });
        }
      }

      // ADR 1192 grade fix PQ-N3 — the anon files are purged below, so the
      // anon rows they came from are reopened by the fold itself, in its
      // transaction, before the re-key: they export again under the user's
      // prefix instead of being lost with the files. Review (PR #6455): a
      // separate reopen before the fold let an exporter batch re-export the
      // reopened rows under the anon prefix in between, and the purge then
      // deleted them.
      const { runs, workflows, notifications, pushSubscriptions, hostExt, hostExtKeysRekeyed, hostExtKeysDeduped } =
        await deps.storage.reassignTenant(anonTenantId, userTenantId, { reopenAnalyticsOutbox: true });

      // ADR 1192 grade fix PQ-1 — the fold re-keys SQL and hostext rows, never
      // the Parquet files exported while the visitor was anonymous. Left under
      // `tenant=anon:…/` they had no anchor after the fold, so no teardown ever
      // reached them and the account delete purged only the `user:` prefix.
      // Purge them now: the anon-era analytics are lost, privacy is not. The
      // outbox rows are NOT deleted (`outbox: false`): the fold just re-keyed the
      // pending ones to the user, who exports them under their own prefix.
      // Best-effort: a failed purge is logged and left to the orphan sweep
      // (`sweepOrphanAnalyticsPrefixes`), never a failed sign-in.
      let analyticsFilesPurged = 0;
      try {
        analyticsFilesPurged = await purgeTenantAnalyticsFiles(anonTenantId, undefined, { storage: deps.storage, outbox: false });
      } catch (err) {
        log.warn('analytics_fold_purge_failed', { error: err instanceof Error ? err.message : String(err) });
      }

      let secrets = persisted.migrated;
      let secretsFailed = persisted.failed;
      const secretsSkipped = persisted.skipped;
      const secretsDropped = persisted.dropped;
      if (isKmsConfigured()) {
        try {
          const result = await migrateEphemeralSecretsToTenant(anonTenantId, userTenantId);
          secrets += result.migrated;
          secretsFailed += result.failed;
        } catch (err) {
          log.warn('ephemeral secret migration failed; continuing', {
            anonTenantId, userTenantId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      await deps.storage.appendAudit({
        timestamp: new Date().toISOString(),
        principalId: req.principal?.principalId,
        action: TENANT_MOVE_ACTION,
        resource: userTenantId,
        outcome: 'success',
        payload: { from: anonTenantId, to: userTenantId, runs, workflows, notifications, pushSubscriptions, hostExt, hostExtKeysRekeyed, hostExtKeysDeduped, secrets, secretsFailed, secretsSkipped, secretsDropped, analyticsFilesPurged },
      });

      // ADR 0434 Phase 2 — DO NOT expire the cookie here.
      //
      // This used to append `Set-Cookie: <name>=; Max-Age=0` to "expire the anon
      // cookie so the next request carries only the bearer". But the auth
      // middleware has ALREADY appended a Set-Cookie on this same response,
      // PROMOTING that cookie to user-tier (auth.ts, the bearer-path promotion).
      // Two Set-Cookie headers, same name and path — the later one wins, so the
      // promotion was silently discarded and the browser finished sign-in with
      // NO session cookie at all.
      //
      // That left the device bearer-only, which is precisely the state where a
      // routine token-rotation race had nothing to fall back to and minted a
      // fresh anonymous tenant (see the `bearerRejected` guard in auth.ts).
      // Keeping the promoted user-tier cookie is both the correct end state and
      // the safety net. The anon session is not "left behind": it was promoted
      // in place, and its data has just been folded into the user tenant above.
      res.json({ migrated: true, runs, workflows, notifications, pushSubscriptions, hostExt, hostExtKeysRekeyed, hostExtKeysDeduped, secrets, secretsFailed });
    } catch (err) {
      next(err);
    }
  });
}
