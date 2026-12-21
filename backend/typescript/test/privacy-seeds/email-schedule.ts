/** ADR 1227 D3 — the ADR 1257 P1 scheduled-send stores (#7109): a campaign the
 *  subject test-sent and scheduled. `email:test-send` keys on the member who sent
 *  the test (`by`), and `email:schedule` names the subject as `scheduledBy` and
 *  `sendAs`; neither has a free text field, so both are `subject` evidence whose
 *  probe is the campaign id (in the row and in both export sections). The eraser
 *  deletes the test-send row and tombstones the schedule's two ids. */
import { saveConfig } from '../../src/host/featureToggles/service.js';
import { getToggleDefault } from '../../src/host/featureToggles/registry.js';
import { createCampaign, createTemplate, setEmailSender } from '../../src/features/email/emailService.js';
import { submitForReview } from '../../src/features/email/sendApproval.js';
import { recordTestSend, scheduleCampaign, SCHEDULED_SENDS_TOGGLE } from '../../src/features/email/scheduledSends.js';
import { expectStatus, type Evidence, type PrivacySeed } from './kit.js';

export const emailScheduleSeed: PrivacySeed = {
  id: 'email-schedule',
  owner: 'email',
  covers: ['email:schedule', 'email:test-send'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    for (const id of ['email', SCHEDULED_SENDS_TOGGLE]) {
      const d = getToggleDefault(id);
      if (d) await saveConfig({ ...d, status: 'on' }, 'prv5-seed');
    }
    // The org's sender and postal address, set by the admin: a schedule needs both.
    await setEmailSender(tenantId, orgId, { senderAddress: 'news@privacy.test', postalAddress: 'PRV-5 Ltd, 1 Test Street, Testville, TS 00001' }, 'prv5-seed-admin');
    const tpl = await createTemplate({ tenantId, orgId, name: 'Launch', subject: 'Big news', body: 'Hello {{contact.name}}', createdBy: 'prv5-seed-admin' });
    const campaignId = ctx.probe('email:schedule');
    await createCampaign({ tenantId, orgId, templateId: tpl.templateId, stage: 'lead', createdBy: 'prv5-seed-admin', campaignId });
    // The subject submits it, the admin approves it (never the submitter: ADR 0905).
    const { approval } = await submitForReview(tenantId, orgId, campaignId, userId);
    const claimed = await ctx.admin.post(`/host/openwop-app/approvals/${encodeURIComponent(approval.approvalId)}/claim`, { expectedContentHash: approval.emailSend?.reviewHash });
    expectStatus('approve the send review', claimed, 200);
    // The subject's own test of the approved version, then the subject's schedule.
    await recordTestSend(tenantId, orgId, campaignId, userId);
    await scheduleCampaign(tenantId, orgId, campaignId, userId, { at: new Date(Date.now() + 24 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, '.000Z') });
    const evidence: Evidence[] = [
      { namespace: 'email:schedule', kind: 'subject', probe: campaignId },
      { namespace: 'email:test-send', kind: 'subject', probe: campaignId },
    ];
    return evidence;
  },
};
