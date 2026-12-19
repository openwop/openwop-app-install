/**
 * A run that belongs to a PAUSED, ARCHIVED or DELETED campaign sends no marketing
 * email (ADR 0942 D3 layer 5). Asked by `makeEmailAdapter` for every send, after the
 * sent-ledger and the egress guard and before the meter and the reservation, so
 * nothing is recorded as sent. The caller fails typed and the run ends: this email is
 * not held for the resume. Not tied to the chain lane, so a send to several people that is delivered
 * one message at a time is asked again for each person.
 *
 * A broadcast (`route:` run id) has no run; `features/email` holds it by its own
 * campaign link. Transactional mail is never refused here.
 */
import { createLogger } from '../observability/logger.js';
import type { Storage } from '../storage/storage.js';
import { runCampaignStopReason, type CampaignStopReason } from './autonomyPolicy/enforce.js';
import type { EgressPurpose } from './recipientEgressGuard.js';

const log = createLogger('host.campaignSendStop');

/** Why this send is refused, or null to go on. `purpose` is the ENFORCED one (ADR 0895 D2). */
export async function campaignSendStop(
  deps: { storage: Pick<Storage, 'getRun'>; tenantId: string; runId: string }, purpose: EgressPurpose,
): Promise<CampaignStopReason | 'campaign_status_unreadable' | null> {
  if (purpose === 'transactional' || deps.runId.startsWith('route:')) return null;
  try {
    const stop = await runCampaignStopReason(deps);
    if (stop) log.info('email_campaign_stopped', { tenantId: deps.tenantId, runId: deps.runId, code: stop });
    return stop;
  } catch (err) {
    log.warn('email campaign status unreadable', { tenantId: deps.tenantId, runId: deps.runId, error: err instanceof Error ? err.message : String(err) });
    return 'campaign_status_unreadable';
  }
}
