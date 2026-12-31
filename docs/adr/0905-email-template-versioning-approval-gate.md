# ADR 0905 — Email: versioned templates, a version-pinned send approval, transactional templates, subscription topics

**Status:** Accepted (2026-10-17); **P0–P2b implemented and deployed** (2026-10-19, see § Implementation record); P2c, P3, P4 and the 0922 follow-up **merged** (2026-10-25). P5 waits on Open decision 3. Architect-reviewed (§ Architect review).
**Date:** 2026-10-17
**Feature:** `email` (extends ADRs 0019, 0193, 0217, 0227, 0655, 0848, 0895). New toggle
`email-approval-gate` (P2).
**Origin:** MyndHyve port, capability 2 of 4 (gap analysis 2026-10-17: "Email: no versioning and no
approval before sending", `MYNDHYVE-OPENWOP-APP-GAP-ANALYSIS.md` row "Email"). MyndHyve read at
`7246fb1ce`.
**RFC verdict:** **host-extension — no RFC.** Templates, campaigns, approvals and the preference
centre are all under `/v1/host/openwop-app/*`. The approval rides the host's own `PendingApproval`
queue (ADR 0025 §4), not a wire interrupt; the run-time send path (`core.openwop.integration.email-send`,
ADR 0895) is untouched. No event type, capability or envelope is added.

## Context

### MyndHyve baseline (`7246fb1ce`)

- **Templates are transactional, not marketing.** There are **15** SendGrid dynamic template ids,
  not ~12, each from an env var (`functions/src/notifications/email.ts:210-226`): welcome,
  password_reset, email_verification, invitation, notification_digest, trial_ending,
  subscription_updated, payment_failed, workflow_completed, workflow_failed, share_notification,
  comment_mention, seller_payout_failed, approval_requested, approval_escalated. The setup doc
  lists only the first 12 (`docs/FIREBASE_FUNCTIONS_SETUP.md:104-115`). Subjects are built in code
  (`email.ts:403-425`); an unset id falls back to escaped inline HTML (`:390-391`).
- **Marketing list:** one "product updates" list (`SENDGRID_MARKETING_LIST_ID`, `config.ts:66-68`)
  synced from signup consent (`marketing.ts:68-225`).
- **ASM groups:** three env groups (marketing / newsletter / product) used only on *unsubscribe*
  (`unsubscribe.ts:187,215,338-353`); outgoing mail never sets `asm.group_id` (`email.ts:22-33`).
- **HMAC unsubscribe:** `base64url(JSON{email,userId,listId,createdAt,expiresAt}).base64url(HMAC)`,
  30-day expiry, email in the URL, unauthenticated callable (`unsubscribe.ts:43-163`;
  `functions/src/index.ts:3941-3961`).
- **Versioning / approval:** none. `campaignTemplateStore.ts` is a client-only Zustand store
  (`:105-150`).

**Warts — never inherit:** the code reads `UNSUBSCRIBE_SECRET` but the deployed secret is
`UNSUBSCRIBE_HMAC_SECRET` (`unsubscribe.ts:56` vs `runtimeSecrets.ts:30`); signature compared with
`!==` (`:119`); links die after 30 days; one unset group id disables all group suppression
(`:344-351`); "unsubscribe all" writes a global suppression that also blocks transactional mail
(`:296-299`); no `List-Unsubscribe` / RFC 8058; email address in the URL.

### openwop-app today (`4cdb132c3`)

| Concern | Owner | Finding |
|---|---|---|
| Template model | `features/email/emailService.ts:35-41` | `EmailTemplate {templateId,name,subject,body,format?,…}` — **no version**. `updateTemplate` is a whole-row CAS retry (`:270-279`). `deleteTemplate` ignores referencing campaigns (`:281-284`). |
| Campaign model | `emailService.ts:43-64` | `CampaignStatus = 'draft'|'sending'|'sent'`; `templateId` only — no version pin. |
| Send | `routes.ts:289-307` → `emailService.ts:522-541` | `workspace:write` only. `sendCampaignSerialized` **re-reads the live template per batch** (`:541`), so an edit during `sending` changes the rest of the send. Guards: resend 409 → console-stub 501 → no sender 501 → no link base 501; per recipient consent (`:654-660`) then `suppressionBlocksSend` (`:675`). |
| Rendering | `emailService.ts:234`; `engagementService.renderHtmlBody:367`; `safeMarkdown.ts` | `{{contact.name|email|company}}` only; escape-first text or safe Markdown. No MJML/Handlebars. |
| Adapter | `host/emailAdapter.ts:73-149,195-232` | SendGrid / Postmark / SMTP. No dynamic template id, no ASM group. RFC 8058 one-click headers already emitted (`listUnsubscribeHeaders` `:109-121`). |
| Unsubscribe | `engagementService.ts:60-111,196-209`; `routes.ts:426-597` | **Opaque `tok:<uuid>` rows**, never expire, revocable, no PII in the URL; widen-only-while-fresh (ADR 0655 D3). Stronger than MyndHyve's HMAC. |
| Consent / suppression | `consent/consentService.ts:37-41`; `crm/suppressionService.ts:23,155` | per-channel `marketing.email`; tenant-wide suppression. **No topic/list granularity.** |
| Transactional mail | `orgs/inviteDelivery.ts:75-79`; `host/emailApprovalDelivery.ts`; `crm/signService.ts:288,300`; `crm/bookingService.ts:364,506`; `commerce` (`features/commerce/transactionalEmail.ts` `sendTransactionalEmail` seam, transport set in `commerce/feature.ts:82` to `email/brokeredProvider.ts:114` `sendBrokeredTransactionalEmail`, idempotent via the email sent-ledger); `billing/funnelWeeklySummary.ts` | Each sender hard-codes **English-only** subject/body strings. Commerce alone has a send **seam** (pluggable transport); nobody has a template registry, locale, or operator override. Password reset / verification belong to Firebase (ADR 0026). |
| Packs / surface | `email/feature.ts:41-58`; `email/surface.ts:40-75` | toggle `email` (OFF, tenant, depends `crm`). `feature.email.nodes@1.2.1` (`get-template`, `list-templates`, `render`); copywriter agent; `ctx.features.email.createDraftCampaign` (`workspace:write`) — **no send in ctx**. |

### The approval primitive to compose (single owner)

`host/approvalService.ts` `PendingApproval` is the one durable approval queue ("no new approval
store", ADR 0025 §4). Adding a kind = an `APPROVAL_KINDS` entry (`:40-66`) with a redactor (APPR-5
test) + a `KIND_DISPATCH` row (`host/approvalDecision.ts:324`, `satisfies Record<DecidableKind,…>`
so a missing row fails `tsc`) + a `create…Once` creator.

CMS is the reference consumer (`features/cms/contentApproval.ts`, ADRs 0066/0593/0859):
version on the subject (`Page.version`), version pinned on the row (`pageVersion`), one open row
per subject with **repin** on resubmit (`:447-460`), deterministic id
(`appr:cms:sha256([tenant,pageId,createdAt,reviewCycle])`, `:505-508`), CAS create
(`createContentApprovalOnce`), and on decide: re-read subject → `review_closed` 409 if gone → on
approve `stale_review` 409 if `live.version !== pinned` → self-approval refusal → CAS resolve →
`transitionPage(…, {expectedVersion})` with `reopenApproval` compensation. The `cms-approval-gate`
toggle only decides whether a direct publish may **bypass** review.

The existing `campaign-spend` kind is a different act (ads spend; audits as
`campaign.ads.spend-*`, `approvalDecision.ts:581-588`) and must not be reused (ADR 0554 note).

### Boundaries audit

- **Template store owner:** `emailService` (`DurableCollection` rows). Versions are a sibling
  collection in the same service, not a new package.
- **Approval owner:** core approvals queue; `email` owns only its kind's handler.
- **Egress owner:** `email/egressGuard.ts` + ADR 0655 — sends still exit only there.
- **Transactional templates:** the seam already exists in the wrong place —
  `features/commerce/transactionalEmail.ts` (`sendTransactionalEmail` + `setTransactionalEmailTransport`).
  D6 **hoists that seam** to `host/transactionalEmail.ts` (one owner) rather than writing a second
  one, because the senders live in `orgs`, `crm`, `commerce`, `billing` and `host/`. The transport
  stays the brokered spine (`sendBrokeredTransactionalEmail`, `email/brokeredProvider.ts:114`) with
  its sent-ledger idempotency keys; `commerce/feature.ts:19` already imports it, so the transport
  registration moves to `email`'s feature boot and the seam's no-transport answer stays the
  documented honest no-op.
- **Route collision:** new routes under the existing `${ORG}` email router
  (`…/templates/:id/versions`, `…/campaigns/:id/submit-review`, `…/campaigns/:id/withdraw-review`,
  `…/topics`); `git grep` for each → none.

## Decision

**D1 — Immutable template versions.** `EmailTemplate` gains `version: number` and
`contentHash` (sha256 of `subject`, `body`, `format`). Every successful update writes an immutable
`email:template-version` row `{templateId, version, subject, body, format, contentHash, createdBy,
createdAt}` and bumps `version` under an **expected-version CAS** (`If-Match`-style `expectedVersion`
on `PATCH`; mismatch ⇒ 409 `version_conflict`, the CMS shape). Routes: list versions, get one,
restore (= a new version copying an old one). Delete becomes **refused (409 `template_in_use`)**
while any non-`sent` campaign references the template; versions of a deleted template are kept
while a `sent` campaign references them (audit: what was sent).

**D2 — A campaign pins what it sends, gate or no gate.** At send start, `sendCampaign` resolves
the template version once and stamps `campaign.sendPin = {templateVersion, contentHash}` in the
same CAS that moves `draft → sending`; every batch renders from that **version row**, never the
live template. This fixes the mid-send-edit defect independently of approval and makes ADR 0193's
"approved bytes = sent bytes" rule structural.

**D3 — The `email-campaign-send` approval kind.** Campaign statuses become
`draft | in_review | approved | sending | sent` (+ `changes_requested` as a draft-with-reason).
- **Pin:** `{templateId, templateVersion, contentHash, senderAddress, audienceHash}` where
  `audienceHash` hashes the audience **definition** (`stage` / `segmentId` + segment definition
  version), not its membership. Membership is resolved at send, because consent and suppression
  must be evaluated at send time (ADR 0217/0655) — an approval can never widen who is mailable.
  The review card shows the estimated recipient count at submit, labelled as an estimate.
- **Queue:** `submit-review` creates the row via `createEmailSendApprovalOnce` (CAS, deterministic
  id `appr:email:sha256([tenant,campaignId,createdAt,reviewCycle])`); resubmit repins the open row.
  Any edit to the template, sender or audience while `in_review`/`approved` returns the campaign to
  `draft` and auto-resolves the row (`review_closed`) — the CMS lifecycle (ADR 0593).
- **Decide:** `KIND_DISPATCH['email-campaign-send']` — re-read the campaign and template; 409
  `review_closed` if no longer `in_review`; on approve 409 `stale_review` if the live pin differs;
  **self-approval refused** via CMS's delegation-aware, fail-closed `selfApprovalBlocked`
  (`contentApproval.ts:632-656`), **hoisted to `host/approvalSelfCheck.ts`** in P2 so both kinds call
  one helper (`email` cannot import `cms`); CAS resolve;
  transition `in_review → approved` with `expectedVersion`, `reopenApproval` on failure.
  **Who may approve (architect E1, settled):** by default `host:members:manage` (admin/owner) —
  the CMS precedent (`contentApproval.ts:209`). For the agency → client case, an org setting
  `emailApprovers: {roleRefs[], groupRefs[]}` is stamped onto the row as the existing ADR 0075
  `approverRoleRefs` / `approverGroupRefs` (`approvalService.ts:430-433`) and checked with
  `isEligibleApprover` (`host/approverResolution.ts:175`). **No new scope:** a custom role may carry
  only RFC 0049 protocol scopes (`isProtocolScope`, `accessControlService.ts:217-226`, enforced at
  `routes/accessControl.ts:289`), so a mintable `host:email:approve` would break that invariant, and
  a new protocol scope would be a wire change. `approvals:respond` alone (every editor has it,
  `:241`) is not enough: an editor could approve a peer's send.
- **Send:** with the gate ON, `sendCampaign` (the service, not the route — so every caller is
  gated) refuses 409 `approval_required` unless the campaign is `approved` and its live pin equals
  the approved pin — **or** is `sending` with a `sendPin` equal to the approved pin (a resumed batch
  is a continuation, `emailService.ts:533-536`; refusing it would strand every in-flight send the
  moment the gate turns on); the send then stamps `sendPin` from the **approved** pin (D2). Resend of a
  `sent` campaign requires a fresh approval cycle.
  **Correction (2026-10-21, recovery):** the first send check alone does not
  authorize a retry against a different campaign row. Send admission re-reads and
  fences the original review snapshot, generation, template and audience before
  creating or adopting a pin. A withdrawn/invalidated/newer review or already
  completed generation refuses without modifying it. Continuations re-check their
  exact pin/generation, and completion cannot overwrite a newer generation/review
  or downgrade a peer's completed send. Campaign CAS is the admission boundary;
  separate template/settings writes and their invalidation are not one transaction.
  Storage-barrier witnesses are authored in `adr0905-p2-send-approval.test.ts`;
  executable validation remains pending the serialized recovery gate.
- **Notifications:** the existing approval notification path (`emailApprovalDelivery`,
  ADR 0010 emit seam) carries "approval requested" — MyndHyve's `approval_requested` /
  `approval_escalated` templates map here, not to new sends.

**D4 — Toggle `email-approval-gate`.** Same semantics as `cms-approval-gate`: the review queue is
always available; the toggle decides whether a direct send may **bypass** review. **Default OFF**
(bucket `tenant`, category `Marketing`, `dependsOn: ['email']`), because turning it on silently
would block every live sender's next campaign. The MyndHyve distribution manifest
(`distributions/myndhyve.json`) ships it ON. Whether the platform default should flip to ON is a
product call (Open decision 2).

**D5 — Agents draft and submit, never approve or send.** `ctx.features.email` gains
`submitForReview(campaignId)` (`workspace:write`); there is still **no** `send` in ctx. Node
`feature.email.nodes.submit-for-review` declared `role:"side-effect"` +
`capabilities:["side-effectful"]` with `SERVED-SET-BASELINE.json` regenerated — the ADR 0627 D1 guard
is the **classification**, not a role-`action` convention. A `mode:'replay'` fork serves the recorded
outcome; a `branch` fork re-runs live by design and is idempotent because resubmitting an
`in_review` campaign repins the one open row (D3). The copywriter agent's tool list gains it; its prompt states it cannot approve
(test-pinned). Approval stays human, in the Approvals inbox.

**D6 — Transactional templates as a host registry, not SendGrid dynamic templates.**
`host/transactionalEmail.ts` (the hoisted commerce seam): `registerTransactionalTemplate({kind,
render(locale, data) → {subject, text, html?}})` with the four product locales, `{{var}}` escaping by construction, and a
golden test per kind. Senders call `sendTransactional(kind, to, data, {locale})` through the
existing egress (`purpose:'transactional'`). Operator override: a white-label distribution may
register a replacement renderer per kind at build time (ADR 0366 load hooks); **no per-tenant
editing in v1** (transactional copy is product copy, and tenant-edited security mail is a phishing
vector). Brokered sends need an acting user's Connection (the existing spine); a sender with no
acting user and no Connection gets the seam's honest `no_transport` — stated, not hidden.
Migration of the existing hard-coded senders, one PR each:

| MyndHyve template | openwop-app owner | Action |
|---|---|---|
| password_reset, email_verification, welcome | Firebase Auth (ADR 0026) | none — not ours to send |
| invitation | `orgs/inviteDelivery.ts` | migrate to registry |
| approval_requested, approval_escalated | `host/emailApprovalDelivery.ts` | migrate to registry |
| share_notification, comment_mention, workflow_completed/failed, notification_digest | notifications email channel (ADR 0010; digests deferred, ROADMAP §0010) | register kinds; digest stays deferred |
| trial_ending, subscription_updated, payment_failed | `billing` (Stripe sends receipts/dunning today) | register kinds; send only where Stripe does not |
| seller_payout_failed | `commerce-connect` | register kind |
| (openwop-only) signature request/signed, booking confirmed/rescheduled/cancelled, order confirmation, funnel weekly summary | `crm/signService`, `crm/bookingService`, `commerce`, `billing/funnelWeeklySummary` | migrate to registry |

SendGrid dynamic templates are rejected: the content would live outside our versioning, locales
and tests; Postmark/SMTP would lose parity; and a template id in an env var is exactly the
MyndHyve drift (15 ids, docs list 12).

**D7 — Subscription topics (the ASM-group port), narrowing only.** An org defines topics
(`{topicId, name, description}`, max 20) — **opt-out lists only in v1**: no `default:'out'`
(opt-in) topics, which would be a second consent meaning the ADR does not need (architect E5). A campaign targets one topic
(optional; none = the org's general list). The preference centre (ADR 0227) lists topics; a
recipient's topic opt-out is a row keyed `(tenant, org, contactId, topicId)`. At send, topic
opt-out is checked **after** `marketing.email` consent and suppression and can only **exclude** —
it never widens consent (ADR 0655). The check is a narrowing argument **inside the consent seam**
(`consentService.isAllowed(…, {topicId})`), so there is still one evaluator ("no second evaluator",
`consentService.ts`), and the topic rows register a subject eraser (ADR 0464). "Unsubscribe from everything" stays the existing full
marketing opt-out and **never touches transactional mail** (MyndHyve wart fixed). Topics are
internal state, provider-agnostic; nothing is mirrored to SendGrid ASM.

**Correction (2026-10-21, recovery):** an unsubscribe may bypass the suppression
check for transactional mail only while the canonical suppression reason is
`unsubscribed`. Public opt-outs use fresh-read CAS and never downgrade a bounce,
complaint or manual hold; unreadable/malformed identity refuses. Topic writes use
consent's existing before/after erasure barrier. Merge provenance is non-identifying.
Preference tokens bind their topic org at mint; legacy unbound links keep channel
controls only. Reads/writes follow CRM's tenant-checked current survivor, with a
post-write owner check/retry so a concurrent merge cannot strand a refusal. The
new HTTP/storage-barrier and real-send witnesses in `adr0905-p4-topics.test.ts`
are authored; executable validation remains pending the serialized recovery gate.

**Correction (2026-12-22):** a topic opt-out is keyed by contact id, so deleting a contact and
importing the address again lost it. Deleting a contact, dropping one of its email addresses, or
moving it to another client now keeps its topic opt-outs under its lower-cased email address (`byAddress`: address, org, topic and date, no contact id), and a contact
that gains the address starts with them. A kept row goes when the person opts back into the topic,
is erased, or the topic is deleted. The evaluator is unchanged.

**Correction (2026-12-22): a stored `marketing: false` is not always an answer.** The consent
record fills in `marketing: false` when nobody sent it, so a STOPALL (`marketing.sms: false` only)
or an email opt-in looked like "no marketing". The record now says which it is
(`marketingAnswered`, also on each history entry). When a refusal is carried on (a contact merge)
or kept under an address (delete, address change, client move):

- A channel's own answer always decides for that channel.
- `marketing: false` that was sent refuses every channel without its own answer, also beside a yes
  to another channel. One that was only filled in refuses nothing and is not carried.
- A row written before the field is read from its history. A full unsubscribe, or `marketing`
  going from on to off by anything but a contact merge, is an answer. A history that holds only
  SMS, WhatsApp or form opt-in writes shows a default.
- When the history does not settle it: an explicit yes to a channel is never changed; the stored
  no stays on the row, and a merge carries it as `marketing: false`, so it keeps denying the
  channels nobody answered; no email stop is created from it.

**Correction (2026-12-22): a person's own yes ends the kept copy of their no.** A contact that says
no to client A, moves to B and comes back left a `contact-changed` row that stopped A for good,
while the preference page said "saved". The page now shows that channel as off, and turning it on
from a fresh link lifts the copy, for that link's client and channel only. A ticked form opt-in does
the same for the form's org and the address typed. A workflow, a teammate's edit, or a link that
is too old does not. A bounce, a complaint, a hold or the person's own unsubscribe row is never
lifted this way: turning the channel on is refused, and if it was already on the page says the
messages are still stopped instead of "saved".

**Correction (2026-12-23): a person's own yes is a record of its own.** A contact outside every
client that said no and was deleted leaves a workspace-wide copy of that no. A client the person did
say yes to must still reach them, and a contact's consent cannot prove that: it names neither the
address nor the client, so an email edit, a move or a merge would hand the yes to someone who never
gave it. So the yes is kept by itself, in `consent:client-channel` (`ownYes`):

- **What:** the sender, the channel, the normalized address or number, when and how. The sender is the
  client org, or the workspace for any other org's email. A text's sender is the org its number is
  bound to.
- **Written only as the person acts:** email on from a fresh preference link, a ticked optional form
  opt-in (for the address typed), or a START (that number, that sender). An edit, move, merge, import
  or workflow neither writes nor changes it.
- **What it does:** that sender, at that address, passes a workspace-wide *kept* no. It grants no
  consent. A real unsubscribe, bounce, complaint or hold always wins, and so does the sender's own row.
- **What ends it:** the person's later no to that sender (channel off on the page, an unsubscribe, a
  complaint, a STOP). A channel left off counts even if it already showed as off, and an unsubscribe
  counts for texts too. A workspace-wide one (unsubscribe from all, or everything off on the
  workspace's own link) ends every sender's, on every channel. The kept no comes from a contact of
  the workspace itself, so a sender that is no client needs a yes said after it.
- **Who lifts the workspace-wide copy:** only a fresh preference link, and only when its sender is no
  client and the contact is with none. A form never does, because nobody checks who typed the
  address. A preference link proves no phone number, so it lifts no SMS copy; START does, for its
  own sender.
- **No migration.** A yes from before this has no record, so the kept no blocks until they say it again.
- An erasure removes the record and an access export shows it.

**Correction (2026-12-23): an old link speaks for its own sender.** After a contact moves from client
A to B, A's preference link still opened and wrote the contact's consent, which is B's by then. A link
whose org is not the client that now has the contact changes only its own sender's row for the
address, and only the channels changed on the page (all of them when everything is off). That
includes a link of a client since deleted, or of an org that never was one: email from there is the
workspace's, so its no is a workspace-wide kept one, which a client with the person's own yes passes.
Push shows as off. A link from before links named an org is unchanged, and so is one-click
unsubscribe: when its client no longer holds the contact it stops every sender (ADR 1256 D7).

**D8 — Keep opaque unsubscribe tokens; do not port HMAC.** Existing `tok:<uuid>` rows are
revocable, carry no PII and never expire — strictly better than MyndHyve's 30-day HMAC with the
email in the URL. RFC 8058 headers already ship (ADR 0848).

**D9 — The platform "product updates" list composes, it is not a feature.** The platform
operator's own marketing list = the system-site tenant's CRM + an email campaign + a topic, fed by
signup consent. No code beyond a signup-consent → contact hook, and only if David wants a platform
list (Open decision 3).

### Rejected

- **Approve the template instead of the campaign.** A template is reusable; the act being approved
  is "send *this* content from *this* sender to *this* audience". The template version is part of
  the pin, not the subject.
- **Pin audience membership.** Would require approving a recipient list that consent/suppression
  must then override anyway, and would store a PII snapshot per approval.
- **A new `email-approvals` store or a workflow-interrupt approval.** Forks the one queue; the
  campaign send is a host route, not a run.
- **Reuse `campaign-spend`.** Different act, different audit (ADR 0554).

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature-package | All in `features/email/` except two hoists to `host/` — `transactionalEmail.ts` (from `features/commerce/`, D6) and `approvalSelfCheck.ts` (from `features/cms/`, D3) — and the approval kind registration in `host/approvalService.ts` / `approvalDecision.ts` (the documented extension point). |
| 2 | Toggle + admin UI | New `email-approval-gate` (OFF, `tenant`, `Marketing`, `dependsOn: email`), managed in `FeatureTogglePanel`. `email` toggle unchanged. |
| 3 | Workflow surface | `ctx.features.email.submitForReview`; read `getTemplate` gains `version`. No send. |
| 4 | Node pack | `feature.email.nodes` 1.3.0: `submit-for-review` (`side-effect` + `side-effectful`, served-set baseline regenerated); `get-template` returns `version`. Not a gate node, so not in `APPROVAL_GATE_TYPE_IDS`. |
| 5 | AI chat + envelopes | No envelope. Copywriter agent gains the `submit-for-review` tool (pack-allowlisted). |
| 6 | Agent pack | `vendor.openwop-app.email.agents` 1.1.0: tool added; "you cannot approve or send" in the prompt, test-pinned. |
| 7 | Public surface | Preference centre `/public-email/p/:token` lists topics (existing public route; token-scoped, uniform 404). |
| 8 | RBAC | Templates/campaigns `workspace:write`; approve = `host:members:manage`, or an org-configured approver role/group via ADR 0075 refs + `isEligibleApprover`; no new scope; self-approval refused; tenant+org IDOR on decide (the CMS order). |
| 9 | Replay / fork | No run-time send changes. `submit-for-review` is classified `side-effect` (replay forks serve the recorded outcome; branch forks repin the one open row). Approval rows are host state, not run state. |
| 10 | Frontend | Template editor: version history + diff + restore; campaign: status chip (draft/in review/approved/sent), "Submit for review", pinned-preview banner; Approvals inbox card renders the **pinned version** (approve what you see). Preference centre topics. 4-locale strings. |

## Implementation plan — one mergeable PR per phase

Each phase is an independently mergeable PR off `origin/main`, gated by `npm run ci`, citing
`ADR 0905 P<k>` in its commits, and adding a row to an implementation record in this ADR when it
lands. **Track 1 needs no new spend, vendor account or credential and is ordered first so it ships
regardless; Track 2 phases wait on the named Open decision.** Phases within one ADR that touch
the same large file (noted) merge serially, not in parallel. A pack version bump in any phase
needs the registry republish that `check-pack-version-bump` names.

All phases are Track 1 — **no new spend, vendor account or credential.** Open decisions 1–3 are
product-scope choices that change defaults, not whether a phase can merge; decision 4 (MyndHyve's
SendGrid key) is an operator config step after P3, not a code dependency.

**P0 — send pin + delete guard.** (S, 1–2 d) · David: no.
- Owns: `features/email/emailService.ts` (`sendPin` stamped in the `draft → sending` CAS; batches render
  from it; `deleteTemplate` 409 `template_in_use`).
- Tests: `test/email-send-pin.test.ts` (red first: edit mid-send ⇒ later batches unchanged);
  `test/email-template-delete-guard.test.ts` (route-level).

**P1 — template versions.** (M, 3 d) · David: no.
- Owns: `features/email/emailService.ts` (version rows `email:template-version`, expected-version
  CAS, restore); `features/email/routes.ts` (`…/templates/:id/versions[/:v]`, `…/restore`);
  `features/email/surface.ts` (`getTemplate` returns `version`); FE `emailClient.ts`,
  `EmailTemplateDetailPage.tsx`, `EmailTemplateViews.tsx`, `i18n/*` (history, diff, restore).
- Tests: `test/email-template-versions.test.ts` (concurrent edit ⇒ one 409; restore = new version;
  P0 pin now reads version rows); FE `__tests__/templateHistory.test.tsx`; erasure of version rows
  covered by the existing email erasure test.

**P2a — shared approval self-check hoist.** (S, 1 d) · David: no.
- Owns: new `host/approvalSelfCheck.ts` (moved `selfApprovalBlocked` + refusal form);
  `features/cms/contentApproval.ts` (imports it). Pure refactor, no behaviour change.
- Tests: existing CMS approval suite green; `test/approval-self-check.test.ts` (delegation-aware,
  fail-closed) moved with it.

**P2b — `email-campaign-send` approval kind + `email-approval-gate` toggle.** (M–L, 5–6 d) · David: no
(default OFF; the default question is Open decision 2).
- Owns: `host/approvalService.ts` (kind + redactor + `createEmailSendApprovalOnce`);
  `host/approvalDecision.ts` (`KIND_DISPATCH` row); new `features/email/sendApproval.ts`
  (queue/repin/decide/review-closed, ADR 0075 org approver refs); `features/email/emailService.ts`
  (statuses, the gate in `sendCampaign`, `sending` continuation); `features/email/routes.ts`
  (`submit-review`, `withdraw-review`, org approver settings); `features/email/feature.ts`
  (toggle `email-approval-gate`, OFF, tenant, `dependsOn: email`). Serial after P2a.
- Tests: `test/email-send-approval.test.ts` — the CMS ladder (stale 409, closed 409, self-approval
  refused, CAS double-approve ⇒ one transition, approver-group member allowed / non-member refused);
  `test/email-send-approval-gate-route.test.ts` (gate ON ⇒ 409 from the route **and** from
  `sendCampaign` directly; resumed `sending` proceeds when the pin matches); APPR-5 redactor test;
  toggle catalog test.

**P2c — agent + node + FE review flow.** (M, 3 d) · David: no.
- Owns: `features/email/surface.ts` (`submitForReview`); `packs/feature.email.nodes` 1.3.0
  (`submit-for-review`, `role:"side-effect"` + `side-effectful`, schemas) + `SERVED-SET-BASELINE.json`
  + side-effect floor regen; `packs/vendor.openwop-app.email.agents` 1.1.0 (tool + "cannot approve
  or send", test-pinned); FE `EmailPage.tsx` (status chips, submit, pinned-preview banner), approvals
  inbox card renderer for the kind, `i18n/*`.
- Tests: replay-fork witness through the real executor (no second row); `pack-surface-arg-parity`,
  `promptCatalogParity` for the agent; FE `__tests__` for review flow + inbox card (renders the
  pinned version).

**P3 — transactional template registry.** (M, 4–5 d, one PR for the seam + one per sender) · David: no.
- Owns (seam PR): `host/transactionalEmail.ts` (hoisted from `features/commerce/transactionalEmail.ts`
  + `registerTransactionalTemplate`, 4 locales, escaping by construction); `features/commerce/*`
  imports updated; transport registration moved to `features/email/feature.ts`.
- Owns (sender PRs): `features/orgs/inviteDelivery.ts`; `host/emailApprovalDelivery.ts`;
  `features/crm/signService.ts`; `features/crm/bookingService.ts`; `features/commerce/*`;
  `features/billing/funnelWeeklySummary.ts`; each with its own kind + locale strings.
- Tests: `test/transactional-email-registry.test.ts` (4-locale goldens per kind; `\r\n` cannot reach
  a header; no-transport is the honest no-op); each sender's existing test re-pointed at the registry.

**P4 — subscription topics.** (M, 3 d) · David: no.
- Owns: `features/consent/consentService.ts` (`isAllowed(…, {topicId})` narrowing arm + topic
  rows + eraser); `features/email/emailService.ts` (campaign `topicId`); `features/email/routes.ts`
  (`…/topics` CRUD); preference centre `routes.ts:476-597` + `publicPageStrings.ts`; FE topics
  panel + `i18n/*`.
- Tests: `test/email-topics.test.ts` (opt-out excludes; topic cannot re-include a `marketing.email`
  opt-out; full opt-out never blocks transactional); erasure census includes topic rows.

**P5 — platform product-updates list.** (S, 1 d) · David: **yes** — Open decision 3 (product scope).

## Implementation record

Every PR lands red-first (its first commit is the failing test) and had an
`/architect` pass before coding.

| Phase | PR | Merge / state | Notes |
|---|---|---|---|
| P0 send pin + delete guard | #4918 | `9cfa71aa7` | pin carries the bytes; refused sends stay draft; legacy `sending` pinned on first continuation |
| P1 template versions | #4922 | `4eabb1395` | **Correction to D1:** a rename alone does NOT create a version (the name is not delivered content; a version would stale a review for nothing) |
| P2a self-check hoist | #4941 | `dc4ec1de2` | identity core in `host/approvalSelfCheck.ts`; CMS behaviour unchanged |
| P2b approval kind + gate | #4928 | `9e4220fe3` | **Correction to D3:** a `sending` campaign that holds this generation's pin always continues under the gate, including one started before the gate was turned on (E4, slightly wider than the ADR sentence). The gate read is an allowlisted `resolveToggle` (ADR 0819 §1: OFF loosens a restriction) |
| **Deployed** | — | `9e4220fe3` on rev `01015-cvf` (rollback `01014-g6j`) | 2026-10-19; `email-approval-gate` OFF (EM0905-1) |
| P2c review UI + agent/node lane | #4929 | `ab103128c` (2026-10-25) | `submit-for-review` node served on replay (real-executor witness); steward manifest + parity + safe-mode census updated |
| P4 topics | #4933 | `ab103128c` (2026-10-25) | **Correction to D7:** an `unsubscribed` suppression no longer blocks transactional mail (EMWF-18) — the D7 claim was not true in code before this |
| P3 seam | #4932 | `56059df8b` (2026-10-25) | registry in `host/transactionalEmail.ts`; transport registered by `email`; commerce → email import removed |
| P3 senders | #4942 commerce · #4972 invitations · #4973 approval notices · #4974 e-sign · #4975 booking | `a4798a3bd` · `fbff8f5ae` · `d6bd02482` · `89d56d3b1` · `0bbd6234d` (2026-10-25) | delivery unchanged per sender; e-sign legal notice stays verbatim English (counsel-owned). `billing/funnelWeeklySummary` and seller-payout-failed send no email on this host — nothing to migrate |
| Follow-up for ADR 0922 | #5020 | `3edb20098` (2026-10-25) | opt-in `refuseIfSent` → 409 `template_sent` (send hold CAS on the template row); approved sends re-check the approval's hash inside that CAS (409 `approval_stale`); `campaignsUsingTemplate()` |
| P5 platform list | — | not built | Open decision 3 |

**Not expressible in code:** "ON in the MyndHyve distribution" (D4). There is no
`distributions/myndhyve.json`, and distribution manifests carry no toggle status, so
this is an operator toggle flip (`docs/steward/TODO.md` EM0905-1).

## Tests

Per-phase tests are named in the implementation plan above. Every phase lands red-first:
the failing test is committed before the fix, so each PR shows the defect and its closure.

## Open decisions for David

1. **Product scope: who may approve.** Org admins only, or also client users named as
   approvers via the org's approver roles/groups (ADR 0075 refs) (the agency → client approval the YC demo needs)? The ADR plans both; David may
   cut the client role.
2. **Product scope: platform default for `email-approval-gate`.** OFF (no behaviour change for live
   senders; MyndHyve build ON) or ON everywhere.
3. **Product scope: a platform "product updates" list** (D9) — yes/no.
4. **Vendor account:** the MyndHyve SendGrid account's sender domain and key, if MyndHyve-branded
   sends should keep its sending reputation (credential only David holds).

## Architect review (2026-10-17)

`/architect`, Track A + Track B check. Independent adversarial review; findings verified in code and
**folded into the decisions above**.

| # | Sev | Dimension | Finding | Resolution |
|---|---|---|---|---|
| E1 | CRITICAL | AuthZ / wire | The first draft minted a `host:email:approve` scope onto custom roles. Custom roles carry **only** protocol scopes (`accessControlService.ts:217-226`, enforced `routes/accessControl.ts:289`); the only literal alternative — a new protocol scope — is a **wire change needing an RFC**. | D3: `host:members:manage` default + ADR 0075 approver refs (`approvalService.ts:430-433`, `isEligibleApprover`). No new scope, no RFC. |
| E2 | HIGH | Duplication | A transactional send seam already exists in `features/commerce/transactionalEmail.ts`. | D6 hoists it to `host/`; brokered transport + sent-ledger kept. |
| E3 | HIGH | Duplication | `selfApprovalBlocked` lives in `features/cms` (`contentApproval.ts:632-656`) and `email` cannot import it. | D3: hoist to `host/approvalSelfCheck.ts`; both kinds call it. |
| E4 | HIGH | Failure modes | "Refuse unless `approved`" would strand resumed `sending` batches (`emailService.ts:533-536`). | D3: `sending` with a matching `sendPin` proceeds; tested. |
| E5 | MEDIUM | Single evaluator | A separate topic store would be a second consent evaluator; `default:'out'` topics introduce opt-in semantics. | D7: opt-out topics only, evaluated inside `consentService.isAllowed`; eraser registered. |
| X2 | HIGH | Replay | "Fork-guarded per ADR 0627" misread the ADR: the guard is the `side-effect` classification, not role `action`. | D5: `side-effect` + `side-effectful`, served-set baseline regenerated. |
| E6 | MEDIUM | AuthZ | `approvals:respond` is checked only on open gates (`approvalDecision.ts:151-178`). | The kind handler does its own IDOR + scope check in CMS order (D3). |

**Boundaries:** one approval queue, one egress, one transactional seam, one consent evaluator.
**RFC (Track B):** confirmed host-extension **because** E1 was resolved without a protocol scope.
**Verdict:** Accepted as a plan.

## Recovery correction — send review identity and write ambiguity, 2026-10-21

The P2/P2c implementation originally compared the current send pin with the
approval row, but accepted no digest of the review the person actually saw.
A sender/audience repin could therefore change that row while retaining the
same template `contentHash`. It also reread the approval before its resolution
CAS, and an actorless workflow omitted its causing member from separation of
duties. These are corrections to D3/D5, within the existing host extension.

The approval now stores a separate `emailSend.reviewHash` over campaign/template
identity and version, template content hash, sender, audience definition hash,
subject, body and format. Approval requires that exact displayed digest in the
existing `expectedContentHash` request field; rejection remains possible without
it. Legacy rows require resubmission. Both the approval inbox and unified review
card show the same pinned content and echo this digest. Recipient count remains
an estimate; membership, consent and suppression still resolve at send time.

> **CORRECTED 2026-11-02 (NYI-EMAIL-1):** "both" was short one surface. `/inbox`
> (`NeedsYouInbox`) is a third deciding surface, and it showed neither the pinned
> content nor the digest, so every approve there was refused as `stale_review`. It
> now renders `EmailSendReviewContext`, echoes `reviewHash` from the row it renders,
> and disables Approve on a row with no digest. The approver notification also
> pointed at `/approvals`, which has no SPA route; it now opens `/inbox?approval=<id>`.
> The server check did not change.

Resolution CAS uses the exact approval snapshot whose pin, authority and digest
were checked. Every creation and repin also receives a fresh opaque host ownership
revision outside the semantic digest: an identical concurrent submission cannot
be mistaken for the old request during compensation. Campaign transition also checks the original cycle, approval ID
and pin, then verifies its own outcome and decision attribution. Compensation is
awaited and can reopen only that exact resolved approval, while its subject is
still under that review. The campaign mutation helper returns the row it actually
CAS-wrote, so a later send, withdrawal or read fault cannot turn a successful
write into a failed decision. A lost write acknowledgement is reconciled against
the decision's exact cycle/pin/outcome/decider/timestamp before any compensation.
Unreadable or already closed subjects retain an ambiguous resolved approval
rather than resurrecting a review after a possible committed effect.

Submission captures the actual repin result and verifies the mirrored cycle/pin;
it refuses a lost repin instead of falling through and closing another submission.
A failed new mirror closes only the exact newly created approval. A committed
mirror followed by an acknowledgement fault is recognized without rejecting it.
An unreadable mirror remains recoverable by resubmission; no failure is reported
as a validated send or delivery.

Actorless workflow submissions union the trusted `runOrgScopeSubject` into
`submitterCauses`, alongside the existing `submitters` list for self-approval
refusal only. The cause never becomes `submittedBy` or selects a notification
actor or recipient. An explicit actor takes precedence, and subject erasure covers both
lists. No send/approve method or new scope is added to the workflow surface.

New HTTP, unified-card, exact-row CAS, write-acknowledgement, compensation-fault,
actorless real-executor and erasure witnesses are authored. They have **not run**;
focused and full validation remain pending behind the single resource-monitored
test slot. This correction does not mark the ADR's later email phases complete.

## Addition: a deployment layout for transactional mail (2026-12-26, issue 7228)

D6 let a white-label build replace a kind's words, not its look. A deployment may now
register one layout at boot: `registerTransactionalLayout((brand, body) => ({ html, text? }))`.

- **Every registered kind goes through it**: the transactional seam, the organization
  invitation, the share-link code, and the approval and form-response notices. They render
  with `renderTransactionalMail`, which adds an HTML part beside the plain text. Without a
  layout, mail is unchanged.
- **`brand` is the app's own identity** (Admin → Appearance): name, home address, logo and
  colours. It never comes from the request or a tenant. A field nobody set is absent.
- **`body.html` is already safe.** Everything in it is escaped, and only an address on this
  deployment becomes a link, so a URL inside a person's name does not. `escapeMailHtml` is
  for a layout's other fills.
- **A layout that throws or returns nothing costs the look, not the mail.** The plain text
  is sent and `transactional_layout_failed` is logged.
- There is still no per-tenant editing, for D6's reason.
