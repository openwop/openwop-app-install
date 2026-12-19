/** ADR 1227 P1 — the campaign autonomy stores (ADR 0942/0950): a custom policy
 *  and a binding the subject saved, a daily-digest notice queued for them, and a
 *  veto they cast with a reason. */
import { savePolicy } from '../../src/host/autonomyPolicy/store.js';
import { emitAutonomyNotice } from '../../src/host/autonomyPolicy/notify.js';
import { castVeto, openVetoWindow } from '../../src/host/autonomyPolicy/veto.js';
import { canary, subjectEvidence, type PrivacySeed, type SeedContext, type Evidence } from './kit.js';
import type { NotifySpec } from '../../src/host/autonomyPolicy/types.js';

export const hostAutonomySeed: PrivacySeed = {
  id: 'host-autonomy',
  owner: 'host',
  covers: ['autonomy:policy', 'autonomy:binding', 'autonomy:digest-item'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    // The binding is keyed by its campaign (the probe); the policy version carries
    // the name the subject gave it (the probe). Both keep the row and tombstone
    // the actor on erasure.
    await savePolicy({
      tenantId, orgId, campaignId: ctx.probe('autonomy:binding'), actor: userId, expected: null,
      input: { kind: 'custom', name: ctx.probe('autonomy:policy'), rules: [{ actionClass: 'social.post', default: { outcome: 'auto' } }] },
    });
    // A queued daily-digest line addressed to the subject (deleted on erasure).
    const queued = await emitAutonomyNotice({
      tenantId, orgId, actionClass: 'social.post', summary: `Posted the launch teaser ${ctx.probe('autonomy:digest-item')}`,
      notify: { subjectRefs: [userId], channels: ['inbox'], digest: 'daily' },
    });
    if (queued !== 1) throw new Error(`seed autonomy digest: queued ${queued}`);
    return [
      subjectEvidence(ctx, 'autonomy:policy'),
      subjectEvidence(ctx, 'autonomy:binding'),
      subjectEvidence(ctx, 'autonomy:digest-item'),
    ];
  },
};

/** A veto window opened under `notify`, and a veto the subject cast with a reason. */
async function seedVeto(ctx: SeedContext, notify: NotifySpec): Promise<Evidence[]> {
  const { tenantId, orgId, userId } = ctx.subject;
  const campaignId = ctx.probe('veto-campaign');
  const { record } = await openVetoWindow({
    tenantId, orgId, campaignId, runId: ctx.probe('veto-run'), gateKey: 'g1', actionClass: 'social.post', ruleId: 'r1',
    notify, windowMs: 3_600_000,
  });
  const v = await castVeto({ tenantId, campaignId, vetoId: record.vetoId, by: userId, reason: `wrong audience ${ctx.canary('autonomy:veto')}` });
  if (!v.ok) throw new Error(`seed autonomy veto: ${v.reason}`);
  return [canary(ctx, 'autonomy:veto')];
}

/** A CLOSED window (the subject vetoed it) that names the subject in its notify
 *  spec as well as a role: the eraser scrubs both `vetoedBy` and the subject's
 *  `notify.subjectRefs` entry. */
export const hostAutonomyVetoSeed: PrivacySeed = {
  id: 'host-autonomy-veto',
  owner: 'host',
  covers: ['autonomy:veto'],
  // The frozen notify spec names the subject as well as a role: ADR 1227 P2 found
  // the eraser left `notify.subjectRefs` behind (step 5 residue, `[userId]`).
  run: (ctx) => seedVeto(ctx, { roleRefs: ['owner'], subjectRefs: [ctx.subject.userId], channels: ['inbox'], digest: 'immediate' }),
};

/** ADR 1227 P2 review — an OPEN window whose notify spec names ONLY the subject.
 *  Its eligibility (`mayVeto`) reads that list, so the eraser leaves it as it is
 *  until the window closes (the `D2_OPEN_VETO_WINDOWS` residue). The export must
 *  still show the person that the window names them: the probe is the window's
 *  id, which only `autonomyVetoWindowsNamed` returns for an open window. */
export const hostAutonomyVetoOpenSeed: PrivacySeed = {
  id: 'host-autonomy-veto-open',
  owner: 'host',
  covers: ['autonomy:veto'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const { record } = await openVetoWindow({
      tenantId, orgId, campaignId: ctx.probe('veto-open-campaign'), runId: ctx.probe('veto-open-run'), gateKey: 'g1',
      actionClass: 'social.post', ruleId: 'r1', notify: { subjectRefs: [userId], channels: ['inbox'], digest: 'immediate' }, windowMs: 3_600_000,
    });
    if (record.status !== 'open') throw new Error(`seed open veto window: status ${record.status}`);
    return [{ namespace: 'autonomy:veto', kind: 'subject', probe: record.vetoId }];
  },
};
