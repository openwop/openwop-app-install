/**
 * Suppression-list client (ADR 0655 D10 / EM-UX-5 / EM-UX-23).
 *
 * A SEPARATE module from `emailClient.ts` on purpose: these routes are the
 * TENANT-scoped CRM overlay (`/crm/suppressions`, ADR 0217 C3), not the
 * org-scoped `email/orgs/:orgId` base every other email call rides — the
 * suppression list is the do-not-contact set every marketing egress in the
 * tenant subtracts, so it has no org in its path. (It also keeps the hub page's
 * existing test mocks, which enumerate `emailClient`'s exports, intact.)
 *
 * Shapes mirror `backend/typescript/src/features/crm/suppressionService.ts`.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';

export type SuppressionReason = 'unsubscribed' | 'bounced' | 'complaint' | 'manual';

export interface Suppression {
  /** The natural key: one row per address, channel and sender scope. */
  key: string;
  tenantId: string;
  /** Lower-cased, trimmed address on an email row; `''` on an SMS row (`address` has the number). */
  email: string;
  /** What the row stops. The list always sends it; a row a release returns may leave it out (email). */
  channel?: 'email' | 'sms';
  /** The email address or phone number the row stops. Left out as `channel` is. */
  address?: string;
  /** The client whose sender the row stops. Absent: every sender in the workspace. */
  senderOrgId?: string;
  reason: SuppressionReason;
  /** Free-form context (e.g. the campaignId the unsubscribe came from). */
  note?: string;
  actor: string;
  at: string;
  /** When the person opted out themselves, on a row whose `reason` is something else (a manual
   *  hold, a bounce, a complaint). Lifting that leaves this standing. */
  unsubscribedAt?: string;
}

/** What a release did. `suppression` is the person's own opt-out, still standing. */
export interface SuppressionRelease { removed: boolean; suppression?: Suppression }

/** The row no longer says what the operator was shown: nothing was released. */
export class SuppressionChangedError extends Error {}

const root = `${config.baseUrl}/host/openwop-app/crm/suppressions`;

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    let reason: string | undefined;
    try {
      const body = (await res.json()) as { message?: string; details?: { reason?: string } };
      detail = body?.message ?? '';
      reason = body?.details?.reason;
    } catch { /* non-JSON */ }
    if (reason === 'suppression_changed') throw new SuppressionChangedError(detail);
    throw new Error(detail || `${ctx} returned ${res.status}`);
  }
  return (await res.json()) as T;
}

/** The tenant's suppression list, newest-first (the server orders it). */
export async function listSuppressions(): Promise<Suppression[]> {
  const res = await fetch(root, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ suppressions: Suppression[] }>(res, 'listSuppressions')).suppressions;
}

/**
 * Release ONE row: this address, on this channel, for this sender scope (the client, or the
 * whole workspace). `removed` is false when there was no such row. Lifting a hold, a bounce
 * or a complaint from someone who unsubscribed lifts that only, and `suppression` is the
 * unsubscribe that stays; removing it is a second release. The server refuses (400) to lift
 * anything but a `manual` row without `force`, and (409, `SuppressionChangedError`) to lift a
 * row whose reason is no longer the one shown, so a repeated request takes nothing more.
 */
export async function removeSuppression(row: Pick<Suppression, 'email' | 'channel' | 'address' | 'senderOrgId' | 'reason'>, opts: { force?: boolean } = {}): Promise<SuppressionRelease> {
  // ADR 0655 D10 — `force` is the operator's attested release of a bounce /
  // complaint / unsubscribe row (the D3 preference page refuses the recipient's
  // own re-grant while suppressed and tells them to ask the sender).
  const q = new URLSearchParams({
    channel: row.channel ?? 'email',
    ...(row.senderOrgId ? { senderOrgId: row.senderOrgId } : {}),
    reason: row.reason,
    ...(opts.force ? { force: 'true' } : {}),
  });
  const res = await fetch(`${root}/${encodeURIComponent(row.address ?? row.email)}?${q.toString()}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  return asJson<SuppressionRelease>(res, 'removeSuppression');
}
