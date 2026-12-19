/**
 * Campaign autopilot node pack (ADR 0961).
 *
 * `preflight` asks ctx.features['campaign-autopilot'] for the checklist of the
 * campaign THIS run is tagged with. It takes no campaign input: the surface reads
 * the run's own tag, so a node cannot check (or be pointed at) another campaign.
 * A blocking item that is not ok suspends the run on a checklist card (a
 * `clarification` interrupt, ADR 0961 D7) that "Check again" resumes; it is never
 * a silent skip.
 */

function ensureAutopilot(ctx, ops = ['preflight', 'startStage']) {
  const s = ctx.features && ctx.features['campaign-autopilot'];
  if (!s || ops.some((op) => typeof s[op] !== 'function')) {
    throw Object.assign(new Error("host surface ctx.features['campaign-autopilot'] missing (campaign-autopilot toggle off?)"), {
      code: 'host_capability_missing', capability: 'features.campaign-autopilot',
    });
  }
  return s;
}

const ITEM_LABEL = {
  brief: 'Brief linked to this campaign',
  'brief-complete': 'Brief is complete',
  'brief-setup': 'Brand, persona and knowledge set up',
  'ad-account': "The client's ad account is connected",
  goal: 'Campaign goal set',
};

/** The ids of the blocking items that are not ok. */
function blockedOf(items) {
  return items.filter((i) => i && i.blocking && i.status !== 'ok');
}

/** A resume key that names WHAT is blocked, so a changed checklist always asks
 *  afresh, and an unchanged one alternates `k` / `k:again` (the executor seeds
 *  only the latest resolution, so the key that was just answered short-circuits
 *  and the other one suspends again). */
function blockKey(blocked) {
  return 'autopilot-preflight:' + blocked
    .map((i) => `${i.id}=${Array.isArray(i.missing) ? i.missing.join('|') : ''}`)
    .sort()
    .join(',');
}

function checklistCard(items, blocked) {
  const lines = blocked.map((i) => {
    const what = Array.isArray(i.missing) && i.missing.length ? ` (${i.missing.join(', ')})` : '';
    return `• ${ITEM_LABEL[i.id] || i.id}${what}`;
  });
  return {
    reason: 'clarification',
    // ADR 1013 D3 — the form has no inputs, so it resumes with `answers: []`.
    questions: [{ id: 'recheck', question: `This campaign is not ready for the autopilot yet. Fix the items below, then check again.\n${lines.join('\n')}` }],
    form: {
      catalogVersion: '0.9.1',
      surface: {
        title: 'Campaign autopilot: preflight',
        components: [
          { component: 'text', text: 'This campaign is not ready for the autopilot yet. Fix these, then check again:' },
          ...blocked.map((i) => ({ component: 'text', text: lines[blocked.indexOf(i)] })),
          { component: 'action.button', id: 'recheck', label: 'Check again', action: { target: 'resume' } },
        ],
      },
    },
  };
}

export async function preflight(ctx) {
  const s = ensureAutopilot(ctx);
  const out = await s.preflight({});
  const items = Array.isArray(out && out.items) ? out.items : [];
  if (out && out.ready === true) return { status: 'success', outputs: { ready: true, items } };
  const blocked = blockedOf(items);
  // A run with no human interrupt seam (a bare test harness) cannot wait: say so, typed.
  if (typeof ctx.suspend !== 'function') {
    return {
      status: 'failed',
      error: { code: 'preflight_blocked', message: `The campaign is not ready for the autopilot: ${blocked.map((i) => i.id).join(', ') || 'unknown'}.` },
    };
  }
  // ADR 0961 D7 — suspend on the checklist instead of failing; "Check again"
  // resumes, and the node re-reads the checklist on re-entry.
  const key = blockKey(blocked);
  const card = checklistCard(items, blocked);
  await ctx.suspend({ ...card, resumeKey: key });
  // Reached only on re-entry after `key` was answered while the SAME items are
  // still blocked: ask again under the alternate key.
  await ctx.suspend({ ...card, resumeKey: `${key}:again` });
  return { status: 'failed', error: { code: 'preflight_blocked', message: 'The preflight could not be re-asked.' } };
}

/**
 * Start a stage as its own campaign run (ADR 0961 D4) and complete with its run
 * id. A gated stage (the campaign spine waits on a kernel approval) cannot be a
 * nested sub-chain on this host: a suspended child is never resumed into its
 * parent. Role `side-effect`: a replay fork serves the recorded run id and
 * starts nothing; a retry resolves the same run (the id is derived).
 */
export async function startStage(ctx) {
  const i = ctx.inputs ?? {};
  const cfg = ctx.config ?? {};
  const stage = typeof cfg.stage === 'string' ? cfg.stage : '';
  const out = await ensureAutopilot(ctx).startStage({
    stage,
    ...(typeof i.provider === 'string' && i.provider ? { provider: i.provider } : {}),
    ...(typeof i.model === 'string' && i.model ? { model: i.model } : {}),
  });
  return { status: 'success', outputs: { stage: out.stage, runId: out.runId, workflowId: out.workflowId } };
}

// ── ADR 1154 D8 — the launch run: launch-check → launch-ads → mark-active ──

const BLOCKER_LABEL = {
  'campaign-closed': (b) => `the campaign is ${b.status}`,
  'channel-not-approved': (b) => `${b.channel} is ${b.state}`,
};

/** The typed refusal of a launch plan that is not ready, or null when it is. */
function notReady(plan) {
  if (plan && plan.ready === true) return null;
  const blockers = Array.isArray(plan && plan.blockers) ? plan.blockers : [];
  const why = blockers.map((b) => (BLOCKER_LABEL[b.reason] ? BLOCKER_LABEL[b.reason](b) : b.reason)).join('; ');
  return { status: 'failed', error: { code: 'launch_not_ready', message: `This campaign is not ready to launch: ${why || 'unknown'}.`, blockers } };
}

/** Read the launch plan and refuse, typed, while it is not ready (a draft was
 *  reopened or rejected after the click). Read-only. */
export async function launchCheck(ctx) {
  const plan = await ensureAutopilot(ctx, ['launchPlan']).launchPlan({});
  return notReady(plan) || { status: 'success', outputs: { plan } };
}

/**
 * Ask to turn on each of the campaign's paused platform campaigns. Every call
 * goes through ctx.ads.setDeliveryStatus with status `active`, which the host
 * gates as `ads.launch` (caps, then the spend approval). A pending approval
 * suspends the run on it; its decision resumes this node, which re-asks every
 * ad (one already on reads `unchanged`). Role `side-effect`: a replay serves
 * the recorded result and calls nothing.
 *
 * Honest outcomes: a writer that is not sandbox-verified (`unsupported`) or a
 * missing connection leaves the ad paused and says so (`notActivated`); a
 * refusal or a failure fails the step, so the campaign is not marked active. An
 * ad the host turned on and could not confirm paused again (`ad_may_be_running`:
 * the campaign was stopped meanwhile) is reported apart: it may be spending.
 */
export async function launchAds(ctx) {
  const plan = await ensureAutopilot(ctx, ['launchPlan']).launchPlan({});
  // Asked again here: the campaign can be closed, or a draft reopened, after the check.
  const refused = notReady(plan);
  if (refused) return refused;
  const ads = Array.isArray(plan && plan.ads) ? plan.ads : [];
  if (ads.length === 0) return { status: 'success', outputs: { activated: [], notActivated: [], total: 0 } };
  if (!ctx.ads || typeof ctx.ads.setDeliveryStatus !== 'function') {
    return { status: 'failed', error: { code: 'host_capability_missing', message: 'This host cannot change ad delivery (ctx.ads missing).' } };
  }
  const activated = [];
  const notActivated = [];
  const failed = [];
  let awaitApprovalId = null;
  for (const ad of ads) {
    let r;
    try {
      r = await ctx.ads.setDeliveryStatus({
        platform: ad.platform, adAccountId: ad.adAccountId, campaignId: ad.platformCampaignId,
        status: 'active', reason: { kind: 'launch', ...(typeof ctx.runId === 'string' ? { ref: ctx.runId } : {}) },
      });
    } catch (e) {
      // ctx.ads.setDeliveryStatus is gated on campaign-channels; off reads as a refusal.
      failed.push({ ...ad, error: e && e.code ? e.code : 'ads_unavailable' });
      continue;
    }
    if (r.outcome === 'updated' || r.outcome === 'unchanged') activated.push({ ...ad, outcome: r.outcome });
    else if (r.outcome === 'requires_approval') { awaitApprovalId = r.approvalId; break; }
    else if (r.outcome === 'unsupported' || r.outcome === 'no_connection') notActivated.push({ ...ad, reason: r.outcome === 'unsupported' ? (r.reason || 'unsupported') : 'no_connection' });
    else failed.push({ ...ad, error: r.error || r.outcome, ...(r.stopReason ? { stopReason: r.stopReason } : {}), ...(r.mayBeRunning || r.error === 'launch_outcome_unknown' ? { mayBeRunning: true } : {}) });
  }
  if (awaitApprovalId) {
    if (typeof ctx.suspend !== 'function') {
      return { status: 'failed', error: { code: 'spend_approval_pending', message: `Turning the ads on needs approval (${awaitApprovalId}). Approve it in the Approvals inbox, then launch again.` } };
    }
    // Outside any try: a catch would swallow the executor's suspend signal.
    await ctx.suspend({ kind: 'external-event', key: `approval:${awaitApprovalId}`, approvalId: awaitApprovalId });
    return { status: 'failed', error: { code: 'spend_approval_pending', message: `Ad launch approval ${awaitApprovalId} was not decided when this step resumed.` } };
  }
  if (failed.length > 0) {
    const stopped = failed.filter((f) => f.error === 'ad_may_be_running');
    const undecided = failed.filter((f) => f.mayBeRunning === true); // this launch, or an earlier try, got no clear answer
    const off = failed.filter((f) => f.error !== 'ad_may_be_running' && f.mayBeRunning !== true);
    const message = [
      ...(stopped.length > 0 ? [`The campaign was stopped during the launch, and ${stopped.length} of ${ads.length} ad campaigns may be running and spending. Check them on the platform: ${stopped.map((f) => `${f.platform} ${f.platformCampaignId} (${f.stopReason || 'campaign stopped'})`).join(', ')}.`] : []),
      ...(undecided.length > 0 ? [`The platform did not confirm ${undecided.length} of ${ads.length} ad campaigns, so they may be running and spending. Check them on the platform before launching again: ${undecided.map((f) => `${f.platform} ${f.platformCampaignId} (${f.error})`).join(', ')}.`] : []),
      ...(off.length > 0 ? [`${off.length} of ${ads.length} ad campaigns could not be turned on: ${off.map((f) => `${f.platform} ${f.platformCampaignId} (${f.error})`).join(', ')}.`] : []),
    ].join(' ');
    return { status: 'failed', error: { code: stopped.length + undecided.length > 0 ? 'ads_may_be_running' : 'ads_launch_failed', message, failed, activated, notActivated } };
  }
  return { status: 'success', outputs: { activated, notActivated, total: ads.length } };
}

const errCode = (e) => (e && typeof e.code === 'string' ? e.code : 'failed');
// The host always builds a feature's surface; a tenant with the feature off gets
// `host_capability_disabled` from every call (host/featureSurfaces.ts `gate`), so
// that refusal on the first read is "skip", like an absent surface.
const isDisabled = (e) => !!e && e.code === 'host_capability_disabled';
const turnedOff = () => ({ status: 'success', outputs: { skipped: true, reason: 'feature_disabled', submitted: [], unchanged: [], failed: [] } });
const errMessage = (e) => (e instanceof Error ? e.message : String(e));

/**
 * Submit each landing page the campaign's channel runs drafted for review. In the
 * CMS, approving a submitted page PUBLISHES it, so this is how launch publishes:
 * the run never publishes, a person approves. A page already in review or
 * published is left as it is. Skips cleanly when the CMS surface is absent.
 * Role `side-effect`: a replay serves the recorded result.
 */
export async function launchPages(ctx) {
  const cms = ctx.features && ctx.features.cms;
  if (!cms || typeof cms.listPagesCreatedBy !== 'function' || typeof cms.submitPage !== 'function') return turnedOff();
  const { orgId, runIds } = await ensureAutopilot(ctx, ['campaignRunIds']).campaignRunIds({});
  let pages;
  try {
    ({ pages } = await cms.listPagesCreatedBy({ orgId, runIds }));
  } catch (e) {
    if (isDisabled(e)) return turnedOff();
    throw e;
  }
  const submitted = [];
  const unchanged = [];
  const failed = [];
  for (const p of Array.isArray(pages) ? pages : []) {
    if (p.status !== 'draft') { unchanged.push({ pageId: p.pageId, title: p.title, status: p.status }); continue; }
    try {
      const r = await cms.submitPage({ orgId, pageId: p.pageId });
      if (r && r.submitted) submitted.push({ pageId: p.pageId, title: p.title, status: r.status });
      else failed.push({ pageId: p.pageId, title: p.title, error: (r && r.reason) || 'not_submitted' });
    } catch (e) {
      failed.push({ pageId: p.pageId, title: p.title, error: errCode(e), message: errMessage(e) });
    }
  }
  return { status: 'success', outputs: { submitted, unchanged, failed } };
}

/**
 * Submit each draft email campaign of the campaign for send review, marked
 * `sendOnApproval`: approving the review then sends it under the approver's own
 * connection. The run never sends. A campaign already in review, approved or sent
 * is left as it is; one that cannot be submitted (no sender address) is listed in
 * `failed` with the reason. Skips cleanly when Email is off.
 */
export async function launchEmails(ctx) {
  const email = ctx.features && ctx.features.email;
  if (!email || typeof email.listCampaignEmails !== 'function' || typeof email.submitForReview !== 'function') return turnedOff();
  const { orgId } = await ensureAutopilot(ctx, ['campaignRunIds']).campaignRunIds({});
  let campaigns;
  try {
    ({ campaigns } = await email.listCampaignEmails({ orgId }));
  } catch (e) {
    if (isDisabled(e)) return turnedOff();
    throw e;
  }
  const submitted = [];
  const unchanged = [];
  const failed = [];
  for (const c of Array.isArray(campaigns) ? campaigns : []) {
    if (c.status !== 'draft') { unchanged.push({ campaignId: c.campaignId, status: c.status }); continue; }
    try {
      const r = await email.submitForReview({ orgId, campaignId: c.campaignId, sendOnApproval: true });
      submitted.push({ campaignId: c.campaignId, approvalId: r.approvalId, status: r.status });
    } catch (e) {
      failed.push({ campaignId: c.campaignId, error: errCode(e), message: errMessage(e) });
    }
  }
  return { status: 'success', outputs: { submitted, unchanged, failed } };
}

/** Mark the run's campaign active (the surface allows only the launch run). */
export async function markActive(ctx) {
  const out = await ensureAutopilot(ctx, ['markLaunched']).markLaunched({});
  return { status: 'success', outputs: { status: out.status, changed: out.changed === true } };
}

/**
 * ADR 1246 D5/D8 — set (or move) the launch time of the run's campaign: a
 * one-shot job on the existing scheduler that starts the launch run then, as
 * the person who set it. Go Live's checks run when it is due. Inputs:
 * { launchAt } (ISO date-time), else config.launchAt.
 */
export async function scheduleLaunch(ctx) {
  const i = ctx.inputs ?? {};
  const cfg = ctx.config ?? {};
  const launchAt = typeof i.launchAt === 'string' && i.launchAt ? i.launchAt : (typeof cfg.launchAt === 'string' ? cfg.launchAt : '');
  const out = await ensureAutopilot(ctx, ['scheduleLaunch']).scheduleLaunch({ launchAt });
  return { status: 'success', outputs: { scheduled: out.scheduled } };
}

export const nodes = {
  'feature.campaign-autopilot.nodes.preflight': preflight,
  'feature.campaign-autopilot.nodes.start-stage': startStage,
  'feature.campaign-autopilot.nodes.launch-check': launchCheck,
  'feature.campaign-autopilot.nodes.launch-ads': launchAds,
  'feature.campaign-autopilot.nodes.launch-pages': launchPages,
  'feature.campaign-autopilot.nodes.launch-emails': launchEmails,
  'feature.campaign-autopilot.nodes.mark-active': markActive,
  'feature.campaign-autopilot.nodes.schedule-launch': scheduleLaunch,
};

export default nodes;
