/**
 * CFP-1 (CHAT-FIRST-PORT-AUDIT #1, port map E5) — the Email Copywriter's REAL
 * chat tools (the ADR 0308 deliverable-tool precedent, the ADR 0358 app-builder
 * `get-design`/`render` shape applied to email copywriting).
 *
 * The audit finding: the copywriter agent pack allowlisted node typeIds
 * (`openwop:feature.email.nodes.list-templates|render`) that NO host registrant
 * projects into the chat tool loop, so `filterTools` silently dropped them
 * (`agentDispatch.ts`) and the agent chatted on the generic baseline with zero
 * email tools — it could neither read existing drafts nor persist the copy it
 * wrote. These two tools make the exchange real, and are gated exactly like the
 * email HTTP routes (`routes.ts` `authz`: per-tenant `email` toggle → org RBAC):
 *
 *  - `openwop:email.get-campaign` — the model READS a DRAFT campaign (+ the
 *    template it references), or lists the org's drafts + templates, so it
 *    grounds in what exists before authoring (read-before-write). A read tool:
 *    it fails EMPTY without an acting user (tenant rows never leak to a system
 *    turn), and fails EMPTY (not error) on a missing id.
 *  - `openwop:email.save-draft` — the model PERSISTS the copy it drafted into a
 *    DRAFT template + DRAFT campaign through the owning `emailService`
 *    (`createTemplate`/`createCampaign`, both idempotent on deterministic ids),
 *    or updates the copy of an existing DRAFT campaign's template. It NEVER
 *    sends: `sendCampaign` (the consent-gated, suppression-checked fan-out)
 *    stays a deliberate human page action / the campaign-channels workflow path.
 *    A write tool: closed-world validation → typed `isError` the agent loop
 *    feeds back as its repair loop, never success-with-empty.
 *
 * Clean `openwop:email.*` ids (the documents/app-builder convention), NOT the
 * node-typeId-shaped ids the pack used to allowlist: the old ids never resolved,
 * so nothing depends on them, and the node-projection namespace stays
 * unambiguous.
 */
import { registerFeatureAgentTool } from '../../host/agentToolProvider.js';
import { checkTenantEntitlement } from '../../host/entitlementSeam.js';
import { resolveReadOrgScope, resolveActionOrgScope, toolEmpty, untrustedToolError } from '../../host/agentToolKit.js';
import { resolveToggle } from '../../host/featureToggles/service.js';
import type { BundleScope } from '../../host/inMemorySurfaces.js';
import { createHash } from 'node:crypto';
import {
  listTemplates, getTemplate, createTemplate, updateTemplate, templateVersionOf,
  listCampaigns, getCampaign, createCampaign, draftRowId,
  type EmailBodyFormat, type EmailTemplate, type Campaign,
} from './emailService.js';
import { CONTACT_STAGES, type ContactStage } from '../crm/contactsService.js';
import { submitForReview } from './sendApproval.js';
import { runOrgScopeSubject } from '../../host/accessControlService.js';
import { OpenwopError } from '../../types.js';
import { buildEmailSurface } from './surface.js';

export const EMAIL_GET_CAMPAIGN_TOOL_ID = 'openwop:email.get-campaign';
export const EMAIL_SAVE_DRAFT_TOOL_ID = 'openwop:email.save-draft';
export const EMAIL_SUBMIT_FOR_REVIEW_TOOL_ID = 'openwop:email.submit-for-review';
export const EMAIL_SCHEDULE_TOOL_ID = 'openwop:email.schedule';

type ToolResult = { content: string; isError?: boolean; hostMessage?: true };

/** Structured tool error — the agent loop surfaces `content` verbatim to the
 *  model, so the message must be actionable (what failed, what to do next). */
function toolError(error: string, message: string, extra?: Record<string, unknown>): ToolResult {
  return { content: JSON.stringify({ ...(extra ?? {}), error, message }), isError: true, hostMessage: true };
}

/** Per-call toggle honesty (ADR 0308 D2): per-tenant, dynamic, fail-closed —
 *  the same `email` toggle `authorizeOrgScope` enforces on the HTTP routes. */
async function emailEnabled(tenantId: string, actingUserId: string | undefined): Promise<boolean> {
  // ADR 0819 §1 opt-out — every caller goes on to `resolveOrgScope`, which applies the
  // plan itself and tells the model "not in this workspace's plan" rather than "off".
  const assignment = await resolveToggle('email', { tenantId, ...(actingUserId ? { userId: actingUserId } : {}) }).catch(() => null);
  return Boolean(assignment?.enabled);
}

/** The same org resolution + RBAC the email routes enforce via `authorizeOrgScope`
 *  (explicit `orgId`, else the workspace's sole org; several orgs ⇒ the model must
 *  name one). Mirrors the app-builder tool's `resolveOrgScope` (ADR 0358). */
async function resolveOrgScope(
  scope: BundleScope,
  orgIdInput: string | undefined,
  needed: 'workspace:read' | 'workspace:write',
): Promise<{ orgId: string; actingUserId: string } | ToolResult> {
  // ADR 0655 D7 (EMWF-9) — the SHARED toolkit (the predicate the routes use) instead of a
  // hand-rolled copy, plus the route's ADR 0419 entitlement gate: a narrowed plan 402s the
  // HTTP routes, so the copywriter agent must refuse too. Reads fail EMPTY, writes fail typed.
  try { await checkTenantEntitlement(scope.tenantId, 'email'); }
  catch { return needed === 'workspace:read' ? toolEmpty('Email is not included in this workspace\'s plan.') : toolError('not_entitled', 'Email is not included in this workspace\'s plan.'); }
  if (needed === 'workspace:read') {
    const r = await resolveReadOrgScope(scope, { featureId: 'email', featureLabel: 'Email' }, orgIdInput);
    if (r.kind === 'ok') return { orgId: r.orgId, actingUserId: scope.actingUserId! };
    if (r.kind === 'error') return r.result;
    return toolEmpty(r.note);
  }
  const r = await resolveActionOrgScope(scope, { featureId: 'email', featureLabel: 'Email' }, orgIdInput);
  if ('error' in r) return r.error;
  return { orgId: r.orgId, actingUserId: r.actingUserId };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const parseFormat = (v: unknown): EmailBodyFormat | undefined => (v === 'markdown' ? 'markdown' : v === 'text' ? 'text' : undefined);

/** Strip tenant-internal fields before the copy reaches the model. */
function projectTemplate(t: EmailTemplate): Record<string, unknown> {
  // AGT-07 — `version` is what save-draft must echo to change this copy (read before write).
  return { templateId: t.templateId, name: t.name, subject: t.subject, body: t.body, ...(t.format ? { format: t.format } : {}), version: templateVersionOf(t), updatedAt: t.updatedAt };
}
function projectCampaign(c: Campaign): Record<string, unknown> {
  return { campaignId: c.campaignId, templateId: c.templateId, status: c.status, audience: c.audience, updatedAt: c.updatedAt };
}

export function registerEmailAgentTools(): void {
  // ── The app-state read path: the model READS a draft (+ its template) or the
  //    org's drafts/templates before authoring (read-before-write). ──────────
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'read',
    def: {
      name: EMAIL_GET_CAMPAIGN_TOOL_ID,
      description:
        'Read an existing email DRAFT campaign and the template it references, so you can match house style and '
        + 'refine copy that already exists instead of blind-authoring. Pass `campaignId` for one campaign (returns '
        + '{ campaign, template }); omit it to list this org\'s draft campaigns + templates for grounding '
        + '(returns { campaigns, templates }). Read-only — it never sends and never edits.',
      inputSchema: {
        type: 'object',
        properties: {
          campaignId: { type: 'string', description: 'A specific draft campaign id (omit to list the org\'s drafts + templates).' },
          orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' },
        },
      },
    },
    async run(input, scope) {
      // Read tool: a disabled feature OR a system turn (no acting user) both fail
      // EMPTY, not typed — the model just sees no campaigns and the loop is not
      // derailed. The write path (save-draft) keeps the typed feature_disabled.
      if (!scope.actingUserId || !(await emailEnabled(scope.tenantId, scope.actingUserId))) {
        return { content: JSON.stringify({ campaigns: [], templates: [] }) };
      }
      const gate = await resolveOrgScope(scope, str(input.orgId), 'workspace:read');
      if ('content' in gate) return gate;
      const campaignId = str(input.campaignId);
      if (campaignId) {
        const campaign = await getCampaign(scope.tenantId, gate.orgId, campaignId);
        if (!campaign) return { content: JSON.stringify({ campaign: null, template: null }) };
        const template = await getTemplate(scope.tenantId, gate.orgId, campaign.templateId);
        return { content: JSON.stringify({ campaign: projectCampaign(campaign), template: template ? projectTemplate(template) : null }) };
      }
      const [campaigns, templates] = await Promise.all([
        listCampaigns(scope.tenantId, gate.orgId),
        listTemplates(scope.tenantId, gate.orgId),
      ]);
      return {
        content: JSON.stringify({
          campaigns: campaigns.filter((c) => c.status === 'draft').map(projectCampaign),
          templates: templates.map(projectTemplate),
        }),
      };
    },
  });

  // ── The deliverable path: validate → persist the copy as a DRAFT → return a
  //    real reference. NEVER sends (that is the consent-gated human/workflow
  //    path). ───────────────────────────────────────────────────────────────
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    outboundMessage: 'draft',
    def: {
      name: EMAIL_SAVE_DRAFT_TOOL_ID,
      description:
        'Persist the copy you drafted into a DRAFT email campaign the user can review and send. To CREATE a new '
        + 'draft, pass `subject` + `body` (+ optional `name`, `format` "markdown"|"text", and audience `stage`) — '
        + 'this writes a draft template + a draft campaign and returns { campaignId, templateId, created:true }. To '
        + 'UPDATE the copy of an existing draft, first read it with get-campaign, then pass its `campaignId` and the template '
        + '`version` you read as `templateVersion`: the save is refused if someone changed the draft since. Use '
        + '{{contact.name|email|company}} merge fields where personal. This NEVER sends — a human reviews and sends. '
        + 'On a validation error, fix the reported issues and call again.',
      inputSchema: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: 'The subject line (≤ ~60 chars; may use {{contact.*}} merge fields).' },
          body: { type: 'string', description: 'The email body copy (may use {{contact.*}} merge fields).' },
          name: { type: 'string', description: 'A human label for the campaign/template (new drafts only; defaults from the subject).' },
          format: { type: 'string', enum: ['text', 'markdown'], description: 'Body authoring mode (default text).' },
          stage: { type: 'string', enum: [...CONTACT_STAGES], description: 'Audience filter — the CRM contact stage this campaign targets (new drafts only).' },
          campaignId: { type: 'string', description: 'An existing DRAFT campaign to update the copy of (omit to create a new draft).' },
          templateVersion: { type: 'integer', minimum: 0, description: 'Required with `campaignId`: the template `version` get-campaign (or your last save-draft) returned. A save over a newer version is refused.' },
          orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' },
        },
        required: ['subject', 'body'],
      },
    },
    async run(input, scope) {
      if (!(await emailEnabled(scope.tenantId, scope.actingUserId))) {
        return toolError('feature_disabled', 'Email Marketing is not enabled for this workspace — tell the user you cannot save email drafts here.');
      }
      const gate = await resolveOrgScope(scope, str(input.orgId), 'workspace:write');
      if ('content' in gate) return gate;

      // Closed-world validation → typed defects the loop feeds back (never
      // success-with-empty).
      const defects: string[] = [];
      const subject = str(input.subject);
      const body = str(input.body);
      if (!subject) defects.push('`subject` is required and must be a non-empty string.');
      if (!body) defects.push('`body` is required and must be a non-empty string.');
      if (input.format !== undefined && parseFormat(input.format) === undefined) defects.push('`format` must be "text" or "markdown".');
      const stageRaw = str(input.stage);
      const stage: ContactStage | undefined = stageRaw && CONTACT_STAGES.includes(stageRaw as ContactStage) ? (stageRaw as ContactStage) : undefined;
      if (stageRaw && !stage) defects.push(`\`stage\` must be one of: ${CONTACT_STAGES.join(', ')}.`);
      if (defects.length || !subject || !body) {
        return toolError('validation_error', 'The draft was not saved — fix these and call save-draft again.', { defects });
      }
      const format = parseFormat(input.format);

      // UPDATE an existing draft's copy (draft-only — never rewrite a campaign
      // that is sending/sent: its recipients already saw the old copy).
      const campaignId = str(input.campaignId);
      if (campaignId) {
        const campaign = await getCampaign(scope.tenantId, gate.orgId, campaignId);
        if (!campaign) return untrustedToolError('not_found', 'That draft campaign (id below) was not found in this workspace.', campaignId);
        if (campaign.status !== 'draft') return untrustedToolError('campaign_not_draft', `That campaign (id below) is ${campaign.status}, not a draft — its copy can no longer be edited.`, campaignId);
        // AGT-07 — read before write, enforced: the copy is replaced only over the version the
        // agent read. A person's edit in between is a typed conflict the agent re-reads past,
        // never an overwrite. The write is the template's own CAS (`expectedVersion`).
        const expected = input.templateVersion;
        if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0) {
          return toolError('read_required', 'To update an existing draft, read it first with get-campaign and pass the template `version` it returned as `templateVersion`.', { field: 'templateVersion' });
        }
        // Post-merge review of #7134 — a rename does not bump the template version (ADR 0905
        // D1: the name is not delivered), so `templateVersion` cannot prove the agent read the
        // CURRENT name: a rename here could silently overwrite a person's newer rename. The
        // tool's contract already says `name` is for new drafts only, so a different name on
        // an update is refused, never written.
        const rename = str(input.name);
        if (rename) {
          const tplNow = await getTemplate(scope.tenantId, gate.orgId, campaign.templateId);
          if (tplNow && rename !== tplNow.name) {
            return toolError('validation_error', 'The draft was not saved — `name` can be set only when creating a new draft. Call save-draft again without `name`; the user can rename the campaign on the Email page.', { defects: ['`name` is for new drafts only; it cannot change an existing draft\'s name.'] });
          }
        }
        let updated: Awaited<ReturnType<typeof updateTemplate>>;
        try {
          updated = await updateTemplate(scope.tenantId, gate.orgId, campaign.templateId, { subject, body, ...(format ? { format } : {}) },
            { expectedVersion: expected, refuseIfSent: true, actor: scope.actingUserId ?? gate.actingUserId });
        } catch (err) {
          const reason = err instanceof OpenwopError ? (err.details as { reason?: unknown } | undefined)?.reason : undefined;
          if (reason === 'version_conflict') {
            return toolError('version_conflict', 'The draft changed after you read it. Call get-campaign again, apply your change to the current copy, and save with the new `templateVersion`.', { expectedVersion: expected });
          }
          if (reason === 'template_sent') {
            return untrustedToolError('template_sent', 'Sending has started for this template (id below), so its copy can no longer change. Create a new draft instead.', campaign.templateId);
          }
          // Post-merge review of #7134 — a typed defect the agent can fix, not a raw throw.
          if (reason === 'format_locked') {
            return toolError('validation_error', 'The draft was not saved — this template\'s format cannot change between SMS and email. Keep the current format, or create a new draft.', { defects: ['`format` cannot switch between SMS and email on an existing template.'] });
          }
          throw err;
        }
        if (!updated) return untrustedToolError('not_found', 'The template for that campaign (id below) is missing — cannot update its copy.', campaignId);
        return { content: JSON.stringify({ campaignId: campaign.campaignId, templateId: updated.templateId, templateVersion: templateVersionOf(updated), updated: true, note: 'Draft copy updated. Tell the user what changed and that they can review and send it.' }) };
      }

      // CREATE a new draft — one draft template + one draft campaign, through
      // the owning service (idempotent on deterministic ids so a loop retry
      // never mints duplicates).
      const name = str(input.name) ?? subject.slice(0, 60);
      const idem = createHash('sha256').update(`${gate.orgId}\u0000${subject}\u0000${body}`).digest('hex').slice(0, 12);
      const base = `${scope.runId ?? 'agent'}:${idem}`;
      const createdBy = scope.actingUserId ?? gate.actingUserId;
      // ADR 0848 D1/M8 — tenant-qualified ids; the legacy id only when this workspace owns it.
      // The `cmp:agent:` prefix is kept: the UI's agent-draft chip keys off it.
      const tplId = await draftRowId('template', scope.tenantId, gate.orgId, 'tpl:agent:', base);
      const cmpId = await draftRowId('campaign', scope.tenantId, gate.orgId, 'cmp:agent:', base);
      const tpl = await createTemplate({ tenantId: scope.tenantId, orgId: gate.orgId, name, subject, body, createdBy, templateId: tplId, ...(format ? { format } : {}) });
      const cmp = await createCampaign({ tenantId: scope.tenantId, orgId: gate.orgId, templateId: tpl.templateId, createdBy, campaignId: cmpId, ...(stage ? { stage } : {}) });
      return { content: JSON.stringify({ campaignId: cmp.campaignId, templateId: tpl.templateId, templateVersion: templateVersionOf(tpl), created: true, note: 'Draft campaign created (not sent). Tell the user the campaign name and that they can review and send it.' }) };
    },
  });

  // ── ADR 0905 D5 — submit a draft for SEND REVIEW. The agent may ask; it can never
  //    approve (the decision is a human's, in the Approvals inbox) or send (there is
  //    no send tool). Pack-allowlisted only (never the ADR 0315 default baseline). ──
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    outboundMessage: 'draft',
    def: {
      name: EMAIL_SUBMIT_FOR_REVIEW_TOOL_ID,
      description:
        'Submit a DRAFT email campaign for send review. Pass `campaignId` (from get-campaign or save-draft). It queues '
        + 'ONE approval in the Approvals inbox, pinned to the template version, sender and audience as they are now, '
        + 'and returns { campaignId, status:"in_review", approvalId, templateVersion }. A resubmit re-pins the open '
        + 'review. You can NOT approve or send — an admin or a configured approver decides in the inbox.',
      inputSchema: {
        type: 'object',
        properties: {
          campaignId: { type: 'string', description: 'The draft campaign to submit for review.' },
          orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' },
        },
        required: ['campaignId'],
      },
    },
    async run(input, scope) {
      if (!(await emailEnabled(scope.tenantId, scope.actingUserId))) {
        return toolError('feature_disabled', 'Email Marketing is not enabled for this workspace — tell the user you cannot submit campaigns for review here.');
      }
      const gate = await resolveOrgScope(scope, str(input.orgId), 'workspace:write');
      if ('content' in gate) return gate;
      const campaignId = str(input.campaignId);
      if (!campaignId) return toolError('validation_error', 'Pass the `campaignId` of the draft to submit.', { defects: ['`campaignId` is required.'] });
      try {
        const { campaign, approval } = await submitForReview(scope.tenantId, gate.orgId, campaignId, gate.actingUserId, gate.actingUserId ? undefined : runOrgScopeSubject(scope));
        return { content: JSON.stringify({ campaignId: campaign.campaignId, status: campaign.status, approvalId: approval.approvalId, templateVersion: campaign.review?.pin.templateVersion ?? null, note: 'Submitted for review (NOT approved, NOT sent). Tell the user an approver will decide it in the Approvals inbox.' }) };
      } catch (e) {
        if (e instanceof OpenwopError) return untrustedToolError(String(e.details?.reason ?? e.code), 'The tool refused this call; the reason it gave is below.', e.message);
        throw e;
      }
    },
  });

  // ── ADR 1257 (user decision 2026-12-20) — schedule an APPROVED campaign. The tool is
  //    the run surface's `schedule` method (`ctx.features.email.schedule`), so every
  //    guard of the Email page's schedule button applies: the sub-toggle, a live
  //    approval pin, the person's own recent test send, the 10-minute to 30-day window,
  //    sender + postal address. The scheduler is the acting person and nobody else
  //    (the sweep sends on their own connection); no person ⇒ `acting_user_required`.
  //    Org + RBAC is the route's predicate (`resolveActionOrgScope`, workspace:write).
  //    It is HELD for the person's approval card on every call in safe mode
  //    (`safeModeApproval`, grant bound to the exact arguments), and pack-allowlisted
  //    for the copywriter only — never the ADR 0315 default-on baseline. ──
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace',
    effect: 'write',
    outboundMessage: 'send',
    safeModeApproval: { reason: 'Scheduling a campaign sends real email later. The person confirms each schedule on the approval card.' },
    describeApproval: (input) => {
      const campaignId = str(input.campaignId) ?? '(no campaign named)';
      const local = input.kind === 'recipient-local';
      const when = local
        ? `on ${str(input.localDate) ?? '?'} at ${str(input.localTime) ?? '?'} in each recipient's own time zone`
        : `at ${str(input.at) ?? '?'} (one moment for everyone)`;
      return [
        `Schedule email campaign ${campaignId} to send ${when}.`,
        'It sends from your own email connection, to the audience the approval pinned. You can cancel it on the Email page until it starts.',
      ];
    },
    def: {
      name: EMAIL_SCHEDULE_TOOL_ID,
      description:
        'Schedule an APPROVED email campaign to send later. Pass `campaignId` and EITHER `at` (an ISO-8601 instant, '
        + 'kind "at", the default) OR kind "recipient-local" with `localDate` (YYYY-MM-DD) and `localTime` (HH:MM), '
        + 'sent at that wall time in each recipient\'s own time zone. The user confirms each call on an approval card '
        + 'before it runs. It returns { campaignId, schedule } (or `existing:true` when the same schedule is already '
        + 'set). It refuses, with a reason, when the campaign is not approved, the user has not sent themselves a test '
        + 'of it in the last 24 hours, the time is under 10 minutes or over 30 days away, or no recipient\'s time zone '
        + 'is known. You can NOT approve a campaign or send one now.',
      inputSchema: {
        type: 'object',
        properties: {
          campaignId: { type: 'string', description: 'The approved campaign to schedule.' },
          kind: { type: 'string', enum: ['at', 'recipient-local'], description: '"at" (default): one instant for everyone. "recipient-local": a wall time in each recipient\'s zone.' },
          at: { type: 'string', description: 'ISO-8601 instant with a zone or offset, for kind "at".' },
          localDate: { type: 'string', description: 'YYYY-MM-DD, for kind "recipient-local".' },
          localTime: { type: 'string', description: 'HH:MM (24-hour), for kind "recipient-local".' },
          orgId: { type: 'string', description: 'Organization id — only needed when the workspace has more than one organization.' },
        },
        required: ['campaignId'],
      },
    },
    async run(input, scope) {
      if (!(await emailEnabled(scope.tenantId, scope.actingUserId))) {
        return toolError('feature_disabled', 'Email Marketing is not enabled for this workspace — tell the user you cannot schedule campaigns here.');
      }
      const gate = await resolveOrgScope(scope, str(input.orgId), 'workspace:write');
      if ('content' in gate) return gate;
      const campaignId = str(input.campaignId);
      if (!campaignId) return toolError('validation_error', 'Pass the `campaignId` of the approved campaign to schedule.', { defects: ['`campaignId` is required.'] });
      const schedule = buildEmailSurface({ ...scope, actingUserId: gate.actingUserId }).schedule;
      if (!schedule) return toolError('tool_failed', 'Scheduling is not available on this host.');
      try {
        const out = await schedule({ orgId: gate.orgId, campaignId, kind: input.kind, at: input.at, localDate: input.localDate, localTime: input.localTime });
        return { content: JSON.stringify({ ...(typeof out === 'object' && out !== null ? out : {}), note: 'Scheduled (NOT sent yet). Tell the user when it will go out and that they can cancel it on the Email page until it starts.' }) };
      } catch (e) {
        if (e instanceof OpenwopError) return untrustedToolError(String(e.details?.reason ?? e.code), 'The tool refused this call; the reason it gave is below.', e.message);
        throw e;
      }
    },
  });
}
