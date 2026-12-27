/**
 * ADR 0955 D9 (P3b-1a, Campaign Studio LIF-13) — the `email.campaign` experiment
 * surface adapter, per the shapes pinned in ADR 0949 "Correction 2026-10-20 (P3b
 * build)" item 1:
 *
 * - `ref` is the EMAIL CAMPAIGN id: it owns the approval pin, the send ledger and
 *   the batch resume.
 * - The arms are the campaign's test variant ids, control first, exactly.
 * - Unit: the contact. Exposure is the contact's first `sent` row for the
 *   campaign that names a variant. Conversion is a CLICK after exposure (opens
 *   never decide: Apple MPP inflates them). Guardrails: `unsubscribe` (an
 *   engagement row), `complaint` and `hard_bounce` (suppression rows by address).
 *
 * `observe` is a read of the send ledger, so it needs nothing stored. Until the
 * split send ships (P3b-1b) no send row names a variant and the experiment has no
 * units; `launch` refuses meanwhile, with the same reason the send gate gives.
 */
import { OpenwopError } from '../../types.js';
import { registerExperimentSurface } from '../../host/experiments/adapters.js';
import { mutateExperimentRow } from '../../host/experiments/store.js';
import type { UnitObservation } from '../../host/experiments/rollup.js';
import type { Experiment } from '../../host/experiments/types.js';
import { getContact } from '../crm/contactsService.js';
import { listSuppressions } from '../crm/suppressionService.js';
import { listEngagement } from './engagementService.js';
import { getCampaign, listSends } from './emailService.js';

export const EMAIL_CAMPAIGN_SURFACE = 'email.campaign';
export const EMAIL_CAMPAIGN_METRICS = ['unsubscribe', 'complaint', 'hard_bounce'] as const;

export function registerEmailExperimentSurface(): void {
  registerExperimentSurface({
    kind: EMAIL_CAMPAIGN_SURFACE,
    unit: 'contact',
    supportedMetrics: EMAIL_CAMPAIGN_METRICS,
    async validateTarget(tenantId, orgId, ref, arms) {
      const campaign = ref.trim() ? await getCampaign(tenantId, orgId, ref) : null;
      // Another tenant's or org's campaign reads as absent: one answer for both.
      if (!campaign) throw new OpenwopError('validation_error', 'No email campaign with that id in this workspace.', 400, { field: 'surface.ref' });
      if (campaign.status === 'sending' || campaign.status === 'sent') {
        throw new OpenwopError('conflict', 'This campaign is already sending or sent.', 409, { reason: 'campaign_sending', status: campaign.status });
      }
      if (!campaign.test) throw new OpenwopError('validation_error', 'This campaign has no test. Set its variants first.', 400, { field: 'surface.ref', reason: 'campaign_has_no_test' });
      const ids = campaign.test.variants.map((v) => v.variantId);
      const keys = arms.map((a) => a.key);
      if (keys.length !== ids.length || keys.some((k, i) => k !== ids[i])) {
        throw new OpenwopError('validation_error', `The arms must be the campaign's variants, control first: ${ids.join(', ')}.`, 400, { field: 'arms' });
      }
      if (arms.some((a) => a.ref !== null && a.ref !== a.key)) {
        throw new OpenwopError('validation_error', "An arm's reference is its variant id, or none.", 400, { field: 'arms' });
      }
    },
    async launch() {
      throw new OpenwopError('conflict', 'Running an email test is not available yet.', 409, { reason: 'email_test_not_available' });
    },
    async stop(e) {
      const at = new Date().toISOString();
      const stopped = await mutateExperimentRow(e.tenantId, e.orgId, e.experimentId, (cur) => (cur.status === 'running' ? { ...cur, status: 'stopped', stoppedAt: at, updatedAt: at } : null));
      if (!stopped) throw new OpenwopError('not_found', 'Experiment not found.', 404, {});
      return stopped;
    },
    async observe(e: Experiment) {
      const arms = new Set(e.arms.map((a) => a.key));
      const firstSent = new Map<string, { at: string; arm: string }>();
      for (const s of await listSends(e.tenantId, e.surface.ref)) {
        if (s.status !== 'sent' || !s.variantId || !arms.has(s.variantId)) continue;
        const prev = firstSent.get(s.contactId);
        if (!prev || s.ts < prev.at) firstSent.set(s.contactId, { at: s.ts, arm: s.variantId });
      }
      if (firstSent.size === 0) return { units: [], coverage: 'complete', sourceRetainedSince: null };
      const engagement = await listEngagement(e.tenantId, e.surface.ref);
      const suppressions = await listSuppressions(e.tenantId);
      const units: UnitObservation[] = [];
      for (const [contactId, x] of firstSent) {
        const mine = engagement.filter((g) => g.contactId === contactId && g.at >= x.at);
        const c = await getContact(contactId);
        const email = c && c.tenantId === e.tenantId ? c.email?.toLowerCase() : undefined;
        const supp = email ? suppressions.filter((s) => s.email === email && s.at >= x.at) : [];
        units.push({
          arm: x.arm, firstExposureAt: x.at,
          converted: mine.some((g) => g.kind === 'clicked'),
          metrics: {
            unsubscribe: mine.some((g) => g.kind === 'unsubscribed') ? 1 : 0,
            complaint: supp.some((s) => s.reason === 'complaint') ? 1 : 0,
            hard_bounce: supp.some((s) => s.reason === 'bounced') ? 1 : 0,
          },
        });
      }
      return { units, coverage: 'complete', sourceRetainedSince: null };
    },
  });
}
