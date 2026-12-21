/**
 * ADR 1170 P4 / ADR 1178 — an in-app notice to the workspace's admins when a
 * data-subject request nears or passes its 30-day deadline.
 *
 * It rides the EXISTING hourly ADR 1178 watch (`checkDsarDeadlines` hands it the
 * due rows that tick already read). No new daemon, no egress: the notice goes
 * through the one notification emitter, so ADR 0566 retention and the
 * notification subject eraser apply to it like any other row.
 *
 * - **When:** once per request per threshold: `due-soon` (open past day 20) and
 *   `overdue` (past the due date, day 30). A `claimOnce` on
 *   `(tenant, request, threshold)` makes it once across the fleet, the way the
 *   connection-expiry notice does. A claim is not released when the emit fails
 *   (the storage contract), so a failed emit is logged, not repeated every hour.
 *   Claims are pruned after `DSAR_DUE_CLAIM_PRUNE_AGE_MS` (400 days), so a
 *   request still open a year after its deadline is announced once more.
 * - **Where:** only in a workspace whose `consent` feature is on. The watch
 *   itself is ungated (the deadline is an obligation, and the
 *   `dsar_request_due` log line stays on every install), but the console that
 *   answers a request lives on the consent page, which is behind that toggle, so
 *   a notice elsewhere would point at a page the admin cannot open.
 * - **Who:** a shared workspace's admins (`recipientRole: 'admin'`; owners see it
 *   too, ADR 0816 D2), the role-addressed audience the run and connection notices
 *   use. In a personal workspace, its owner (the personal-tenant broadcast).
 * - **What it says:** the kind of request and the due date. Never the subject key
 *   or anything else about the person.
 */
import type { Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { getNotificationEmitter } from '../notifications/emitter.js';
import { resolveOne } from './featureToggles/service.js';
import { isPersonalTenantId } from './requestSubject.js';
import { setDsarDueNotifier, type DsarStatusView } from './dsarRequestLog.js';

const log = createLogger('host.dsarDueNotify');

export const DSAR_DUE_NOTICE_TYPE = 'openwop-app.dsar.request-due';
export const DSAR_DUE_CLAIM_PREFIX = 'dsar-due-notice:';
export const DSAR_DUE_CLAIM_PRUNE_AGE_MS = 400 * 86_400_000;
/** The feature whose page holds the DSAR console. */
const CONSOLE_FEATURE = 'consent';

export type DsarDueNotifier = (due: readonly DsarStatusView[], now: number) => Promise<number>;

/** The notifier the watch calls with each tick's due rows. Returns how many
 *  notices THIS instance sent. */
export function createDsarDueNotifier(storage: Storage): DsarDueNotifier {
  return async (due, now) => {
    let sent = 0;
    const consoleOn = new Map<string, boolean>();
    for (const r of due) {
      if (r.urgency !== 'due-soon' && r.urgency !== 'overdue') continue;
      if (!consoleOn.has(r.tenantId)) {
        // ADR 0819 §1 — the ACCESS read (toggle + plan), not the bare toggle: the notice
        // points at the consent console, so it goes only where the admin can open that
        // console, which `requireFeatureEnabled` also gates on the plan.
        const t = await resolveOne(CONSOLE_FEATURE, { tenantId: r.tenantId }).catch(() => null);
        consoleOn.set(r.tenantId, t?.enabled === true);
      }
      if (!consoleOn.get(r.tenantId)) continue;
      const claim = await storage.claimOnce(`${DSAR_DUE_CLAIM_PREFIX}${r.tenantId}:${r.id}:${r.urgency}`, new Date(now).toISOString());
      if (!claim.claimed) continue;
      const day = r.dueAt.slice(0, 10);
      const what = r.kind === 'erasure' ? 'erasure' : 'access';
      const overdue = r.urgency === 'overdue';
      try {
        await getNotificationEmitter().emit({
          tenantId: r.tenantId,
          ...(isPersonalTenantId(r.tenantId) ? {} : { recipientRole: 'admin' }),
          type: DSAR_DUE_NOTICE_TYPE,
          priority: overdue ? 'high' : 'normal',
          title: overdue ? `A data ${what} request is overdue` : `A data ${what} request is due on ${day}`,
          message: overdue
            ? `It was due on ${day}. Answer it from Data-Subject Requests on the Consent page.`
            : `It must be answered by ${day}. Answer it from Data-Subject Requests on the Consent page.`,
          actionUrl: '/consent',
          metadata: { requestId: r.id, kind: r.kind, threshold: r.urgency, dueAt: r.dueAt },
        });
        sent += 1;
      } catch (err) {
        log.warn('dsar_due_notice_failed', { tenantId: r.tenantId, error: err instanceof Error ? err.message : String(err) });
      }
    }
    await pruneStaleDsarDueClaims(storage, now);
    return sent;
  };
}

/** Drop dedupe claims older than `DSAR_DUE_CLAIM_PRUNE_AGE_MS`. They are rows in
 *  the `idempotency` table (no tenant column, no personal data), not anyone's
 *  workspace data, so the legal hold does not apply (destructive-lane census). */
export async function pruneStaleDsarDueClaims(storage: Storage, now: number): Promise<void> {
  try {
    await storage.pruneOnceByPrefix(DSAR_DUE_CLAIM_PREFIX, new Date(now - DSAR_DUE_CLAIM_PRUNE_AGE_MS).toISOString());
  } catch (err) {
    log.warn('dsar_due_claim_prune_failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Boot: install the notifier on the ADR 1178 watch, claiming on `storage`. */
export function installDsarDueNotifier(storage: Storage): void {
  setDsarDueNotifier(createDsarDueNotifier(storage));
}
