/** ADR 1227 P1 — host stores keyed to the person: a SCIM sign-in deny, a DSAR
 *  request, an auto-apply grant and claim, a relay device's owner, its pending
 *  registration and an inbound claim, and an auto-join record. */
import { denyLinkedSubject, exportSubjectLinkDeny } from '../../src/host/auth/subjectLinkService.js';
import { claimSubmission, createApplyGrant } from '../../src/host/applyGrant.js';
import { recordRelayOwner } from '../../src/messaging/relayOwner.js';
import { recordRegistration } from '../../src/messaging/relayLifecycle.js';
import { claimRelayInbound } from '../../src/messaging/inboundClaims.js';
import { claimJoin } from '../../src/host/workspaceJoinLedger.js';
import { canary, expectStatus, subjectEvidence, type PrivacySeed } from './kit.js';
import { mintedProbe, quiet, sectionField } from './host-attribution.js';

export const subjectLinkDenySeed: PrivacySeed = {
  id: 'host-subject-link-deny',
  owner: 'host',
  covers: ['auth:subjectLinkDeny'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await quiet();
    await denyLinkedSubject(tenantId, userId);
    await quiet();
    // The row is {tenantId, externalId, deactivatedAt}: the time is the probe.
    const at = sectionField(await exportSubjectLinkDeny(tenantId, userId), 'subjectLinkDeny', 'deactivatedAt');
    return [mintedProbe('auth:subjectLinkDeny', at)];
  },
};

export const dsarRequestSeed: PrivacySeed = {
  id: 'host-dsar-request',
  owner: 'host',
  covers: ['dsar:request'],
  async run(ctx) {
    const { orgId, userId } = ctx.subject;
    // An erasure request logged by the admin (it arrived by email). Not an access
    // request: the test's own export answers the oldest open access request.
    const r = await ctx.admin.post<{ request: { id: string } }>(
      `/host/openwop-app/consent/orgs/${encodeURIComponent(orgId)}/dsar-requests`, { kind: 'erasure', subjectKey: userId },
    );
    expectStatus('log DSAR request', r, 201);
    const id = r.body?.request.id;
    if (!id) throw new Error('DSAR request: no id');
    return [mintedProbe('dsar:request', id)];
  },
};

export const applyGrantSeed: PrivacySeed = {
  id: 'host-apply-grant',
  owner: 'host',
  covers: ['job-search:apply-grant', 'job-search:submission-claim'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const g = await createApplyGrant({
      tenantId, orgId, subjectId: userId, grantedBy: userId, campaignId: ctx.canary('job-search:apply-grant'),
      maxSubmits: 5, maxPrepared: 2, ratePerHour: 2, origins: ['https://jobs.example.test'], resumePolicy: 'default',
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    if (!(await claimSubmission(tenantId, userId, ctx.probe('job-search:submission-claim'), g.grantId))) throw new Error('submission claim lost');
    return [canary(ctx, 'job-search:apply-grant'), subjectEvidence(ctx, 'job-search:submission-claim')];
  },
};

export const relaySeed: PrivacySeed = {
  id: 'host-relay',
  owner: 'host',
  covers: ['messaging:relay-owner', 'messaging:relay-activation', 'messaging:inbound-claim'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    // One activated device the subject owns, with a message from the subject as a
    // contact claimed on it, and a second device they registered and have not
    // activated.
    const relayId = ctx.probe('messaging:inbound-claim');
    await recordRelayOwner(relayId, tenantId, userId, undefined, ctx.canary('messaging:relay-owner'));
    if (!(await claimRelayInbound({ relayId, tenantId }, userId, 'wamid.prv5'))) throw new Error('inbound claim lost');
    // The registration export masks an account id that is not the key, so the
    // pending device's id is the probe.
    await recordRegistration({ relayId: ctx.probe('messaging:relay-activation'), tenantId, registeredBy: userId });
    return [canary(ctx, 'messaging:relay-owner'), subjectEvidence(ctx, 'messaging:relay-activation'), subjectEvidence(ctx, 'messaging:inbound-claim')];
  },
};

export const workspaceJoinSeed: PrivacySeed = {
  id: 'host-workspace-join',
  owner: 'host',
  covers: ['workspace-join:record'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    // The ledger records the org the auto-join targeted; the store does not
    // resolve it, so it carries the probe.
    if (!(await claimJoin({ subject: userId, workspaceId: tenantId, orgId: ctx.probe('workspace-join:record') }))) throw new Error('join claim lost');
    return [subjectEvidence(ctx, 'workspace-join:record')];
  },
};
