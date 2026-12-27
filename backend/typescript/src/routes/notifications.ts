/**
 * Notification inbox routes (PR #146, follow-up PR moves routes under
 * the sample-host vendor prefix per `host-extensions.md`).
 *
 *   GET    /v1/host/openwop-app/notifications                — list for tenant
 *   GET    /v1/host/openwop-app/notifications/stream         — SSE: live new
 *   POST   /v1/host/openwop-app/notifications/:id/read       — mark read
 *   POST   /v1/host/openwop-app/notifications/:id/unread     — mark unread
 *   POST   /v1/host/openwop-app/notifications/:id/archive    — archive
 *   POST   /v1/host/openwop-app/notifications:mark-all-read  — mark every unread row read
 *   DELETE /v1/host/openwop-app/notifications/:id            — hard delete
 *
 * Vendor-prefixed because notifications are NOT a normative openwop v1
 * surface — only the openwop demo app uses them. Other hosts MAY add
 * their own under their own vendor prefix.
 *
 * Tenant scope is taken from `req.tenantId` (set by the auth middleware
 * from the OIDC bearer / session cookie). Wildcard `*` principals
 * (admin / conformance harness) can pass `?tenantId=foo` for explicit
 * filtering; otherwise they see the union (no filter).
 *
 * Every read/write that operates on a specific notification id MUST
 * call `assertTenantOwnership()` first so a leaked id can't be used
 * to mutate another tenant's row (regression: PR #146 only checked on
 * DELETE — `read`/`archive`/`unread` were missing the check).
 *
 * The list view defaults to "hide archived" — the Archived tab opts
 * back in via `?status=archived`.
 */

import type { Express, Request } from 'express';
import type { Storage } from '../storage/storage.js';
import {
  OpenwopError,
  type NotificationStatus,
  type NotificationRecord,
} from '../types.js';
import { getNotificationEmitter } from '../notifications/emitter.js';
import { openSseChannel } from '../host/sseChannel.js';
import { mayViewInterruptReview } from '../host/reviewProjection.js';
import { authCtx as reviewReadCtx } from './reviews.js';
import { isWorkspaceRootPair, onMemberAuthorityLost } from '../host/accessControlService.js';
import { subjectKeyForms } from '../host/subjectErasureRedaction.js';
import { isCurrentNotificationAudience, notificationSubject, subjectNotificationRoles } from '../notifications/audience.js';

const VALID_STATUSES: readonly NotificationStatus[] = ['unread', 'read', 'archived'];

const BASE = '/host/openwop-app/notifications';

/** ADR 0816 D4 — how stale a stream's membership reading may get. */
const PRESENCE_RECHECK_MS = 30_000;

/** ADR 0816 D4 — this instance's open streams, by `${tenantId}\u0000${subject}`,
 *  so a removal ends them at once here (other instances: the 30 s recheck). */
const openStreams = new Map<string, Set<() => void>>();
const streamKey = (tenantId: string, subject: string): string => `${tenantId}\u0000${subject}`;

let removalHookInstalled = false;
function installStreamRemovalHook(): void {
  if (removalHookInstalled) return;
  removalHookInstalled = true;
  onMemberAuthorityLost('notifications.open-streams', async (lost) => {
    if (lost.reason !== 'removed' || !isWorkspaceRootPair(lost.orgId, lost.tenantId)) return 0;
    let closed = 0;
    for (const form of subjectKeyForms(lost.subject).forms) {
      const closers = openStreams.get(streamKey(lost.tenantId, form));
      if (!closers) continue;
      for (const close of [...closers]) { close(); closed++; }
    }
    return closed;
  });
}

interface Deps {
  storage: Storage;
}

export function registerNotificationRoutes(app: Express, deps: Deps): void {
  const { storage } = deps;
  installStreamRemovalHook();

  app.get(BASE, async (req, res, next) => {
    try {
      const tenantId = resolveTenantFromReq(req);
      if (!tenantId) {
        // Non-wildcard caller without a resolved tenant: return empty
        // rather than 401 — list endpoints stay generous to anon visitors.
        res.json({ notifications: [] });
        return;
      }

      const status = parseStatusFilter(req.query.status);
      const includeArchived = req.query.includeArchived === 'true';
      const limit = Math.min(Number(req.query.limit) || 100, 500);

      const recipient = recipientFilter(req);
      const notifications = await storage.listNotifications({
        tenantId,
        ...(recipient ? { recipientUserId: recipient, recipientRoles: await callerTenantRoles(req) } : {}),
        ...(status ? { status } : {}),
        includeArchived,
        limit,
      });
      res.json({ notifications: notifications.map(projectNotification) });
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/stream`, async (req, res, next) => {
    try {
      const tenantId = resolveTenantFromReq(req);

      // Shared SSE lifecycle: canonical headers (incl. X-Accel-Buffering),
      // 15s heartbeat, per-tenant connection cap, teardown (host/sseChannel).
      const channel = openSseChannel(req, res);

      // Tenant filter: wildcard principals get everything; tenanted
      // principals get only their own rows. Anon (no tenant) gets
      // only heartbeats — they have nothing to notify yet, but the
      // stream stays open so a sign-in-mid-session reconnect works.
      // ADR 0050 — addressed notifications only reach their recipient's
      // stream; broadcasts (no recipientUserId) reach every tenant member.
      const recipient = recipientFilter(req);
      const isWildcard = req.principal?.tenants?.includes('*') ?? false;
      // ADR 0050 Phase 3 — resolve the subscriber's roles ONCE (not per-event) so a
      // role-addressed notification only streams to a member who holds the role.
      const roles = recipient ? await callerTenantRoles(req) : [];
      // ADR 0816 D4 — a stream in a shared workspace re-checks that its subject
      // is still a member, at most every PRESENCE_RECHECK_MS while frames flow,
      // and ends when they are gone. Rows materialised after a removal are
      // already addressed to others (D1); this covers transient `signal()`
      // frames and pre-0816 shared rows, on every instance.
      let presenceCheckedAt = Date.now();
      let presenceChecking = false;
      const recheckPresence = (): void => {
        if (presenceChecking || tenantId === undefined || isWildcard) return;
        if (Date.now() - presenceCheckedAt < PRESENCE_RECHECK_MS) return;
        presenceChecking = true;
        void isCurrentNotificationAudience(tenantId, recipient)
          .then((present) => {
            presenceCheckedAt = Date.now();
            if (!present) channel.close();
          })
          .catch(() => { /* unreadable membership: keep the stream; retry on the next frame */ })
          .finally(() => { presenceChecking = false; });
      };
      const unsubscribe = getNotificationEmitter().subscribe((n) => {
        if (channel.closed) return;
        recheckPresence();
        // Anon (no tenant, not the wildcard admin) gets heartbeats only — never
        // another tenant's rows (the header contract; also closes the role/addressed
        // leak to an unauthenticated stream).
        if (tenantId === undefined && !isWildcard) return;
        if (tenantId !== undefined && n.tenantId !== tenantId) return;
        if (n.recipientUserId && recipient && n.recipientUserId !== recipient) return;
        // An addressed row (incl. an ADR 0816 materialised role row) is judged by
        // its addressee alone; only an UNADDRESSED role row needs the role check.
        if (!n.recipientUserId && n.recipientRole && recipient && !roles.includes(n.recipientRole)) return;
        const write = (): void => {
          res.write(`event: notification\n`);
          res.write(`data: ${JSON.stringify(projectNotification(n))}\n\n`);
        };
        // ADR 1121 / 1133 — the `review.updated` hint is addressed to nobody, so it reached
        // every member with the ids and the vote count of a client's or a private project's gate. It goes
        // only to people the inbox shows that review to. Read per frame, so a member
        // who lost access stops at once. A failed read drops the hint: it is a
        // refresh prompt, and the list is read again on its own.
        if (n.type === 'review.updated' && n.interruptId && !isWildcard) {
          void mayViewInterruptReview(storage, reviewReadCtx(req), n.interruptId)
            .then((may) => { if (may && !channel.closed) write(); })
            .catch(() => { /* a cache hint, never critical */ });
          return;
        }
        write();
      });

      const key = tenantId !== undefined && recipient ? streamKey(tenantId, recipient) : null;
      const close = (): void => channel.close();
      if (key) {
        const set = openStreams.get(key) ?? new Set<() => void>();
        set.add(close);
        openStreams.set(key, set);
      }
      channel.onClose(() => {
        unsubscribe();
        if (key) {
          const set = openStreams.get(key);
          set?.delete(close);
          if (set && set.size === 0) openStreams.delete(key);
        }
      });
    } catch (err) {
      next(err);
    }
  });

  app.post(`${BASE}/:id/read`, async (req, res, next) => {
    try {
      const updated = await mutateStatus(storage, req, req.params.id, 'read');
      res.json(projectNotification(updated));
    } catch (err) {
      next(err);
    }
  });

  app.post(`${BASE}/:id/archive`, async (req, res, next) => {
    try {
      const updated = await mutateStatus(storage, req, req.params.id, 'archived');
      res.json(projectNotification(updated));
    } catch (err) {
      next(err);
    }
  });

  app.post(`${BASE}/:id/unread`, async (req, res, next) => {
    try {
      const updated = await mutateStatus(storage, req, req.params.id, 'unread');
      res.json(projectNotification(updated));
    } catch (err) {
      next(err);
    }
  });

  // The `:mark-all-read` action is a sub-resource on the collection
  // itself — Express's literal `:` is legal inside a path segment but
  // route-pattern dispatchers vary, so pin via regex for safety.
  app.post(new RegExp(`^${BASE.replace(/\//g, '\\/')}:mark-all-read$`), async (req, res, next) => {
    try {
      const tenantId = resolveTenantFromReq(req);
      if (!tenantId) {
        res.json({ updated: 0 });
        return;
      }
      const recipient = recipientFilter(req);
      const updated = await storage.markAllNotificationsRead(
        tenantId,
        new Date().toISOString(),
        recipient,
        recipient ? await callerTenantRoles(req) : undefined,
      );
      res.json({ updated });
    } catch (err) {
      next(err);
    }
  });

  // R3 IB-R2-2 — the scoped bulk verbs (Notion "Archive read" / Linear
  // delete-all-read shape: bulk value with ZERO selection furniture), each ONE
  // request — the honest fix for the client-side N-sequential-loops objection
  // that re-deferred this in R2.
  //
  // `:archive-read` archives every READ row in the caller's recipient scope —
  // `read` is a SERVER concept, so no client tab predicate is duplicated
  // server-side (the promptCatalogParity drift lesson).
  //
  // ADR 1125 D3 — an optional `keep` id list is left alone: the inbox passes its
  // open requests, so a bulk sweep cannot silence a step that still waits. The
  // client owns "open" (it knows the composed features' action types), as it
  // owns the tab for `:bulk-read`. Without `keep` the route is unchanged.
  app.post(new RegExp(`^${BASE.replace(/\//g, '\\/')}:archive-read$`), async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { keep?: unknown };
      if (body.keep !== undefined && (!Array.isArray(body.keep) || body.keep.length > 500
        || !body.keep.every((i) => typeof i === 'string'))) {
        throw new OpenwopError('validation_error', 'Field `keep` must be at most 500 notification ids.', 400, {});
      }
      const keep = new Set((body.keep as string[] | undefined) ?? []);
      const tenantId = resolveTenantFromReq(req);
      if (!tenantId) {
        res.json({ updated: 0 });
        return;
      }
      const recipient = recipientFilter(req);
      const rows = await storage.listNotifications({
        tenantId,
        ...(recipient ? { recipientUserId: recipient, recipientRoles: await callerTenantRoles(req) } : {}),
        status: ['read'],
        includeArchived: false,
        limit: 500,
      });
      const now = new Date().toISOString();
      let updated = 0;
      for (const n of rows) {
        if (keep.has(n.notificationId)) continue;
        if (await storage.updateNotificationStatus(n.notificationId, 'archived', now)) updated++;
      }
      res.json({ updated });
    } catch (err) {
      next(err);
    }
  });

  // ADR 1114 (#5868) — `:archive-resolved` archives every request in the
  // caller's scope whose step is over: stamped `metadata.resolution` by the
  // retire subscriber, or (rows from before it) whose interrupt is resolved or
  // gone. A row that names no interrupt is not a request and is left alone.
  app.post(new RegExp(`^${BASE.replace(/\//g, '\\/')}:archive-resolved$`), async (req, res, next) => {
    try {
      const tenantId = resolveTenantFromReq(req);
      if (!tenantId) {
        res.json({ updated: 0 });
        return;
      }
      const recipient = recipientFilter(req);
      const rows = await storage.listNotifications({
        tenantId,
        ...(recipient ? { recipientUserId: recipient, recipientRoles: await callerTenantRoles(req) } : {}),
        includeArchived: false,
        limit: 500,
      });
      const now = new Date().toISOString();
      let updated = 0;
      for (const n of rows) {
        if (!n.interruptId) continue;
        let over = n.metadata?.resolution !== undefined;
        if (!over) {
          const interrupt = await storage.getInterrupt(n.interruptId);
          over = !interrupt || interrupt.resolvedAt !== undefined;
        }
        if (over && await storage.updateNotificationStatus(n.notificationId, 'archived', now)) updated++;
      }
      res.json({ updated });
    } catch (err) {
      next(err);
    }
  });

  // `:bulk-read` marks an EXPLICIT id set read (the tab's loaded rows) — the
  // client owns the tab predicate, the server only enforces ownership per row.
  // Silently skips rows that vanished or are not the caller's (`updated` tells
  // the truth); caps the set to the list route's own max.
  app.post(new RegExp(`^${BASE.replace(/\//g, '\\/')}:bulk-read$`), async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { ids?: unknown };
      if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 500
        || !body.ids.every((i) => typeof i === 'string')) {
        throw new OpenwopError('validation_error', 'Field `ids` must be 1..500 notification ids.', 400, {});
      }
      const now = new Date().toISOString();
      let updated = 0;
      for (const id of body.ids as string[]) {
        const existing = await storage.getNotification(id);
        if (!existing) continue;
        try {
          await assertTenantOwnership(req, existing);
        } catch {
          continue; // not the caller's row — skip, never 403 the whole batch
        }
        if (existing.status !== 'unread') continue; // already read/archived
        if (await storage.updateNotificationStatus(id, 'read', now)) updated++;
      }
      res.json({ updated });
    } catch (err) {
      next(err);
    }
  });

  app.delete(`${BASE}/:id`, async (req, res, next) => {
    try {
      const existing = await storage.getNotification(req.params.id);
      if (!existing) throw new OpenwopError('not_found', `notification ${req.params.id} not found`, 404);
      await assertTenantOwnership(req, existing);
      const removed = await storage.deleteNotification(req.params.id);
      res.json({ deleted: removed });
    } catch (err) {
      next(err);
    }
  });
}

/**
 * Centralized "load + auth + mutate" used by /read, /unread, /archive.
 *
 * Tenant ownership is enforced via `assertTenantOwnership` — a row
 * owned by another tenant is reported as 404 (not 403) so the route
 * doesn't leak whether the id exists.
 */
async function mutateStatus(
  storage: Storage,
  req: Request,
  notificationId: string,
  status: NotificationStatus,
): Promise<NotificationRecord> {
  const existing = await storage.getNotification(notificationId);
  if (!existing) throw new OpenwopError('not_found', `notification ${notificationId} not found`, 404);
  await assertTenantOwnership(req, existing);
  const updated = await storage.updateNotificationStatus(
    notificationId,
    status,
    new Date().toISOString(),
  );
  if (!updated) throw new OpenwopError('not_found', `notification ${notificationId} not found`, 404);
  return updated;
}

function parseStatusFilter(raw: unknown): readonly NotificationStatus[] | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const parts = raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  const invalid = parts.filter((p) => !(VALID_STATUSES as readonly string[]).includes(p));
  if (invalid.length > 0) {
    throw new OpenwopError(
      'validation_error',
      `invalid status filter: ${invalid.join(', ')}`,
      400,
      { allowed: VALID_STATUSES },
    );
  }
  return parts as readonly NotificationStatus[];
}

function resolveTenantFromReq(req: Request): string | undefined {
  const tenants = req.principal?.tenants ?? [];
  const wildcard = tenants.includes('*');
  const requestedTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
  return wildcard ? requestedTenant : (req.tenantId ?? undefined);
}

/**
 * ADR 0050 — the acting subject whose inbox view this is. A wildcard principal
 * (admin / conformance harness) gets `undefined` → the unfiltered tenant view.
 * ADR 0816 D0 — ONE helper decides it for every lane (list, SSE, mutate, push):
 * in a shared workspace it is the principal the member was ADMITTED under, so an
 * unbound OIDC member (no `req.userId`) no longer reads the unfiltered view.
 */
function recipientFilter(req: Request): string | undefined {
  return notificationSubject(req);
}

/** ADR 0050 Phase 3 — the caller's workspace-root (tenant) RBAC roles (ADR 0006/0015),
 *  used to resolve role-addressed notifications, expanded by ADR 0816 D2 (an owner
 *  is an operator). Empty when there's no resolvable subject or tenant (default-deny). */
async function callerTenantRoles(req: Request): Promise<string[]> {
  const subject = notificationSubject(req);
  const tenantId = req.tenantId;
  if (!subject || !tenantId) return [];
  return subjectNotificationRoles(tenantId, subject);
}

async function assertTenantOwnership(req: Request, record: NotificationRecord): Promise<void> {
  const tenants = req.principal?.tenants ?? [];
  if (tenants.includes('*')) return;
  if (req.tenantId && req.tenantId === record.tenantId) {
    // ADR 0050 — an addressed notification is private to its recipient:
    // another tenant member can't mutate it. Broadcasts (no recipientUserId)
    // stay tenant-mutable as before. When the caller has no resolvable user id
    // we fall back to the tenant check (pre-0050 behavior).
    // ADR 0816 D0 — keyed on the one notification subject.
    const subject = notificationSubject(req);
    if (record.recipientUserId && subject && record.recipientUserId !== subject) {
      throw new OpenwopError('not_found', 'notification not found', 404);
    }
    // ADR 0050 Phase 3 — a role-addressed row is mutable only by a role-holder.
    if (!record.recipientUserId && record.recipientRole && subject && !(await callerTenantRoles(req)).includes(record.recipientRole)) {
      throw new OpenwopError('not_found', 'notification not found', 404);
    }
    return;
  }
  // Anon / mismatched tenant — pretend the row doesn't exist rather
  // than leaking a 403 that confirms its existence.
  throw new OpenwopError('not_found', 'notification not found', 404);
}

function projectNotification(record: NotificationRecord): Record<string, unknown> {
  return {
    notificationId: record.notificationId,
    recipientUserId: record.recipientUserId,
    type: record.type,
    priority: record.priority,
    status: record.status,
    title: record.title,
    message: record.message,
    runId: record.runId,
    workflowId: record.workflowId,
    nodeId: record.nodeId,
    interruptId: record.interruptId,
    actionUrl: record.actionUrl,
    metadata: record.metadata,
    createdAt: record.createdAt,
    readAt: record.readAt,
    archivedAt: record.archivedAt,
  };
}
