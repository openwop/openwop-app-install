/**
 * Email Marketing feature (ADR 0019) — the ENGAGE leg. Templates + campaigns over
 * CRM contacts (audience resolved live), consent-gated marketing sends through a
 * stub provider, plus a `ctx.features.email` read surface (ADR 0014) +
 * `feature.email.{nodes,agents}`, all behind the same `email` toggle, and six
 * unauthenticated PUBLIC endpoints (unsubscribe / preferences / pixel / click /
 * bounce webhooks — see routes.ts). Off by default. `consent` is RECOMMENDED,
 * not required: with it off the marketing consent gate is permissive (EM-20).
 */

import { startScheduledSendSweep } from './scheduledSendSweep.js';
import { startUnconfirmedSendSweep } from './unconfirmedSendSweep.js';
import type { BackendFeature } from '../types.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportEmailData } from './exportData.js';
import { registerEmailRoutes } from './routes.js';
import { registerScheduledSendCalendar } from './calendarSource.js';
import { registerEmailEgressGuard } from './egressGuard.js';
import { registerEmailUnsubscribeMinter } from './marketingUnsubscribeMinter.js';
import { registerChainEmailSenderLookup } from '../../host/chainEmailPolicy.js';
import { listVerifiedSenders } from './emailService.js';
import { registerEmailFormsConsentSink } from './formsConsentSink.js';
import { registerEmailAgentTools } from './agentTools.js';
import { buildEmailSurface } from './surface.js';
import { registerEmailSendApprovalGate } from './sendApproval.js';
import { setTransactionalEmailTransport } from '../../host/transactionalEmail.js';
import { brokeredTransactionalEmailReady, sendBrokeredTransactionalEmail } from './brokeredProvider.js';
import { registerEmailPlaybookContent } from './playbookContent.js';
import { emailDemo } from './demoSeeders.js';
import { registerEmailClientSetupCheck } from './clientSetupCheck.js';
import { registerEmailExperimentSurface } from './experimentSurface.js';
import { registerEmailCommentTarget } from './commentTarget.js';

export const emailFeature: BackendFeature = {
  id: 'email',
  demo: emailDemo, // ADR 1241 S4 — this feature's example-data seeders
  registerRoutes: (deps) => {
    registerFeatureDataExporter('email', exportEmailData); // ADR 1227 P5
    registerEmailPlaybookContent(); // ADR 0959 D5 — this feature owns its playbook content kind
    registerEmailRoutes(deps);
    registerScheduledSendCalendar(); // ADR-1302 P1 — scheduled sends on the campaign calendar
    // ADR 1278 (PLT-01) — this feature's area of the client guided setup.
    registerEmailClientSetupCheck();
    registerEmailCommentTarget(); // ADR-1307 D1 — comments on a template
    registerEmailExperimentSurface(); // ADR 0955 D9 — the `email.campaign` experiment adapter
    // ADR 1257 D4 — the minute sweep that sends scheduled campaigns. Started for
    // every boot; each run re-checks the toggle per workspace.
    startScheduledSendSweep();
    // ADR 1266 D5 — the minute sweep that settles, retries once, or holds an email
    // whose provider did not answer in time. Toggle-independent: it only ever narrows.
    startUnconfirmedSendSweep();
    // ADR 0655 D1 — arm the recipient egress guard on the host seam. Toggle-
    // independent: a refusal floor for every lane, not a feature capability.
    registerEmailEgressGuard();
    // The opt-out link of every marketing send that is not a broadcast (ADR 0848
    // D7). Toggle-independent: without it the adapter refuses marketing mail.
    registerEmailUnsubscribeMinter();
    // ADR 0895 D1 — the chain lane's `from` binds to these senders. Toggle-independent
    // for the same reason: a configured sender is an operator statement.
    registerChainEmailSenderLookup(listVerifiedSenders);
    registerEmailFormsConsentSink(); // ADR 0338 §D2 — the `email-consent` forms sink (email → forms)
    // CFP-1 — the copywriter agent's REAL chat tools (get-campaign / save-draft),
    // gated like the routes; replaces the node-typeId allowlist the loop dropped.
    registerEmailAgentTools();
    // ADR 0905 D3 — the `email-campaign-send` decide handler on the core approvals hook
    // (the inbox claim/reject path dispatches here). Direction: feature → core only.
    registerEmailSendApprovalGate();
    // ADR 0905 D6 — the transactional transport, owned here (it was wired from
    // commerce, a cross-feature import). Toggle-independent like the egress guard:
    // transactional mail is not a marketing capability. It rides the ADR 0193
    // brokered spine (the acting human's Connection + the org's sender address +
    // the ONE sent-ledger); no context / connection / sender ⇒ `false`, the seam's
    // documented honest no-op. Tests may inject a mock (last writer wins).
    setTransactionalEmailTransport(async (email) => {
      if (!email.context) return false;
      return sendBrokeredTransactionalEmail({
        storage: deps.storage,
        tenantId: email.context.tenantId,
        orgId: email.context.orgId,
        actingUserId: email.context.actingUserId,
        to: email.to, subject: email.subject, text: email.text,
        ...(email.html !== undefined ? { html: email.html } : {}),
        ...(email.context.idempotencyKey ? { idempotencyKey: email.context.idempotencyKey } : {}),
        ...(email.fromName !== undefined ? { fromName: email.fromName } : {}),
        ...(email.replyTo !== undefined ? { replyTo: email.replyTo } : {}),
        ...(email.listUnsubscribe ? { listUnsubscribe: email.listUnsubscribe } : {}),
        ...(email.attachments ? { attachments: email.attachments } : {}),
      });
    }, (context) => brokeredTransactionalEmailReady(context));
  },
  // Face 2 (ADR 0014): `ctx.features.email` — a thin read surface (templates) that
  // backs the feature.email.nodes pack + the copywriter agent.
  // ADR 0848 D2 — `createDraftCampaign` WRITES a template + a campaign; its HTTP twin is
  // `workspace:write`, so the ADR 0832 floor holds a run to the same tier. The three
  // reads keep the default `workspace:read`. ADR 1347 D9 — `createDraftSmsTemplates`
  // writes templates the same way, so it takes the same tier; `checkSms` is a read.
  surface: { id: 'email', build: buildEmailSurface, orgPolicy: { methodScopes: { createDraftCampaign: 'workspace:write', createDraftSmsTemplates: 'workspace:write', submitForReview: 'workspace:write', schedule: 'workspace:write' } } },
  toggleDefault: {
    id: 'email',
    label: 'Email Marketing',
    description: 'Templated campaigns over CRM contacts, consent-gated marketing sends — product feature.',
    category: 'CRM',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'email',
  },
  // ADR 0905 D4 — a sub-toggle (ADR 0404 §P4), AND-gated with `email`. The review queue
  // is always available; this decides whether a campaign may be SENT without an
  // approval. Default OFF: turning it on silently would block every live sender's next
  // campaign. Same semantics as `cms-approval-gate`.
  extraToggleDefaults: [{
    id: 'email-approval-gate',
    label: 'Email send approval gate',
    description: 'Require an approval in the Approvals inbox before an email campaign is sent. Submitting a campaign for review always works; this toggle decides whether a campaign may be sent without one.',
    category: 'Marketing',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'email-approval-gate-v1',
  }, {
    // ADR 0955 D7 / ADR 0941 D5 — a sub-toggle of email (dotted id). A RESTRICTION: on refuses a
    // marketing broadcast from a domain without SPF and DMARC (`senderAuth.ts`).
    id: 'email.sender-auth',
    label: 'Require sender domain authentication',
    description: 'Refuse a marketing email campaign when the sending domain does not publish SPF and DMARC records. Mailbox providers reject or junk mail without them. (DKIM is checked by your email provider, not here.)',
    category: 'Marketing',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'email.sender-auth',
  }, {
    // ADR 0955 D7 (P4b) — a RESTRICTION: a new sender's marketing volume grows along a ramp
    // (`OPENWOP_EMAIL_WARMUP_RAMP`); over the day's ceiling a campaign continues tomorrow.
    id: 'email.warmup',
    label: 'Warm up new senders',
    description: 'Cap how many marketing emails a new sender sends each day, rising over its first weeks, so mailbox providers learn to trust the domain. Over the ceiling, a campaign continues the next day; nothing is dropped.',
    category: 'Marketing',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'email.warmup',
  }, {
    // ADR 1257 D2 (Campaign Studio LIF-02) — a CAPABILITY sub-toggle: on lets an approved
    // campaign be scheduled to send unattended. Default OFF; turning it on for a
    // production workspace needs the user's yes after seeing a sample email (rollout).
    id: 'email.scheduled-sends',
    label: 'Scheduled email sends',
    description: 'Let an approved email campaign be scheduled to send at a set time. The campaign must be approved, unchanged since, and test-sent by the person scheduling it. Sending stops and waits for a person if the email provider fails.',
    category: 'Marketing',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'email.scheduled-sends',
  }],
  requiredPacks: [
    'feature.email.nodes',
    'vendor.openwop-app.email.agents',
  ],
  // ADR 0194 — a hard dependency: campaigns resolve their audience live from CRM
  // contacts (`crmService`), so Email Marketing has no audience without CRM. The
  // disable-lock blocks turning `crm` off while `email` is enabled.
  // Core-shrink Wave 2 (ADR 1241 P5, W2d1; user decision Q15) — consent left core.
  // The egress guard, engagement, the forms sink and the routes import the consent store,
  // so every build that ships this feature must ship consent: without it the store
  // would compile unregistered, and it reads an unregistered toggle as OFF
  // (permissive). Build scope only: no disable-lock, no bundle pull-in.
  dependsOn: ['crm'],
  buildRequires: ['consent'],
  recommends: ['consent'], // ADR 0655 D9 (EM-20)
};
