/**
 * Email workflow surface (ADR 0014) — `ctx.features.email`, a thin adapter over
 * `emailService`. Reads (list/get/render) for the copywriter agent + render node.
 * The ONE write — `createDraftCampaign` (ADR 0162) — turns a Campaign Studio
 * email-sequence draft into real, sendable entities: one `draft` template + one
 * `draft` campaign PER email step (the Campaign model holds a single templateId, so
 * a step = a campaign — nothing is orphaned, every step is independently sendable).
 * Each campaign keeps what the draft planned for it (LIF-14: place, delay, the other
 * subject lines) as a record; nothing is scheduled.
 * It NEVER calls `sendCampaign`: the send (fan-out + provider dispatch, consent gate)
 * stays a deliberate human action. Tenant comes from the run scope (never args) — the
 * cross-tenant isolation guard; org is node-supplied (the service enforces the key).
 */

import type { BundleScope } from '../../host/inMemorySurfaces.js';
import { campaignForRun } from '../../host/campaignRefs.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { surfaceStr as str, surfaceOptStr as optStr, type FeatureSurface } from '../../host/featureSurfaces.js';
// ADR 0655 D4 (EMWF-4 — the ANLWF-2 class): a missing `orgId` is a typed refusal, never
// a coerced `''` that lists nobody's templates as success-with-empty.
import { requireString } from '../featureRoute.js';
import { listTemplates, getTemplate, getCampaign, renderTemplate, createTemplate, createCampaign, draftRowId, listSendsForMarketingCampaign, marketingCampaignStop } from './emailService.js';
import { submitForReview } from './sendApproval.js';
import { getSchedule, scheduleCampaign, summarize } from './scheduledSends.js';
import { sequenceStepOf } from './sequencePlan.js';
import { OpenwopError } from '../../types.js';
import type { CampaignStopReason } from '../../host/autonomyPolicy/enforce.js';
import { runOrgScopeSubject } from '../../host/accessControlService.js';
import { CONTACT_STAGES, type ContactStage } from '../crm/contactsService.js';
import { smsBodyProblem, smsSegments } from '../../host/smsText.js';

/** ADR 1347 D9 — at most this many texts per SMS draft (the channel's schema bound). */
const MAX_DRAFT_TEXTS = 3;

/** First non-empty string in a possibly-mixed array (subject-line variants). */
function firstStr(v: unknown): string {
  return Array.isArray(v) ? str(v.find((x) => typeof x === 'string' && x.length > 0)) : '';
}

const statusUnreadable = (campaignId: string): OpenwopError =>
  new OpenwopError('internal_error', 'These emails were published before, and the status of their campaign could not be read, so it is not known whether they can still be sent. Try again.', 503, { reason: 'campaign_status_unreadable', campaignId });

/** The stop on an email drafted earlier under this id, or null when there is none. Typed when
 *  it cannot be read: handing that email back would call a stopped one published. */
async function earlierDraftStop(tenantId: string, orgId: string, campaignId: string): Promise<CampaignStopReason | null> {
  const earlier = await getCampaign(tenantId, orgId, campaignId);
  const stop = earlier ? await marketingCampaignStop(earlier) : null;
  if (stop === 'campaign_status_unreadable') throw statusUnreadable(campaignId);
  return stop;
}

const INTERNAL = new Set(['tenantId', 'createdBy']);
function project(o: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (!INTERNAL.has(k)) out[k] = v;
  return out;
}

export function buildEmailSurface(scope: BundleScope): FeatureSurface {
  const tenantId = scope.tenantId;
  return {
    // Publish an email-sequence draft (ADR 0162): one draft template + one draft
    // campaign per email step. Idempotent — deterministic ids keyed on `idemBase`
    // (the publish node passes runId:nodeId), so a replay/fork reuses the existing
    // entities. Never sends. Returns the created ids for the agent to reference.
    createDraftCampaign: async (args) => {
      const orgId = requireString(args.orgId, 'orgId');
      const createdBy = scope.runId ?? 'workflow';
      const base = optStr(args.idemBase) ?? `${scope.runId ?? 'run'}`;
      const name = str(args.name) || 'Campaign email';
      const sourceBriefId = optStr(args.sourceBriefId); // ADR 0245 — provenance to the source MarketingCampaign brief
      // ADR 0941 P2 — the back-link comes from the RUN (its host-written tag), else
      // from the brief through the campaign owner; never from a free argument. A
      // campaign of another org does not link (the send is this org's).
      // A provenance read: a storage hiccup leaves the send unlinked, never fails the publish.
      let linkUnreadable = false;
      const mc = await campaignForRun((id) => hostExtStorage().getRun(id), tenantId, scope.runId, sourceBriefId).catch(() => { linkUnreadable = true; return null; });
      const marketingCampaignId = mc && mc.orgId === orgId ? mc.campaignId : undefined;
      const stageRaw = str(args.stage);
      const stage: ContactStage | undefined = CONTACT_STAGES.includes(stageRaw as ContactStage) ? (stageRaw as ContactStage) : undefined;
      const emails = Array.isArray(args.emails) ? (args.emails as Array<Record<string, unknown>>) : [];
      const templateIds: string[] = [];
      const campaignIds: string[] = [];
      for (let idx = 0; idx < emails.length; idx++) {
        const e = emails[idx] ?? {};
        const position = Number.isInteger(e.position) ? (e.position as number) : idx + 1;
        const subject = firstStr(e.subjectLines) || `${name} ${position}`;
        const body = str(e.body);
        // ADR 0848 D1 — tenant-qualified ids (the legacy id only when this workspace owns it).
        // The same sequence may have been published before for a campaign that was since
        // deleted: that email stays stopped (ADR 0942), so the campaign that replaced it gets
        // its own, under an id a replay finds again. Its own is looked for first, so removing
        // the stopped one does not make a second email for this campaign.
        let step = `${base}:email-${position}`;
        let campaignId = await draftRowId('campaign', tenantId, orgId, 'cmp:', step);
        if (marketingCampaignId) {
          const ownStep = `${base}:${marketingCampaignId}:email-${position}`;
          const ownId = await draftRowId('campaign', tenantId, orgId, 'cmp:', ownStep);
          if ((await getCampaign(tenantId, orgId, ownId)) || (await earlierDraftStop(tenantId, orgId, campaignId)) === 'campaign_deleted') {
            step = ownStep;
            campaignId = ownId;
          }
        } else if (linkUnreadable && (await getCampaign(tenantId, orgId, campaignId))) throw statusUnreadable(campaignId);
        const templateId = await draftRowId('template', tenantId, orgId, 'tpl:', step);
        const tpl = await createTemplate({ tenantId, orgId, name: `${name} · Email ${position}`, subject, body, createdBy, templateId });
        const cmp = await createCampaign({ tenantId, orgId, templateId: tpl.templateId, createdBy, campaignId, ...(stage ? { stage } : {}), ...(sourceBriefId ? { sourceBriefId } : {}), ...(marketingCampaignId ? { marketingCampaignId } : {}), sequence: sequenceStepOf(e, position, emails.length) });
        templateIds.push(tpl.templateId);
        campaignIds.push(cmp.campaignId);
      }
      return { campaignIds, templateIds, steps: templateIds.length };
    },

    // ADR 1347 D9 (GEN-02) — the ONE SMS rule set (host/smsText.ts) for the sms
    // channel's generate node: per text, why a marketing text is refused (or null) and
    // its nominal segment count. A read; nothing is stored.
    checkSms: async (args) => {
      const bodies = Array.isArray(args.bodies) ? (args.bodies as unknown[]).slice(0, MAX_DRAFT_TEXTS * 4) : [];
      return {
        results: bodies.map((b) => {
          const body = typeof b === 'string' ? b : '';
          const count = smsSegments(body);
          return { problem: smsBodyProblem(body), segments: count.kind === 'counted' ? count.segments : null };
        }),
      };
    },

    // ADR 1347 D9 (GEN-02) — the approved texts of an sms draft become SMS templates
    // (format `sms`), one per text. NEVER sends: a journey sends a template, through the
    // consent, quiet-hours and STOP checks of `campaign-journeys/smsSend.ts`.
    // `createTemplate` checks each body against `smsBodyProblem` again. Idempotent on
    // `idemBase` (the publish node passes node + brief + content), like the email
    // sequence's drafts.
    createDraftSmsTemplates: async (args) => {
      const orgId = requireString(args.orgId, 'orgId');
      const createdBy = scope.runId ?? 'workflow';
      const base = optStr(args.idemBase) ?? `${scope.runId ?? 'run'}`;
      const name = str(args.name) || 'Campaign text';
      const messages = Array.isArray(args.messages) ? (args.messages as Array<Record<string, unknown>>) : [];
      if (messages.length === 0 || messages.length > MAX_DRAFT_TEXTS) {
        throw new OpenwopError('validation_error', `An SMS draft holds 1 to ${MAX_DRAFT_TEXTS} texts.`, 400, { field: 'messages' });
      }
      const templateIds: string[] = [];
      for (let idx = 0; idx < messages.length; idx++) {
        const body = str(messages[idx]?.body);
        const templateId = await draftRowId('template', tenantId, orgId, 'tpl:', `${base}:sms-${idx + 1}`);
        const tpl = await createTemplate({ tenantId, orgId, name: `${name} · Text ${idx + 1}`, subject: '', body, format: 'sms', createdBy, templateId });
        templateIds.push(tpl.templateId);
      }
      return { templateIds, count: templateIds.length };
    },

    // ADR 0905 D5 — a run may SUBMIT a campaign for send review; it can never approve
    // or send (there is no send or approve method on this surface, by design). The
    // submit is idempotent: a resubmit while `in_review` repins the ONE open row, so a
    // `branch` fork that re-runs it converges; a `replay` fork serves the recorded
    // outcome (the node is classified `side-effect`).
    submitForReview: async (args) => {
      const orgId = requireString(args.orgId, 'orgId');
      const campaignId = requireString(args.campaignId, 'campaignId');
      // ADR 1154 D8 — `sendOnApproval` asks that approving the review also send it
      // (the campaign launch run). The approval is still a person's, under the same
      // gate; the run never sends.
      const sendOnApproval = args.sendOnApproval === true;
      const { campaign, approval } = await submitForReview(tenantId, orgId, campaignId, scope.actingUserId, scope.actingUserId ? undefined : runOrgScopeSubject(scope), { sendOnApproval });
      return { campaignId: campaign.campaignId, status: campaign.status, approvalId: approval.approvalId, templateVersion: campaign.review?.pin.templateVersion ?? null };
    },

    // ADR 1257 P3 — a run may SCHEDULE an approved campaign, with every guard of the
    // Email page's schedule button: the `email.scheduled-sends` sub-toggle, an approval
    // whose pin is still live, a test send of THAT pin by the run's person in the last
    // 24 hours, 10 minutes to 30 days ahead, a sender and the postal address (all in
    // `scheduleCampaign`, the one service the route calls too). Consent, suppression,
    // the warm-up cap and the provider stop apply when the sweep sends, as for the
    // button. The person is the run's `actingUserId` and nobody else: the sweep sends
    // on their own connection, so a run that acts for nobody (no person) is refused,
    // never given someone else's. Idempotent: the same person asking for the same time
    // again gets the schedule back, so a `branch` fork that re-runs the node converges;
    // a `replay` fork serves the recorded outcome (the node is `side-effect`).
    schedule: async (args) => {
      const orgId = requireString(args.orgId, 'orgId');
      const campaignId = requireString(args.campaignId, 'campaignId');
      const member = scope.actingUserId;
      if (!member) {
        throw new OpenwopError('forbidden', 'A scheduled send goes out through a person’s own email connection, and this run acts for nobody. Run it as a person, or schedule it on the Email page.', 403, { reason: 'acting_user_required', campaignId });
      }
      const request = { kind: args.kind, at: args.at, localDate: args.localDate, localTime: args.localTime };
      try {
        const row = await scheduleCampaign(tenantId, orgId, campaignId, member, request);
        return { campaignId, schedule: summarize(row) };
      } catch (err) {
        const reason = err instanceof OpenwopError ? (err.details as { reason?: string } | undefined)?.reason : undefined;
        if (reason !== 'already_scheduled') throw err;
        const cur = await getSchedule(tenantId, orgId, campaignId);
        const same = cur && cur.state === 'scheduled' && cur.scheduledBy === member && cur.kind === (request.kind ?? 'at')
          && (cur.kind === 'at' ? typeof request.at === 'string' && Date.parse(request.at) === Date.parse(cur.at) : cur.localDate === request.localDate && cur.localTime === request.localTime);
        if (!same) throw err;
        return { campaignId, schedule: summarize(cur), existing: true };
      }
    },

    // ADR 1154 D8 — the email campaigns of the run's MarketingCampaign in `orgId`
    // (ids and status only). The campaign comes from the run's tag, never an argument.
    // Named without "send": ADR 0905 D5 pins that this surface has no send-like method.
    listCampaignEmails: async (args) => {
      const orgId = requireString(args.orgId, 'orgId');
      const mc = await campaignForRun((id) => hostExtStorage().getRun(id), tenantId, scope.runId, undefined).catch(() => null);
      if (!mc || mc.orgId !== orgId) return { campaigns: [] };
      const rows = await listSendsForMarketingCampaign(tenantId, orgId, mc.campaignId, mc.briefId);
      return { campaigns: rows.map((c) => ({ campaignId: c.campaignId, status: c.status })) };
    },

    listTemplates: async (args) => {
      const tpls = await listTemplates(tenantId, requireString(args.orgId, 'orgId'));
      return { templates: tpls.map(project) };
    },
    getTemplate: async (args) => {
      const t = await getTemplate(tenantId, requireString(args.orgId, 'orgId'), requireString(args.templateId, 'templateId'));
      return { template: t ? project(t) : null };
    },
    render: async (args) => {
      const t = await getTemplate(tenantId, requireString(args.orgId, 'orgId'), requireString(args.templateId, 'templateId'));
      if (!t) return { rendered: null };
      const c = (args.contact ?? {}) as Record<string, unknown>;
      const rendered = renderTemplate(t, {
        ...(typeof c.name === 'string' ? { name: c.name } : {}),
        ...(typeof c.email === 'string' ? { email: c.email } : {}),
        ...(typeof c.company === 'string' ? { company: c.company } : {}),
      });
      return { rendered };
    },
  };
}
