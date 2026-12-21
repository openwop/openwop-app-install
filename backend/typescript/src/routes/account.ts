/**
 * Account management routes (P3.6.5).
 *
 *   DELETE /v1/host/openwop-app/account   — hard delete the caller's data
 *   GET    /host/openwop-app/account/data-export — a copy of the caller's own data (ADR 1170)
 *          `?link=<id>` — a stored export's short-lived download URL (ADR 1170 P3)
 *
 * Hard delete wipes:
 *   - every row owned by the caller's user:* tenant (runs, events,
 *     interrupts, workflows, byok_tenant_secrets)
 *   - cached tenant secrets in the in-process resolver
 *   - the caller's membership in every SHARED workspace they belong to
 *     (ADR 0015 cascade) — BUT it refuses (409) if the caller is the sole
 *     owner of any shared workspace, so a delete never orphans a team
 *     workspace; the user transfers ownership first.
 *   - the tenant's open Stripe subscriptions (plan + bundle add-ons) are
 *     canceled FIRST (MyndHyve R2): if that fails the delete is refused (503)
 *     and nothing is wiped, so a deleted account is never left being billed.
 *     (Core-shrink S9: billing does this through the account-deletion hook seam,
 *     `host/accountDeletion.ts`, registered from `billing/feature.ts`. A build
 *     without billing runs no hook and reports zero subscriptions.)
 *
 * What the account delegated in OTHER tenants (API keys, CLI logins, pairings)
 * is revoked first too, as the admin erase route does (ADR 0833 D7).
 *
 * `host.users.user.erased` fires after the wipe when the caller's durable user
 * row was removed by it (ADR 0617 D1 — the admin erase route's event, now also
 * emitted for a self-delete).
 *
 * Firebase user revocation is the caller's responsibility — the SPA
 * follows the backend DELETE with `user.delete()` on the Firebase JS
 * SDK. We don't pull in firebase-admin server-side because:
 *   (a) it's a heavyweight dep with native modules,
 *   (b) the JS SDK already does the right thing with the user's own
 *       fresh ID token, no service-account credentials needed,
 *   (c) defense-in-depth: server-side data deletion is independent of
 *       Firebase availability.
 *
 * Audit: every deletion writes one row to `audit_log` with the row
 * counts. The audit log itself is NOT cleared — security-relevant
 * events outlive the account by design.
 */

import type { Express } from 'express';
import { eraseTenantOwnedUsage } from '../providers/managedProvider.js';
import { OpenwopError } from '../types.js';
import type { Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { clearTenantSecretCache } from '../byok/secretResolver.js';
import { runAccountDeletionHooks } from '../host/accountDeletion.js';
import { bumpSessionEpoch, getUser, sessionEpochOf, type UserStatus } from '../features/users/usersService.js';
import { userErased } from '../features/users/emit.js';
import { notifySubjectErased } from '../host/delegatedSubject.js';
import { purgeTenantHostExt } from '../host/hostExtPersistence.js';
import { purgeTenantKanban } from '../host/kanbanService.js';
import { purgeTenantDurableSurfaces } from '../host/durable/durableQueue.js';
import { purgeTenantVectors } from '../host/vector/vectorTenantPurge.js';
import { purgeTenantOverrides } from '../host/featureToggles/service.js';
import { deletableOwnedWorkflowIds, purgeTenantOwnedWorkflowDefs } from '../host/workflowOwnership.js';
import { deleteRegisteredWorkflow } from '../host/workflowsRegistry.js';
import { purgeApprovalIndexForTenant } from '../host/approvalService.js';
import { runTeardownCompare, startTeardownProgress, type TeardownProgressRecorder } from '../host/tenantTeardownWalk.js';
import { clearActiveWorkspace } from '../host/activeWorkspacePref.js';
import { callerSubject, personalTenantOf } from '../host/requestSubject.js';
import { getRetentionHold } from '../host/retentionHold.js';
import { exportSubject, type SubjectExportResult } from '../host/subjectExport.js';
import { purgeTenantSubjectExports, purgeTenantSubjectExportsOf, resolveSubjectExportLink, storeSubjectExport, subjectExportDelivery } from '../host/subjectExportLink.js';
import { takeShared } from '../host/sharedRateLimit.js';
import { completeDsarRequest } from '../host/dsarRequestLog.js';
import { recordGovernanceDecision } from '../host/governanceDecisionLog.js';
import { hashSubjectKey } from '../host/subjectKeyHash.js';
import {
  sharedWorkspaceMembershipsForSubject,
  countOwners,
  deleteMember,
  getWorkspace,
} from '../host/accessControlService.js';

const log = createLogger('routes.account');

/** ADR 1170 — one self-serve export per subject per minute, across every
 *  instance (the shared counter, ADR 0934). The export only ever returns the
 *  caller's own data, but from EVERY workspace they belong to, so the limit fails
 *  CLOSED (ADR 0934 D2 correction, 2026-12-07): when the shared count cannot be
 *  read or swapped the request is a 503 `service_unavailable` with `Retry-After`,
 *  never a per-process fallback that does not know about exports already counted.
 *  Known limit: the window is FIXED, so "1 per 60 s" admits at most 2 in any
 *  sliding 60 s (one at the end of a window, one at the start of the next). */
const SELF_EXPORT_WINDOW_S = 60;
/** The whole request's budget. Workspaces still unread when it runs out are
 *  listed as `skipped` so the person can export again for the rest (review). */
const SELF_EXPORT_DEADLINE_MS = 60_000;
/** At most this many workspaces per export, personal first (review). */
const SELF_EXPORT_MAX_WORKSPACES = 25;

export function registerAccountRoutes(app: Express, deps: { storage: Storage }): void {
  // ADR 1170 — self-serve right of access. The caller's own data in their
  // personal workspace and in every shared workspace they belong to, one JSON
  // download. Unlike the admin export, it may read several tenants: the key is
  // the AUTHENTICATED caller, never a caller-supplied one, and each tenant's
  // exporters return only rows that are the caller's own. Read-only.
  app.get('/host/openwop-app/account/data-export', async (req, res, next) => {
    try {
      const personal = personalTenantOf(req);
      const subject = callerSubject(req);
      if (!personal || !personal.startsWith('user:') || !subject) {
        throw new OpenwopError('unauthenticated', 'A data export needs a signed-in user.', 401);
      }
      // ADR 1170 P3 — `?link=<id>`: hand the signed-in owner a short-lived signed
      // URL for an export stored a moment ago. The object's prefix is derived from
      // THIS session (personal tenant + subject), so another person's id is a 404.
      // It runs no export, so it spends no throttle unit; served in any delivery
      // mode, so a link minted before a switch back to `stream` still works.
      if (req.query.link !== undefined) {
        const linkId = typeof req.query.link === 'string' ? req.query.link : '';
        const found = await resolveSubjectExportLink({ tenantId: personal, subjectKey: subject, linkId });
        res.setHeader('Cache-Control', 'no-store');
        if (found.status === 'expired') throw new OpenwopError('not_found', 'This download link has expired. Export your data again.', 410, { reason: 'link_expired' });
        if (found.status !== 'ok') throw new OpenwopError('not_found', 'No such data export.', 404, {});
        res.status(200).json({ url: found.url, expiresAt: found.expiresAt });
        return;
      }
      const now = Date.now();
      const take = await takeShared({ scope: 'account.data-export', key: subject, limit: 1, windowS: SELF_EXPORT_WINDOW_S, failure: 'closed' });
      if (!take.allowed) {
        res.setHeader('Retry-After', String(take.retryAfterS));
        throw new OpenwopError('rate_limited', 'You exported your data a moment ago. Try again shortly.', 429, { retryAfterS: take.retryAfterS });
      }
      const shared = await sharedWorkspaceMembershipsForSubject(subject, personal);
      const allTenants = [personal, ...new Set(shared.map((m) => m.tenantId).filter((t) => t !== personal))];
      const tenants = allTenants.slice(0, SELF_EXPORT_MAX_WORKSPACES);
      const skipped: string[] = allTenants.slice(SELF_EXPORT_MAX_WORKSPACES);
      const deadline = now + SELF_EXPORT_DEADLINE_MS;
      const workspaces: Array<{ tenantId: string; name: string | null; personal: boolean; export: SubjectExportResult }> = [];
      for (const tenantId of tenants) {
        if (Date.now() >= deadline) { skipped.push(tenantId); continue; }
        const result = await exportSubject(tenantId, subject);
        workspaces.push({ tenantId, name: tenantId === personal ? null : ((await getWorkspace(tenantId))?.name ?? null), personal: tenantId === personal, export: result });
        await completeDsarRequest({ tenantId, kind: 'access', subjectKey: subject, channel: 'self', ok: result.failed === 0, rows: result.rowCount, failed: result.failed });
        void recordGovernanceDecision({
          tenantId, kind: 'access', outcome: 'allow', reason: 'subject_export_self', subject: hashSubjectKey(tenantId, subject),
          detail: { rowCount: result.rowCount, failed: result.failed, failedExporters: result.failedExporters },
        });
      }
      const failed = workspaces.reduce((n, w) => n + w.export.failed, 0) + skipped.length;
      const filename = `openwop-data-export-${new Date(now).toISOString().slice(0, 10)}.json`;
      const document = { version: 1, generatedAt: new Date(now).toISOString(), ok: failed === 0, failed, workspaces, ...(skipped.length ? { skippedWorkspaces: skipped } : {}) };
      res.setHeader('Cache-Control', 'no-store');
      // ADR 1170 P3 — behind a link only when the operator turned it on
      // (`OPENWOP_SUBJECT_EXPORT_DELIVERY`, default `stream`). The zip holds this
      // same document. If the store fails, the document is streamed instead: the
      // person asked for their data and gets it either way.
      if (subjectExportDelivery() === 'link') {
        try {
          const stored = await storeSubjectExport({ tenantId: personal, subjectKey: subject, document, filename, now });
          res.status(200).json({
            version: 1, delivery: 'link', generatedAt: document.generatedAt, ok: document.ok, failed,
            linkId: stored.linkId, expiresAt: stored.expiresAt,
            download: `/host/openwop-app/account/data-export?link=${encodeURIComponent(stored.linkId)}`,
          });
          return;
        } catch (err) {
          log.warn('subject_export_store_failed', { error: err instanceof Error ? err.message : String(err) });
        }
      }
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.status(200).json(document);
    } catch (err) { next(err); }
  });

  app.delete('/host/openwop-app/account', async (req, res, next) => {
    // Set once step (2) below has disabled the caller's row; the catch at the
    // end re-enables it on ANY later failure (revocation or wipe).
    let disabled: { userId: string; prevStatus: UserStatus; epoch: number } | null = null;
    // ADR 1191 — the teardown's progress record (the step reached, with times),
    // so a delete that crashes mid-way can be seen. Never fails the delete.
    let progress: TeardownProgressRecorder | null = null;
    try {
      // ADR 0015: "delete my account" wipes the caller's PERSONAL tenant — NOT
      // `req.tenantId`, which is the ACTIVE workspace and may be a shared `ws:`
      // whose data belongs to the whole team. Targeting the active workspace
      // would let account-deletion wipe a shared workspace; use the intrinsic
      // personal tenant the auth middleware resolved. Shared-workspace
      // memberships are cascaded separately below (ADR 0015 follow-up).
      const tenantId = personalTenantOf(req);
      if (!tenantId || !tenantId.startsWith('user:')) {
        throw new OpenwopError(
          'unauthenticated',
          'Account deletion requires a signed-in user (OIDC Bearer).',
          401,
        );
      }

      // The caller's shared-workspace memberships (everything but their own
      // personal tenant, wiped directly below). ADR 0015 cascade.
      const subject = callerSubject(req);
      const memberships = subject
        ? await sharedWorkspaceMembershipsForSubject(subject, tenantId)
        : [];

      // ≥1-owner invariant: refuse to delete the account while the caller is the
      // SOLE owner of a shared workspace — removing them would orphan it. They
      // must transfer ownership (or delete the workspace) first. Checked BEFORE
      // any data is wiped, so a blocked delete leaves the account fully intact.
      // The 409 carries workspace NAMES (not just `ws:` ids) so the SPA can
      // render an actionable prompt.
      const soleOwned: Array<{ workspaceId: string; name: string }> = [];
      for (const m of memberships) {
        if (m.roles.includes('owner') && (await countOwners(m.tenantId, m.orgId)) <= 1) {
          const ws = await getWorkspace(m.tenantId);
          soleOwned.push({ workspaceId: m.tenantId, name: ws?.name ?? m.tenantId });
        }
      }
      if (soleOwned.length > 0) {
        throw new OpenwopError(
          'conflict',
          'You are the last owner of one or more shared workspaces. Transfer ownership or delete those workspaces before deleting your account.',
          409,
          { workspaces: soleOwned },
        );
      }

      // CONS-4 / review F2 — the LEGAL HOLD gate. This lane had ZERO hold
      // references while ADR 0586 D2 claimed to gate "every destructive lane",
      // and it is strictly MORE destructive than the per-subject
      // `DELETE …/consent/…/subjects/:subjectKey` lane that PR did gate: this
      // one wipes the entire tenant.
      //
      // The reason it is not merely a missed lane but a SPOLIATION lane:
      // `retention-hold` is a `DurableCollection` with a `tenantOf`
      // (`host/retentionHold.ts`), so `purgeTenantHostExt` below deletes the
      // hold's own row in the same pass. Ungated, the destruction removed its
      // own evidence — self-service, no trace, and unrecoverable in exactly the
      // direction Art. 17(3)(b)/(e) exists to prevent.
      //
      // Asserted HERE, after the ≥1-owner refusal and BEFORE the first
      // mutation, so a held account is left fully intact. The gate names its
      // exit: lift the hold (superadmin ops surface), then retry.
      const hold = await getRetentionHold(tenantId);
      if (hold) {
        throw new OpenwopError(
          'legal_hold',
          `This account is under legal hold (${hold.reason}), so its data cannot be deleted. The hold must be lifted before the account can be deleted.`,
          409,
          { held: true, reason: hold.reason, since: hold.createdAt },
        );
      }

      // ADR 0617 D1 — the durable user row this account owns, read BEFORE the
      // wipe so the erased event below can name it. Only the caller's own row in
      // their own personal tenant counts.
      const ownUser = req.userId ? await getUser(req.userId) : null;
      const erasedUser = ownUser && ownUser.tenantId === tenantId ? ownUser : null;

      if (!erasedUser) {
        // No durable user row of their own (an unbound caller, or a row homed
        // elsewhere): there is no subject to revoke delegations for or to
        // report erased. Logged so the gap is visible, not silent.
        log.warn('account-delete: no own user row — delegations not revoked, no erased event', {
          tenantId, hasUserId: Boolean(req.userId), rowTenantMatches: ownUser ? ownUser.tenantId === tenantId : null,
        });
      }

      // ORDER (review of #5001). Every step that can refuse with "not deleted"
      // runs BEFORE anything irreversible happens to the person's access:
      //
      //  1. Stripe: the open-subscription / missing-key precheck and the cancel.
      //     A 503 here leaves the account exactly as it was. Retrying is safe:
      //     each subscription is read first, so an ended one is not re-canceled.
      //  2. Disable the row and bump the session epoch (ADR 0621 D2, as the
      //     admin erase does), so no live session can mint a key or approve a
      //     CLI login between the revocation and the wipe.
      //  3. Revoke what the account delegated in other tenants (ADR 0833 D7).
      //  4. The wipe.
      //
      // MyndHyve R2 — (1) stops the tenant's recurring charges before the wipe
      // deletes the billing rows that name them. ONE Stripe client
      // (`host/stripe/stripeApi.ts`) via the billing service.
      // Core-shrink S9 — reached through the account-deletion hooks (billing
      // registers one); a hook's throw propagates here exactly as the inline
      // call's did, before anything irreversible.
      const { subscriptions: billing } = await runAccountDeletionHooks(tenantId, req.userId ? { actingUserId: req.userId } : {});

      if (erasedUser) {
        // (2) `prevStatus` is read from the row the swap LANDS on, not from the
        // earlier read: an admin may have changed it during the Stripe calls.
        let prevStatus: UserStatus = erasedUser.status;
        const landed = await bumpSessionEpoch(erasedUser.userId, (row) => { prevStatus = row.status; return { ...row, status: 'disabled' }; });
        if (landed) disabled = { userId: landed.userId, prevStatus, epoch: sessionEpochOf(landed) };
        // (3) The wipe below reaches only the personal tenant, so `owk_` keys,
        // approved-but-uncollected CLI logins and Claude Code pairings in other
        // tenants would otherwise survive. Fail-closed; the reply says plainly
        // that some revocations may already have happened.
        try {
          await notifySubjectErased({ userId: erasedUser.userId, principalId: erasedUser.principalId, homeTenant: tenantId });
        } catch (err) {
          log.error('account-delete: delegation revocation failed — delete stopped', { tenantId, error: err instanceof Error ? err.message : String(err) });
          throw new OpenwopError(
            'internal_error',
            `Deleting your account did not finish. Some of your API keys or app connections may already be revoked${billing.canceled > 0 ? ', and your subscription has been canceled' : ''}. Sign in again and retry the delete.`,
            500,
            { stage: 'revoke_delegations', stripeSubscriptionsCanceled: billing.canceled },
          );
        }
      }

      // Wipe Postgres rows first (transactional). The KMS-wrapped DEKs
      // for this tenant become orphaned blobs; without the row in
      // byok_secrets there's no way to recover the plaintext.
      // ADR 0697 follow-up — see `eraseTenantOwnedUsage`: the introspection
      // inside `deleteAllTenantData` matches `tenant_id` EXACTLY, so this
      // tenant's participants' hashed usage buckets are invisible to it.
      progress = await startTeardownProgress(deps.storage, tenantId, 'account');
      await eraseTenantOwnedUsage(deps.storage, tenantId);
      await progress.step('usage-buckets');
      const counts = await deps.storage.deleteAllTenantData(tenantId);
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
      const hostExt = await purgeTenantHostExt(tenantId, { onPurged: (ns) => { purgedNamespaces.push(ns); progress?.heartbeat(); } });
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
        log.error('account-delete: vector mirror not fully reclaimed', { tenantId, backends: vectors.failed });
      }
      await progress.step('vectors');

      // GRADE-DATA 2026-07-19 (ADR 0434 P4) — the active-workspace preference is
      // keyed by SUBJECT, not tenant, so every tenant-scoped purge above walks
      // straight past it and the row would survive account deletion. Clear it
      // explicitly. Best-effort: a stale row is harmless on its own (resolution
      // fail-closes on the membership re-check), but it is still the deleted
      // user's data and must not persist.
      if (subject) await clearActiveWorkspace(subject);
      // ADR 1170 P3 (review of #7128) — a stored access export is a full copy of
      // the person's data in the blob backend, outside every tenant walk above.
      // Delete every one under this personal tenant now, not at its expiry.
      const storedExports = await purgeTenantSubjectExports(tenantId);
      // ADR 1170 P3b (review of #7145) — and in every shared workspace they belong
      // to: the admin exports they made there hold other people's data. A workspace
      // under legal hold keeps them (the sweep's rule), and that is logged.
      let storedExportsHeld = 0;
      if (subject) {
        for (const ws of new Set(memberships.map((m) => m.tenantId).filter((t) => t !== tenantId))) {
          const r = await purgeTenantSubjectExportsOf(ws, subject);
          storedExports.deleted += r.deleted;
          storedExports.failed += r.failed;
          storedExportsHeld += r.held;
          if (r.held) log.warn('account-delete: stored data exports kept in a workspace under legal hold', { tenantId, workspace: ws, kept: r.held });
        }
      }
      if (storedExports.failed > 0) {
        log.error('account-delete: stored data exports not fully deleted', { tenantId, failed: storedExports.failed });
      }
      await progress.step('active-workspace');

      // ADR 0292 — strip this tenant's per-tenant feature-toggle overrides. Those
      // live INSIDE the shared, toggle-id-keyed config rows (not tenant-owned
      // rows), so `purgeTenantHostExt`'s tenant walk can't reach them; without
      // this they linger forever (e.g. everything `provision-demo` enabled).
      const toggleOverrides = await purgeTenantOverrides(tenantId);
      await progress.step('toggle-overrides');

      // Cascade-remove the caller from every shared workspace they belong to.
      // `deleteMember` enforces the ≥1-owner invariant atomically; the pre-check
      // above cleared the common case, but a CONCURRENT removal of a co-owner
      // could make the caller a workspace's last owner in the window between.
      // If that happens we skip that one membership (leaving the caller as that
      // workspace's owner — the safe, never-orphan direction) rather than failing
      // the whole delete after data is already wiped.
      let membershipsRemoved = 0;
      for (const m of memberships) {
        try {
          if (await deleteMember(m.memberId, subject ? { actor: subject } : {})) membershipsRemoved += 1;
        } catch (e) {
          if (e instanceof OpenwopError && e.code === 'conflict') {
            log.warn('account-delete: kept a membership that became sole-owned by a concurrent change', {
              workspace: m.tenantId,
            });
            continue;
          }
          throw e;
        }
      }
      await progress.step('memberships');

      await deps.storage.appendAudit({
        timestamp: new Date().toISOString(),
        principalId: req.principal?.principalId,
        action: 'account.delete',
        resource: tenantId,
        outcome: 'success',
        // KB-2 R2 — the vector mirror is part of what was (or was NOT) reclaimed, so it
        // belongs in the ADR 0284 audit payload and in the response below. Naming a
        // failing backend only in a server log made "named, never folded into the success
        // count" true inside the process and false at the API boundary: the caller was
        // told `{deleted:true}` either way.
        payload: { ...counts, hostExtRows: hostExt.deleted, hostExtGhostRows: hostExt.ghostRows, hostExtCollections: hostExt.collections, membershipsRemoved, vectorRows: vectors.purged, vectorBackends: vectors.backends, vectorBackendsFailed: vectors.failed, storedExportsFailed: storedExports.failed, storedExportsHeld, stripeSubscriptionsCanceled: billing.canceled, stripeSubscriptionsAlreadyEnded: billing.alreadyEnded, stripeSubscriptionsUnknown: billing.unknown },
      });

      // ADR 1191 — the teardown finished: drop its progress record, then compare
      // what is left against the catalog's generated plan, in the background.
      // Compare mode only: it reads, never deletes, and never fails this delete.
      // Review H1: `done()` closes the recorder and `progress` is cleared, so a
      // throw from anything below (the erased event, the reply) can never
      // re-mark a finished teardown as `failed`.
      const ran = [...progress.ran];
      await progress.done();
      progress = null;
      runTeardownCompare(deps.storage, tenantId, { lane: 'account', steps: ran, hostextNamespaces: purgedNamespaces, ghostRows: hostExt.ghostRows, ...(ownedWorkflowIds ? { ownedWorkflowIds } : {}) });

      // ADR 0617 D1 — only when the wipe actually removed the row: an `erased`
      // event for a row that still exists would be a false claim. Delivery is
      // tenant-scoped (bindings and webhooks of `tenantId`), and the wipe above
      // deleted this tenant's own, so today nothing outside the process
      // receives it; it is emitted so the lifecycle stream has the transition.
      if (erasedUser && !(await getUser(erasedUser.userId))) {
        userErased({ userId: erasedUser.userId, tenantId, outcome: 'deleted' });
      }

      log.info('account hard-delete', { tenantId, ...counts, ...hostExt, kanbanBoards: kanban.boards, kanbanCards: kanban.cards, durableSurfaceRows, vectorRows: vectors.purged, vectorBackends: vectors.backends, vectorBackendsFailed: vectors.failed, toggleOverridesPurged: toggleOverrides.length, membershipsRemoved, ownedWorkflowDefsDeleted: ownedDefs.defsDeleted, ownershipRowsDeleted: ownedDefs.ownershipRows, approvalIndexRowsPurged: approvalIx });
      res.json({
        deleted: true,
        ...counts,
        toggleOverridesPurged: toggleOverrides.length,
        membershipsRemoved,
        stripeSubscriptionsCanceled: billing.canceled,
        // KB-2 R2 — `vectorBackendsFailed` non-empty means the delete is INCOMPLETE.
        // It is reported rather than folded into a bare `deleted:true` (see the audit
        // payload above); `deleted` stays true because the tenant's own rows ARE gone.
        vectorRows: vectors.purged,
        vectorBackends: vectors.backends,
        vectorBackendsFailed: vectors.failed,
        // ADR 1170 P3 (review of #7128) — the same rule for stored access exports:
        // a count above 0 means a copy of the person's data may still be in the blob
        // backend, so the reply and the audit say so instead of a bare success.
        storedExportsFailed: storedExports.failed,
        // ADR 1170 P3b — copies KEPT because their workspace is under legal hold
        // (counted, never named: no workspace id leaves in the reply). Not a
        // failure; the hourly sweep deletes them once the hold is lifted.
        storedExportsHeld,
      });
    } catch (err) {
      // Review of #5001 (M1): a failure anywhere after step (2) — revocation or
      // the wipe — must not leave the row disabled, because a disabled row
      // refuses even a fresh sign-in, so the person could never retry. Sessions
      // stay ended (the epoch was bumped). Restored only if the row is still the
      // one step (2) wrote; an admin's later change is left alone. A row the
      // wipe already removed has nothing to restore: the next sign-in
      // provisions a new one, and the delete can be retried.
      // ADR 1191 — a teardown that started and threw keeps its record, `failed`.
      if (progress) await progress.failed();
      if (disabled) {
        const d = disabled;
        await bumpSessionEpoch(d.userId, (row) => (row.status === 'disabled' && sessionEpochOf(row) === d.epoch ? { ...row, status: d.prevStatus } : row))
          .catch((e) => log.error('account-delete: could not re-enable the row after a failed delete', { error: String(e) }));
      }
      next(err);
    }
  });
}
