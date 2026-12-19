/** ADR 1227 P1 — the subject as a workspace MEMBER in CRM: tasks, segments,
 *  deal stage moves, company merges, lead models, routing policies, speed-to-lead
 *  settings, the send breaker, SMS sender bindings, Gmail sync and a timeline
 *  activity. These rows name the member by user id (`eraseCrmTaskAssignees` and
 *  friends), so most evidence is `subject` with the probe in an id or a name. */
import { createTask, makeLinkValidators } from '../../src/features/crm/entities/tasks.js';
import { createSegment } from '../../src/features/crm/segmentsService.js';
import { createDeal } from '../../src/features/crm/entities/deals.js';
import { createCompany } from '../../src/features/crm/entities/companies.js';
import { createActivity } from '../../src/features/crm/entities/activities.js';
import { mergeCompanies } from '../../src/features/crm/crmMergeService.js';
import { activateModel, saveModelVersion } from '../../src/features/crm/leadIntel/modelStore.js';
import { V0_CONTENT } from '../../src/features/crm/leadIntel/model.js';
import { saveRoutingPolicy } from '../../src/features/crm/leadIntel/routingPolicy.js';
import { saveSlaSettings } from '../../src/features/crm/leadIntel/speedToLead.js';
import { recordBounceSignal, recordSends, resumeSender } from '../../src/features/crm/senderHealth.js';
import { setSmsSender } from '../../src/features/crm/smsSenders.js';
import { createGmailSync } from '../../src/features/crm/gmailSyncService.js';
import { createSecretConnection } from '../../src/features/connections/connectionsService.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

const SEED_ADMIN = 'prv5-seed-admin';

// A connection's secret in a signed-in workspace needs KMS (BYOK refuses
// otherwise); the harness configures the local AES test client in `beforeAll`.

export const crmTaskSeed: PrivacySeed = {
  id: 'crm-task',
  owner: 'crm',
  covers: ['crm:task'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await createTask({ tenantId, orgId, title: ctx.probe('crm:task'), assignee: userId, createdBy: userId, validators: makeLinkValidators(tenantId, orgId) });
    return [subjectEvidence(ctx, 'crm:task')];
  },
};

export const crmSegmentSeed: PrivacySeed = {
  id: 'crm-segment',
  owner: 'crm',
  covers: ['crm:segment'],
  async run(ctx) {
    await createSegment({ tenantId: ctx.subject.tenantId, name: ctx.probe('crm:segment'), filters: [], createdBy: ctx.subject.userId });
    return [subjectEvidence(ctx, 'crm:segment')];
  },
};

export const crmStageHistorySeed: PrivacySeed = {
  id: 'crm-stagehistory',
  owner: 'crm',
  covers: ['crm:stagehistory'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const v = makeLinkValidators(tenantId, orgId);
    // The deal is the org's (created by another member); the subject moved it
    // into its first stage, so the stage-history row names them.
    await createDeal({
      tenantId, orgId, title: 'Renewal', createdBy: SEED_ADMIN, actor: userId, dealId: `deal:${ctx.probe('crm:stagehistory')}`,
      validateCompany: v.validateCompany, validateContact: v.validateContact,
    });
    return [subjectEvidence(ctx, 'crm:stagehistory')];
  },
};

export const crmCompanyMergeSeed: PrivacySeed = {
  id: 'crm-company-merge-event',
  owner: 'crm',
  covers: ['crm:company-merge-event'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const survivor = await createCompany({ tenantId, orgId, name: 'Acme Ltd', createdBy: SEED_ADMIN, companyId: `cmp:${ctx.probe('crm:company-merge-event')}` });
    const source = await createCompany({ tenantId, orgId, name: 'Acme Limited', createdBy: SEED_ADMIN });
    await mergeCompanies(tenantId, orgId, survivor.companyId, source.companyId, userId);
    return [subjectEvidence(ctx, 'crm:company-merge-event')];
  },
};

export const crmLeadModelSeed: PrivacySeed = {
  id: 'crm-lead-model',
  owner: 'crm',
  covers: ['crm:lead-model', 'crm:lead-model-active'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await saveModelVersion({ tenantId, orgId, modelId: ctx.probe('crm:lead-model'), expectedVersion: 0, content: V0_CONTENT, actor: userId });
    const activeId = ctx.probe('crm:lead-model-active');
    await saveModelVersion({ tenantId, orgId, modelId: activeId, expectedVersion: 0, content: V0_CONTENT, actor: SEED_ADMIN });
    await activateModel({ tenantId, orgId, modelId: activeId, version: 1, actor: userId, expected: null });
    return [subjectEvidence(ctx, 'crm:lead-model'), subjectEvidence(ctx, 'crm:lead-model-active')];
  },
};

export const crmLeadRoutingSeed: PrivacySeed = {
  id: 'crm-lead-routing',
  owner: 'crm',
  covers: ['crm:lead-routing'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await saveRoutingPolicy({ tenantId, orgId, expectedVersion: 0, rules: [{ ruleId: ctx.probe('crm:lead-routing'), strategy: 'named', named: userId }], actor: userId });
    return [subjectEvidence(ctx, 'crm:lead-routing')];
  },
};

export const crmLeadSlaSettingsSeed: PrivacySeed = {
  id: 'crm-lead-sla-settings',
  owner: 'crm',
  covers: ['crm:lead-sla-settings'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    // The settings row is keyed by client org; the probe is that org id (the
    // service takes any org id), so the row and the export both carry it.
    await saveSlaSettings(tenantId, ctx.probe('crm:lead-sla-settings'), { escalation: 'escalate', agencyLead: userId }, userId);
    return [subjectEvidence(ctx, 'crm:lead-sla-settings')];
  },
};

export const crmSenderStateSeed: PrivacySeed = {
  id: 'crm-sender-state',
  owner: 'crm',
  covers: ['crm:sender-state'],
  async run(ctx) {
    const { tenantId, userId, email } = ctx.subject;
    const senderOrg = ctx.probe('crm:sender-state');
    // Trip the breaker with a tiny window (the thresholds are read per call), then
    // the subject resumes the sender. Restored at once.
    const prev = process.env.OPENWOP_EMAIL_BREAKER_MIN_SENDS;
    process.env.OPENWOP_EMAIL_BREAKER_MIN_SENDS = '1';
    try {
      await recordSends(tenantId, senderOrg, 1);
      await recordBounceSignal(tenantId, senderOrg, 'bounced', email);
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_EMAIL_BREAKER_MIN_SENDS; else process.env.OPENWOP_EMAIL_BREAKER_MIN_SENDS = prev;
    }
    const s = await resumeSender(tenantId, senderOrg, userId);
    if (!s?.resumedBy) throw new Error('seed crm sender-state: the sender was not paused, so nothing was resumed');
    return [subjectEvidence(ctx, 'crm:sender-state')];
  },
};

export const crmSmsSenderSeed: PrivacySeed = {
  id: 'crm-sms-sender',
  owner: 'crm',
  covers: ['crm:sms-sender'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const conn = await createSecretConnection({ tenantId, provider: 'twilio', kind: 'basic', secret: 'ACprv5:authtoken', scope: 'user', userId: SEED_ADMIN });
    const n = 1_000_000 + (parseInt(ctx.probe('crm:sms-sender').slice(3, 9), 16) % 8_999_999);
    await setSmsSender({ tenantId, number: `+1555${n}`, orgId, connectionId: conn.connectionId, boundBy: userId });
    // The binding row has no free id field: its random connection id is the probe.
    return [{ namespace: 'crm:sms-sender', kind: 'subject', probe: conn.connectionId }];
  },
};

export const crmGmailSyncSeed: PrivacySeed = {
  id: 'crm-gmailsync',
  owner: 'crm',
  covers: ['crm:gmailsync'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const conn = await createSecretConnection({ tenantId, provider: 'google', kind: 'bearer', secret: 'prv5-token', scope: 'user', userId });
    await createGmailSync({ tenantId, orgId: ctx.probe('crm:gmailsync'), userId, connectionId: conn.connectionId, cadence: 'daily' });
    return [subjectEvidence(ctx, 'crm:gmailsync')];
  },
};

export const crmActivitySeed: PrivacySeed = {
  id: 'crm-activity',
  owner: 'crm',
  covers: ['crm:activity'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await createActivity({ tenantId, orgId, kind: 'note', body: `met at the fair ${ctx.canary('crm:activity')}`, createdBy: userId, validators: makeLinkValidators(tenantId, orgId) });
    return [canary(ctx, 'crm:activity')];
  },
};
