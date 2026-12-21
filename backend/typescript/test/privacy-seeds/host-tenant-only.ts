/** ADR 1227 P1 — `tenant-only` host stores: rows a subject erasure keeps by design
 *  (an append-only audit chain, a send-idempotency key, the host event replay
 *  log, a run's artifact, a collaboration room's seed claim) and that go with the
 *  workspace at teardown (`purgeTenantHostExt`, step 8). */
import { appendAudit } from '../../src/host/auditChainService.js';
import { recordSend, reserveSend, markSendUnconfirmed } from '../../src/host/emailSentLedger.js';
import { appendHostEvent } from '../../src/host/hostEventLog.js';
import { persistAnnouncedArtifact } from '../../src/host/runArtifactStore.js';
import { claimCollabSeed } from '../../src/host/collab/collabServer.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

export const auditChainSeed: PrivacySeed = {
  id: 'host-audit-chain',
  owner: 'host',
  covers: ['cdp:audit-chain'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await appendAudit(tenantId, 'prv5.consent-viewed', { viewer: userId, note: ctx.canary('cdp:audit-chain') });
    return [canary(ctx, 'cdp:audit-chain')];
  },
};

export const emailSentSeed: PrivacySeed = {
  id: 'host-email-sent',
  owner: 'host',
  covers: ['email:sent'],
  async run(ctx) {
    const { tenantId, email } = ctx.subject;
    // The caller key embeds the recipient, as the invite path's does.
    await recordSend({ key: `${tenantId}:invite:${email}:${ctx.canary('email:sent')}`, tenantId, provider: 'smtp', messageId: 'prv5-message', createdAt: new Date().toISOString() });
    return [canary(ctx, 'email:sent')];
  },
};

export const emailUnconfirmedTagSeed: PrivacySeed = {
  id: 'host-email-unconfirmed-tag',
  owner: 'host',
  covers: ['email:unconfirmed-tag'],
  async run(ctx) {
    const { tenantId, email } = ctx.subject;
    // ADR 1266 D3 — a send that timed out: its tag index carries the ledger key.
    const key = `${tenantId}:invite:${email}:${ctx.canary('email:unconfirmed-tag')}`;
    if ((await reserveSend({ key, tenantId, provider: 'sendgrid', messageId: '', createdAt: new Date().toISOString() })) !== 'reserved') throw new Error('not reserved');
    if (!(await markSendUnconfirmed(key))) throw new Error('not marked unconfirmed');
    return [canary(ctx, 'email:unconfirmed-tag')];
  },
};

export const hostEventLogSeed: PrivacySeed = {
  id: 'host-event-log',
  owner: 'host',
  covers: ['host-event-log'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const seq = await appendHostEvent(tenantId, {
      eventId: `evt_${ctx.probe('host-event-log')}`, type: 'crm.contact.created', timestamp: new Date().toISOString(), delivery: 'durable',
      payload: { contactId: userId, note: ctx.canary('host-event-log') },
    });
    if (seq === null) throw new Error('host event not logged');
    return [canary(ctx, 'host-event-log')];
  },
};

export const runArtifactSeed: PrivacySeed = {
  id: 'host-run-artifact',
  owner: 'host',
  covers: ['runartifact'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await persistAnnouncedArtifact({
      tenantId, runId: `run_${ctx.probe('runartifact')}`, nodeId: 'summary', artifactType: 'prv5.note',
      payload: { about: userId, text: ctx.canary('runartifact') }, now: new Date().toISOString(),
    });
    return [canary(ctx, 'runartifact')];
  },
};

export const collabSeedClaimSeed: PrivacySeed = {
  id: 'host-collab-seed-claim',
  owner: 'host',
  covers: ['collab:seedclaim'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    if (!(await claimCollabSeed(tenantId, ctx.probe('collab:seedclaim'), userId))) throw new Error('seed claim lost');
    return [subjectEvidence(ctx, 'collab:seedclaim')];
  },
};
