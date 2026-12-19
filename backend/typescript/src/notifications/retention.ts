/**
 * ADR 0566 — notification retention: bounded rows, with open HITL approvals exempt.
 *
 * Two operator knobs, both OFF unless set (a sweep that deletes user rows is
 * opt-in, like every other retention leg), and both behind
 * `OPENWOP_RETENTION_SWEEP_ENABLED`, because the leg runs inside
 * `pruneEngineTables` on the one retention tick:
 *  - `OPENWOP_NOTIFICATIONS_RETENTION_DAYS` (> 0): rows older than the window
 *    are deleted, whatever their status. Recommended: 180.
 *  - `OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT` (> 0): a (tenant, recipient)
 *    group above the cap loses its oldest `archived` rows, then its oldest
 *    `read` rows. `unread` rows count toward the cap but the cap never deletes
 *    one: an unread row falls only to the age window. Recommended: 2000.
 *
 * THE EXEMPTION (the R2 rule): a row whose linked HITL interrupt
 * (`interruptId`) or approval (`metadata.approvalId`) is still OPEN is never
 * deleted by either leg. The link is read at sweep time. A link that cannot be
 * resolved (the interrupt or approval is gone, or the approval belongs to
 * another tenant) keeps the row exempt only until it is twice the window old,
 * so a dangling pointer cannot pin a row forever. A lookup that THROWS keeps
 * the row this tick (fail safe: a delete is not retried into).
 *
 * Legal holds: a held tenant's rows are never read, so never deleted. If the
 * hold list cannot be read the whole leg is skipped for the tick.
 *
 * Every tick that deletes writes one `governance.retention.purged` audit row
 * per tenant (feature `notifications`) and one `notification_retention_swept`
 * log line. Batched and bounded per tick.
 */
import type { NotificationRetentionCandidate, Storage } from '../storage/storage.js';
import type { NotificationStatus } from '../types.js';
import { getApproval } from '../host/approvalService.js';
import { listHeldTenantsFrom } from '../host/retentionHold.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('notifications.retention');

const DAY_MS = 86_400_000;
/** Rows read per page, and the most pages one tick works through per leg. */
export const NOTIFICATION_RETENTION_BATCH = 500;
export const NOTIFICATION_RETENTION_MAX_BATCHES = 10;
/** Extra rows the cap query returns past a group's overflow, so the rows an
 *  exemption keeps can be replaced by the next ones in eviction order. */
const CAP_LOOKAHEAD = 50;
/** With the age window off, the dangling-link grace for the cap leg is twice
 *  the recommended window (the ADR's 180 days). */
const DEFAULT_WINDOW_DAYS = 180;
/** How many candidates a dry run reads per leg at most. */
const DRY_RUN_SCAN = 5_000;

function positiveIntEnv(name: string): number {
  const n = Number(process.env[name] ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export interface NotificationRetentionConfig {
  /** 0 = the age window is off. */
  ageDays: number;
  /** 0 = the per-recipient cap is off. */
  maxPerRecipient: number;
}

/** Read per tick, so an operator change needs no restart. Unset/0/invalid = off. */
export function notificationRetentionConfig(): NotificationRetentionConfig {
  return {
    ageDays: positiveIntEnv('OPENWOP_NOTIFICATIONS_RETENTION_DAYS'),
    maxPerRecipient: positiveIntEnv('OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT'),
  };
}

type LinkState = 'none' | 'open' | 'closed' | 'dangling' | 'unknown';

export interface NotificationRetentionDeps {
  storage: Storage;
  /** Test seam; defaults to the approvals store. */
  lookupApproval?: (approvalId: string) => Promise<{ tenantId: string; status: string } | null>;
}

async function linkStateOf(deps: NotificationRetentionDeps, c: NotificationRetentionCandidate): Promise<LinkState> {
  if (!c.interruptId && !c.approvalId) return 'none';
  let open = false;
  let dangling = false;
  try {
    if (c.interruptId) {
      const it = await deps.storage.getInterrupt(c.interruptId);
      if (!it) dangling = true;
      else if (!it.resolvedAt) open = true;
    }
    if (c.approvalId) {
      const a = await (deps.lookupApproval ?? getApproval)(c.approvalId);
      if (!a || a.tenantId !== c.tenantId) dangling = true;
      else if (a.status === 'pending') open = true;
    }
  } catch (err) {
    log.warn('notification_retention_link_lookup_failed', {
      notificationId: c.notificationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 'unknown';
  }
  if (open) return 'open';
  return dangling ? 'dangling' : 'closed';
}

/** Whether the row must be kept. `graceCutoffMs`: a dangling link created
 *  before this instant (twice the window) no longer protects its row. */
async function isExempt(deps: NotificationRetentionDeps, c: NotificationRetentionCandidate, graceCutoffMs: number): Promise<boolean> {
  const state = await linkStateOf(deps, c);
  if (state === 'open' || state === 'unknown') return true;
  if (state === 'dangling') return Date.parse(c.createdAt) >= graceCutoffMs;
  return false;
}

export interface NotificationRetentionResult {
  /** Rows deleted (or, in a dry run, that would be) by the age window. */
  byAge: number;
  /** Rows deleted (or that would be) by the per-recipient cap. */
  byCap: number;
  /** Distinct rows a link kept. */
  exempt: number;
  /** Tenants that lost (or would lose) at least one row. */
  tenants: number;
  /** Dry run only: a leg stopped at its scan bound, so the counts are a floor. */
  capped: boolean;
}

type Remove = (input: { notificationIds: readonly string[]; createdBefore?: string; statuses?: readonly NotificationStatus[] }) => Promise<number>;
/** `remove` absent = a dry run: plan and count, delete nothing. The delete is
 *  passed in so the only call of the storage delete sits in the lane that
 *  read the legal holds (`pruneNotificationRetention`). */
interface RunOptions { remove?: Remove; now: number; heldTenantIds: readonly string[] }

/** Plans and (unless `dryRun`) executes both legs: the one selection the
 *  sweep and its dry run share. Callers check the knobs first. */
async function runNotificationRetention(deps: NotificationRetentionDeps, cfg: NotificationRetentionConfig, o: RunOptions): Promise<NotificationRetentionResult & { perTenant: Map<string, { byAge: number; byCap: number }>; ageCutoffIso: string | null }> {
  const perTenant = new Map<string, { byAge: number; byCap: number }>();
  const exemptIds = new Set<string>();
  const planned = new Set<string>(); // dry run: rows the age leg already counted
  let byAge = 0;
  let byCap = 0;
  let capped = false;
  const bump = (tenantId: string, leg: 'byAge' | 'byCap', n: number): void => {
    if (n <= 0) return;
    const e = perTenant.get(tenantId) ?? { byAge: 0, byCap: 0 };
    e[leg] += n;
    perTenant.set(tenantId, e);
  };
  const windowDays = cfg.ageDays > 0 ? cfg.ageDays : DEFAULT_WINDOW_DAYS;
  const graceCutoffMs = o.now - 2 * windowDays * DAY_MS;
  const ageCutoffIso = cfg.ageDays > 0 ? new Date(o.now - cfg.ageDays * DAY_MS).toISOString() : null;
  const dryRun = !o.remove;
  const pageSize = dryRun ? DRY_RUN_SCAN : NOTIFICATION_RETENTION_BATCH;
  const maxPages = dryRun ? 1 : NOTIFICATION_RETENTION_MAX_BATCHES;

  // ── Leg 1: the age window. Keyset-paged, so a kept row is read once a tick.
  if (ageCutoffIso) {
    let after: { createdAt: string; notificationId: string } | undefined;
    for (let page = 0; page < maxPages; page++) {
      const rows = await deps.storage.listNotificationRetentionCandidates({
        mode: 'age', cutoffIso: ageCutoffIso, excludeTenantIds: o.heldTenantIds, limit: pageSize, ...(after ? { after } : {}),
      });
      if (rows.length === 0) break;
      const doomed: NotificationRetentionCandidate[] = [];
      for (const r of rows) {
        if (await isExempt(deps, r, graceCutoffMs)) exemptIds.add(r.notificationId);
        else doomed.push(r);
      }
      if (!o.remove) {
        for (const r of doomed) { planned.add(r.notificationId); bump(r.tenantId, 'byAge', 1); }
        byAge += doomed.length;
        if (rows.length >= pageSize) capped = true;
      } else if (doomed.length > 0) {
        const n = await o.remove({ notificationIds: doomed.map((r) => r.notificationId), createdBefore: ageCutoffIso });
        byAge += n;
        // Attribute per tenant from the plan; a guard-skipped row is rare and the
        // total above is the adapter's real count.
        const byTenant = new Map<string, number>();
        for (const r of doomed) byTenant.set(r.tenantId, (byTenant.get(r.tenantId) ?? 0) + 1);
        let left = n;
        for (const [t, k] of byTenant) { const take = Math.min(k, left); bump(t, 'byAge', take); left -= take; }
      }
      const last = rows[rows.length - 1]!;
      after = { createdAt: last.createdAt, notificationId: last.notificationId };
      if (rows.length < pageSize) break;
    }
  }

  // ── Leg 2: the per-recipient cap. archived → read; never unread (the query
  // returns no unread row, and the delete re-checks the status).
  if (cfg.maxPerRecipient > 0) {
    for (let page = 0; page < maxPages; page++) {
      const rows = await deps.storage.listNotificationRetentionCandidates({
        mode: 'cap', maxPerRecipient: cfg.maxPerRecipient, lookahead: CAP_LOOKAHEAD, excludeTenantIds: o.heldTenantIds, limit: pageSize,
      });
      if (rows.length === 0) break;
      if (rows.length >= pageSize && dryRun) capped = true;
      const doomed: NotificationRetentionCandidate[] = [];
      const takenByGroup = new Map<string, number>();
      for (const r of rows) {
        if (r.status === 'unread') continue; // belt and braces: the cap never evicts unread
        const group = `${r.tenantId}\u0000${r.recipientUserId ?? ''}`;
        const taken = takenByGroup.get(group) ?? 0;
        // A row the age leg already planned (dry run) still frees its slot.
        if (planned.has(r.notificationId)) { takenByGroup.set(group, taken + 1); continue; }
        if (taken >= (r.overflow ?? 0)) continue;
        if (await isExempt(deps, r, graceCutoffMs)) { exemptIds.add(r.notificationId); continue; }
        takenByGroup.set(group, taken + 1);
        doomed.push(r);
      }
      if (!o.remove) {
        for (const r of doomed) bump(r.tenantId, 'byCap', 1);
        byCap += doomed.length;
        break; // nothing was deleted, so a second read returns the same page
      }
      if (doomed.length === 0) break;
      const n = await o.remove({ notificationIds: doomed.map((r) => r.notificationId), statuses: ['read', 'archived'] });
      byCap += n;
      const byTenant = new Map<string, number>();
      for (const r of doomed) byTenant.set(r.tenantId, (byTenant.get(r.tenantId) ?? 0) + 1);
      let left = n;
      for (const [t, k] of byTenant) { const take = Math.min(k, left); bump(t, 'byCap', take); left -= take; }
      if (n === 0) break;
    }
  }
  return { byAge, byCap, exempt: exemptIds.size, tenants: perTenant.size, capped, perTenant, ageCutoffIso };
}

/**
 * The destructive leg, run by `pruneEngineTables` on the retention tick.
 * Returns the number of rows deleted (0 when both knobs are off).
 */
export async function pruneNotificationRetention(deps: NotificationRetentionDeps, now: number = Date.now()): Promise<number> {
  const cfg = notificationRetentionConfig();
  if (cfg.ageDays <= 0 && cfg.maxPerRecipient <= 0) return 0;
  let held: string[];
  try {
    held = [...(await listHeldTenantsFrom(deps.storage))];
  } catch (err) {
    // Deleting under a hold is the defect; a day's delay is not.
    log.error('notification_retention_hold_read_failed', { error: err instanceof Error ? err.message : String(err) });
    return 0;
  }
  const r = await runNotificationRetention(deps, cfg, {
    now, heldTenantIds: held,
    remove: (input) => deps.storage.deleteNotificationsForRetention(input),
  });
  const deleted = r.byAge + r.byCap;
  for (const [tenantId, t] of r.perTenant) {
    await deps.storage.appendAudit({
      timestamp: new Date(now).toISOString(),
      action: 'governance.retention.purged',
      resource: `governance:${tenantId}`,
      outcome: 'success',
      tenantId,
      payload: {
        tenantId, feature: 'notifications', deleted: t.byAge + t.byCap, byAge: t.byAge, byCap: t.byCap,
        ...(r.ageCutoffIso ? { cutoffIso: r.ageCutoffIso } : {}),
        ...(cfg.maxPerRecipient > 0 ? { maxPerRecipient: cfg.maxPerRecipient } : {}),
      },
    }).catch((err) => log.error('retention_audit_failed', { tenantId, feature: 'notifications', error: err instanceof Error ? err.message : String(err) }));
  }
  if (deleted > 0 || r.exempt > 0) {
    log.info('notification_retention_swept', { deleted, exempt: r.exempt, tenants: r.tenants, byAge: r.byAge, byCap: r.byCap });
  }
  return deleted;
}

export interface NotificationRetentionDryRun {
  ageWouldDelete: number | null;
  capWouldDelete: number | null;
  exempt: number;
  tenants: number;
  capped: boolean;
}

/** The read-only twin for `reportRetentionDryRun`: the same selection and the
 *  same exemption, nothing deleted. Null when both knobs are off. */
export async function countNotificationRetention(deps: NotificationRetentionDeps, now: number = Date.now()): Promise<NotificationRetentionDryRun | null> {
  const cfg = notificationRetentionConfig();
  if (cfg.ageDays <= 0 && cfg.maxPerRecipient <= 0) return null;
  const held = [...(await listHeldTenantsFrom(deps.storage))];
  const r = await runNotificationRetention(deps, cfg, { now, heldTenantIds: held });
  return {
    ageWouldDelete: cfg.ageDays > 0 ? r.byAge : null,
    capWouldDelete: cfg.maxPerRecipient > 0 ? r.byCap : null,
    exempt: r.exempt,
    tenants: r.tenants,
    capped: r.capped,
  };
}
