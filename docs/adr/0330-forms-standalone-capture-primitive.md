# ADR 0330 — Forms as a standalone capture primitive (CRM decouple + re-home)

**Status:** implemented (2026-07-10 — Phases 1–4; same-day acceptance) · **Addition 2026-12-22: accepted, phases open** (form alerts and lead rules)

## Implementation record

| Phase | Evidence |
|---|---|
| 1 backend seam | `features/forms/submissionSinks.ts` (registry, fail-soft, first-marker-wins) + `formsService.recordSubmission` sink loop; `crm/formsSubmissionSink.ts` registered in `crm/feature.ts`; `dependsOn` removed + category `Author`. Tests: `forms-submission-sinks.test.ts` (5), `forms-route.test.ts` crm-off case, `feature-toggle-dependencies.test.ts` edge removal + unlock, `crm-studio-grouping.test.ts` taxonomy graduation |
| 2 frontend | `routes.tsx` group `Author`; `FormsPage` crm-gated `createToContact` + `<Notice>` fallback; lede/hint/notice copy ×4 locales |
| 3 packs | `feature.forms.agents` 1.1.0 (CRM-optional persona), `feature.forms.nodes` 1.1.1 (ADR 0247 citation), `requiredPacks` bumped. **Public-registry publish resolved-by-decision (2026-07-10): NOT published** — the packs.openwop.dev trust policy is publisher-scoped and authorizes no key for the generic `feature.*` namespace (the signature gate correctly rejected a trial staging); feature packs distribute via the app image / white-label bundle, the deliberate status quo for every feature pack. Publishing would require a namespace-governance change to the registry's `.well-known` trust document — an operator decision, left open |
| 4 docs | Correction notes in ADR 0017 + ADR 0194; FEATURES row/prose; ROADMAP status |

> **CORRECTED 2026-12-15:** D1's fail-soft sinks recorded a failed CRM write and never tried it again,
> so the lead never reached CRM. Now:
> - A sink may declare `retry`. Only `crm-contact` does, for `contact_create_failed` and
>   `suppression_unreadable`. `no_contact_fields`, `suppressed` and `erased` stay final.
> - The state is a field on the submission (`sinkRetry`), stamped before the sinks run, so a process that
>   dies half-way leaves a lead the sweep finds. There is no new store, daemon or setting.
> - Up to five more attempts follow the first, at about 1 min, 5 min, 30 min, 2 h and 12 h after each
>   failure, on the existing timer sweep (`host/timerSweepPasses.ts`). A compare-and-swap claims each one.
>   An instance reads the leads it knows are due by id. The scan of the whole submission store that finds
>   the rest runs at boot and every ten minutes per instance (two minutes after one that failed), however
>   many leads are failing. A lead left by a process that died waits for that scan.
> - A contact with a derived id is inserted only if absent, and an attempt that fails removes only the row
>   it wrote, so two overlapping attempts cannot take each other's contact down.
> - A repeat makes no second contact, note or event: the contact id is derived from the submission. Only
>   the failed sink runs again, then the email opt-in, which had no contact to write to. The submission
>   event and the other sinks never repeat.
> - A submission deleted or erased between or during attempts does not come back as a contact.
> - After the last attempt the form page shows the failure and a button
>   (`POST …/submissions/:id/retry-contact`, `workspace:write`).
> - Failures recorded before this have no `sinkRetry`. The sweep leaves them; the button works on them.
> - Not recovered by a retry: the visitor session link (ADR 0860 D7), which needs the original request's consent.
>
> **CORRECTED 2026-12-16:** two parts of the above were not true.
> - A process that died between the contact row and its index entry left a contact the retry took as done,
>   so no address led to it. The retry now completes the index (ADR 0627, correction of this date). It
>   does not announce the contact: `contact.created` is lost when the process dies there.
> - The two-minute claim ran from the start of the sweep, so a late attempt in a slow batch began with its
>   claim already over and another instance could run it too. It now runs from the attempt.
> - Still open: when a lead is erased during an attempt and taking its contact back fails, that is only
>   logged (`sink_retry_undo_failed`). The contact stays until the erasure is run again. The attempt made at
>   capture takes nothing back at all.

**Date:** 2026-07-10
**Depends on:** ADR 0017 (Forms — this corrects its CRM coupling), ADR 0194
(feature-toggle dependencies — this removes the `forms → crm` hard edge),
ADR 0247 (forms intake portal — the events-not-imports precedent this extends),
ADR 0079 (import-direction discipline), ADR 0008 (CRM — becomes an *optional
destination*), ADR 0014 (feature workflow surfaces)
**Toggle:** `forms` (STABLE — no new toggle; the feature is re-homed, not re-made)
**Sibling ADRs:** 0331 (shared form renderer + CMS form section + hosted fill),
0332 (funnel opt-in capture) — together the "Forms as the app's common form
builder + data object" program. This ADR is the independence half; 0331/0332
are the composition half.

---

## Context

ADR 0017 shipped Forms as a near-standalone feature-package: form definitions
(`forms:def`) and append-only submissions (`forms:submission`) live in Forms'
own `DurableCollection` namespaces; the public submit persists the submission
FIRST and only then best-effort creates a CRM contact. The product decision
now is that **Forms is an independent, app-wide capture primitive** — CMS
pages, funnels, and future surfaces compose it — and CRM is one *optional
destination* among several, not the feature's parent.

### Boundaries audit — the complete coupling inventory (2026-07-10)

The forms→CRM coupling is exactly five things:

1. **One code import.** `formsService.ts:12` imports `createContact` from
   `../crm/contactsService.js`, invoked at `formsService.ts:272` inside
   `recordSubmission` when `form.createToContact` is true. This is the ONLY
   forms→crm code edge; CRM never imports forms back.
2. **The hard toggle dependency.** `features/forms/feature.ts:35`
   `dependsOn: ['crm']` — registered at boot (`featureToggles/registry.ts:58`),
   enforced as a disable-lock (`featureToggles/service.ts:238-266`, 409 with
   `details.dependents`), declared normatively in ADR 0194 (§ live deps:
   "`forms` → `crm` (capture → CRM contact)") and FEATURES.md (~line 115).
3. **Cosmetics.** Toggle `category: 'CRM'` + description "… → CRM contacts"
   (`feature.ts:22-23`); nav `group: 'CRM'` + hint "Public forms → CRM
   contacts" (`features/forms/routes.tsx:14-19`); page lede "submissions
   become CRM contacts" and the `createToContact` checkbox copy in **all four
   locales** (`features/forms/i18n/{en,es,fr,pt-BR}.ts:10,51,82-85`); the
   `feature.forms.agents` prompt reports "became CRM contacts"
   (`prompts/forms-lead-insights.md:18`).
4. **Soft data pointer.** `Submission.contactId?` (`formsService.ts:66`) — a
   plain string carrying a `crm:` id; no FK, no cascade. The submissions table
   renders a "contact" chip when set (`FormsPage.tsx:389`).
5. **Seed + tests.** `demoContentMarketingSeed.ts:110` seeds one
   `createToContact: true` form (Wholesale Inquiry) whose submissions create
   CRM contacts; `test/forms-route.test.ts:117-129` pins submit→`contactId`;
   `test/feature-toggle-dependencies.test.ts` pins the `forms → crm` edge.

**What already stands alone (no change needed):** definition + submission
persistence and ordering (submission row first, CRM effect second, failure
degrades to a recorded marker — ADR 0017's capture-ordering invariant);
authed CRUD + public render/submit routes; `ctx.features.forms` (read-only,
CRM-free); the node pack (list-forms / list-submissions / get-submission);
the `host.forms.submission.created` event + priority-matrix intake bridge
(ADR 0247); validation/honeypot/rate-limit/tenant-isolation; storage (no
relational tables, no migrations).

**No parallel architecture is created**: this ADR moves one call across an
inversion seam and edits declarations/copy. No second forms store, no second
contact path, no new chat surface.

## Decision

Make Forms self-sufficient at every layer where CRM is currently presumed,
while keeping "submission → CRM contact" available as a first-class *optional
integration* whenever CRM is enabled for the tenant.

### D1 — Invert the contact write through a submission-sink seam

Forms stops importing CRM. The forms feature exports a tiny registration
surface from its own package:

```ts
// features/forms/submissionSinks.ts (new, owned by forms)
export interface SubmissionSinkResult { contactId?: string; error?: string }
export interface SubmissionSink {
  id: string;                       // 'crm-contact', 'funnel-attribution' (ADR 0332), …
  /** Called AFTER the submission row is persisted. Fail-soft by contract.
   *  A sink is a post-persist, in-process consumer; it MAY return markers
   *  to annotate the submission (contactId) or return undefined (pure
   *  side-effect consumers, e.g. attribution). */
  onSubmission(form: FormDef, submission: Submission):
    Promise<SubmissionSinkResult | undefined>;
}
export function registerSubmissionSink(sink: SubmissionSink): void
```

**Why not the existing host-event seam?** `hostEventDispatcher` (ADR 0208 §1)
fans out to outbound webhooks and workflow-trigger bindings ONLY — there is
deliberately no in-process subscriber lane, and the trigger lane costs a
workflow run per event (autonomous-run budgets apply). The contact write
needs a synchronous, at-capture `contactId` write-back and must not spend a
run per submission — so a forms-owned sink registry is the honest new
micro-seam, recorded here per the ARCHITECTURE.md contract. The host event
(ADR 0247) continues to serve the async lanes unchanged.

- **CRM registers the sink** in its own `feature.ts` boot path: the sink body
  resolves the tenant's `crm` toggle (`resolveOne('crm', { tenantId })`) and,
  when ON and the form opted in (`createToContact`), calls its own
  `createContact` and returns `{ contactId }`. The import direction flips to
  **crm → forms** — the integrator depends on the primitive (the ADR 0079
  discipline; same direction as Sharing→CMS composition).
- `recordSubmission` keeps its exact ordering contract: persist the row, run
  registered sinks fail-soft, re-persist with `contactId`/`error`, emit the
  host event. With CRM's toggle off (or no sink registered) the submission
  records `error: 'sink_skipped:crm_disabled'`? — **no**: a skip is not an
  error. New marker semantics: `contactId` unset and no `error` when the sink
  was skipped; `error: 'contact_create_failed'` only on a real sink failure
  (unchanged). ADR 0017's open question "gate `createToContact` on the CRM
  toggle?" is hereby answered: **yes — via the sink's own toggle check.**
- Synchronous sink (not event-only) is deliberate: the existing UI/tests/agent
  prompt rely on `contactId` landing on the submission row at capture time.
  The event path (ADR 0247) remains the pattern for *async* consumers.

### D2 — Remove the hard toggle dependency

Delete `dependsOn: ['crm']` from `features/forms/feature.ts:35`. Forms no
longer blocks disabling CRM. **Behavior change (documented):** an admin can
now turn `crm` off while forms with `createToContact: true` exist — their
submissions still persist; only the contact side-effect is skipped. ADR 0194
gets a **correction note** (its live-dependency list shrinks to `email → crm`);
`test/feature-toggle-dependencies.test.ts` re-pins the remaining edge. No
`recommends` softening either — the builder UI (D4) communicates the
relationship contextually instead.

### D3 — Re-home: category + nav group `Author`

`toggleDefault.category: 'CRM' → 'Author'` and nav `group: 'CRM' → 'Author'`
(`routes.tsx:14`) — Forms sits with Workflows, Projects, and Documents as a
thing you *author*. The `Author` nav group already exists in `GROUP_ORDER`
(no new group machinery); the toggle console groups by raw category string,
so `'Author'` simply starts that console section (precedent: `Documents`,
`Canvases`). Toggle description and nav hint rewritten (D5).

### D4 — CRM-aware builder UI, not CRM-presuming

`FormsPage` shows the `createToContact` control **only when the tenant's
`crm` toggle is enabled** (`useFeatureAccess('crm')`); when CRM is off the
control is hidden and existing `createToContact: true` forms show a passive
notice ("CRM is disabled — submissions are kept, contacts are not created").
The submissions "contact" chip renders only when `contactId` is present
(already true). No CRM client code is imported — this is a feature-access
check, not a CRM composition.

### D5 — Copy: Forms described as itself, in all four locales

Rewrite in `features/forms/i18n/{en,es,fr,pt-BR}.ts`, nav catalogs, and the
toggle description: lede → "Build forms and collect submissions — publish
anywhere, route anywhere." (CRM appears only on the opt-in control copy);
nav hint → "Form builder + submissions"; toggle description → "Form builder +
submission inbox — compose CRM, pages, and funnels optionally." The i18n
parity gate makes all four locales move in one commit.

### D6 — Packs

- `feature.forms.agents` **1.0.0 → 1.1.0**: prompt no longer presumes CRM —
  reports "submissions with a linked contact (`contactId`)" as one signal
  among the aggregate insights; persona description drops "or contacts".
- `feature.forms.nodes` **1.1.0 → 1.1.1**: fix the stale "ADR 0246" citations
  (`pack.json:4,32`, `index.mjs:43`) → ADR 0247. No behavior change.
- Bump `requiredPacks` in `feature.ts` accordingly; re-sign + publish both via
  the registry pipeline.

### D7 — Seeder honesty

`demoContentMarketingSeed.ts` keeps the Wholesale `createToContact: true`
form (it now *demonstrates the optional integration*), and its comment states
the sink semantics: contacts appear only when the demo tenant has `crm`
enabled (which `demoProvision.ts` does enable — unchanged demo outcome).

## What does NOT change (compatibility contract)

- **Public API**: `GET /public-forms/:formId` + `POST …/submit` request/
  response shapes untouched (embedded consumers unaffected).
- **Data**: existing `forms:def` / `forms:submission` rows untouched;
  `contactId` pointers stay valid; no migration (KV-backed, no schema bump).
- **Toggle id** `forms`, bucket `tenant`, default OFF — stable. Stored
  per-tenant overrides keep working (category is display-only).
- **Deep links** `/forms?org=&form=` unchanged.
- **The intake bridge** (ADR 0247 event + chain pack) unchanged.
- `ctx.features.forms` surface + node semantics unchanged (D6 is doc-only).

## Phases

| Phase | Scope | Gate |
|---|---|---|
| 1 | Backend: `submissionSinks.ts` seam; `formsService` drops the `../crm` import; CRM registers the sink (toggle-checked, fail-soft); `dependsOn` removed; toggle category/description; seeder comment | backend vitest — `forms-route.test.ts` re-pins BOTH paths (crm-on → `contactId`; crm-off → row persists, no error), `feature-toggle-dependencies.test.ts` drops the edge; `npm run ci` |
| 2 | Frontend: nav group → `Author`; D4 CRM-aware builder; D5 copy ×4 locales | `( cd frontend/react && npm run build )` (i18n parity FATAL) + frontend vitest |
| 3 | Packs: agents 1.1.0 (prompt), nodes 1.1.1 (citation), `requiredPacks` bump, sign + publish | pack-manifest validation; registry publish flow |
| 4 | Docs: correction notes in ADR 0017 (submit→contact is now sink-inverted; open question resolved) + ADR 0194 (dep list); FEATURES.md row + dependsOn prose; ROADMAP row | docs lockstep review |

## Alternatives considered

1. **Keep the import, guard it on the `crm` toggle.** Smallest diff; rejected
   — it preserves the forms→crm dependency direction, so Forms still cannot
   claim independence at the module graph, and the disable-lock question
   returns with every new destination (email? webhooks?). The sink seam pays
   for itself the second destination.
2. **Events-only (drop the synchronous contact write).** Purest decoupling;
   rejected for v1 — `contactId` lands asynchronously (or never) and the
   submissions UI, agent prompt, and existing tests lose their at-capture
   linkage semantics. Kept as the pattern for future *async* destinations.
3. **Soften `dependsOn` to `recommends`.** The `recommends` lane is declared
   "reserved for a later phase" (`features/types.ts:70`) and advisory-only;
   activating a half-built lane for one edge is more machinery than removing
   the edge. Revisit if a real advisory-dep consumer appears.
4. **A generic host-level integration bus** (all features publish/subscribe
   typed sinks). Overreach for one seam; the forms-owned registry is the
   ADR 0308 `registerFeatureAgentTool` shape, proven and local. Generalize
   only when a third feature needs the same seam.
5. **New nav group "Forms".** A one-item group plus GROUP_ORDER/label/i18n
   machinery; `Author` conveys the same independence without the ceremony.

## RFC verdict

**Host-extension only — no RFC.** No wire surface changes: routes stay under
`/v1/host/openwop-app/*`, no capability advertisement changes, no run-event
shape changes (the `host.forms.submission.created` event is host-internal,
pre-existing, and unchanged).

## Open questions

- [ ] Should the sink result support multiple sinks contributing markers
      (array) vs. the current single `contactId` slot? v1: single slot, first
      marker-returning sink wins (ADR 0332's attribution sink returns
      undefined, so the two known sinks don't contend); revisit with a second
      marker-writing sink.
- [ ] Does the email feature (ADR 0019) want a sink (subscribe-on-submit)?
      Out of scope here; the seam makes it a follow-on.
- [ ] `Submission.contactId` naming becomes destination-specific residue once
      multiple sinks exist — consider `links: Record<string,string>` in a
      future shape (additive; do not migrate v1 rows).

## Addendum (2026-07-10) — retention, cap, and pagination (grade-pass GC-FRM-7 / FORMS-1 / FORMS-3)

Submissions were append-only with no ceiling on a PUBLIC anonymous write
surface. Decisions (architect-adjudicated):

- **Hard cap, refuse-at-cap:** `MAX_SUBMISSIONS_PER_FORM = 50,000`; a submit
  past the cap returns **429**. Rationale: the cap is a **DoS/abuse ceiling,
  not a business quota** — a capture primitive must never *silently drop* a
  lead (drop-oldest lies to the operator; silent-accept-and-discard lies to
  the submitter). Legitimate volume near this scale needs export/retention
  tooling, which remains a product follow-on.
- **Counter row, not a scan:** the cap reads a per-form `forms:subcount`
  point-lookup row, CAS-bumped best-effort alongside `recordSubmission` —
  counting rows per submit would reintroduce the O(rows) hot-path scan class
  FORMS-2 removed. Bounded drift under concurrent writers is accepted (the
  ceiling is approximate by design).
- **Pagination:** the admin submissions list gains `?limit=&before=` (the
  chat-messages `createdAt~id` cursor pattern); the unpaged read remains for
  back-compat. The server-side tenant-slice read stays O(tenant rows) —
  acceptable under the cap; a created-at index is the recorded next step if
  a real inbox outgrows it.
- **No time-based retention yet:** a TTL/retention sweep is a product policy
  (legal-hold, CRM sync timing) — deliberately NOT decided here. The cap
  bounds worst-case storage until that policy exists.

### Addition: endings chosen by answer (Campaign Studio FRM-03, part) — 2026-12-19

A form may carry up to ten `endings`. Each is a condition on one question (the
ADR 0808 grammar, on ANY field, because an ending is judged after every answer is
in), a message, and an optional link.

- **Choosing.** The server judges endings in authored order against the answers
  that were KEPT; an answer to a hidden question cannot choose one. The first
  match wins. With no match the form's `submitMessage` is shown, as before.
- **Where it is chosen.** Only on the server, on submit. The public form GET never
  lists the endings, so a visitor sees only the one they reached. A held
  submission gets the same shape of reply as a clean one.
- **The link.** A full `https://` address with no user name or password, checked
  on save and again in the browser before it is rendered. The form shows it as a
  "Continue" link. It never navigates by itself.
- **Both doors.** The JSON submit (`message`, `linkUrl` in the 201) and the
  server-rendered form on a custom domain use the same `endingFor`.
- **Saving.** `endings` on create and PATCH; `null` or `[]` clears. A save that
  removes a question an ending depends on is refused (`field_missing`).

Not built: ~~automatic redirect after submit (a decision for the user, see the PR)~~
(built, see below); more than one condition per ending or per question; an ending
that depends on a score; endings on form templates in content packs.

### Addition: an ending that sends the visitor on (FRM-03) — 2026-12-19

> **CORRECTION to "It never navigates by itself" above.** User decision
> 2026-12-19: an ending may send the visitor on by itself, **only to one of the
> workspace's own verified domains**. Anywhere else it stays a link to click.
> The reason is phishing: a public form on our domain must not forward visitors
> to any address a tenant types (the reason both paid storefront listing lanes
> need approval).

- **Shape.** `FormEnding.redirect?: true`, beside `linkUrl`. A redirect with no
  link is refused (`ending_redirect_no_link`).
- **"Own domain" is narrower than the workspace.** It means a custom domain with
  status `live` that belongs to **the form's own client** (`orgId`). Another
  client's domain in the same workspace does not count: a client must not be
  able to forward its visitors into another client's site.
- **Checked twice.** On save, a redirecting ending whose host is not one of those
  domains is refused (`ending_redirect_domain`, naming the host). **On every
  submit, `redirectTarget` checks again.** A domain removed later, or one that
  failed its re-check, makes the ending fall back to the link with no error.
  The lead is stored before anything is decided.
- **Both doors.** The server-rendered form on a custom domain answers `303` with
  the address. The JSON submit adds `redirect: true` to the 201, and the hosted
  form page follows it with `location.assign`, after the browser's own https
  check. **Inside an embed the page never navigates.** The page that embeds the
  form owns navigation, so the link stays.
- **Witness.** `custom-domain-form.test.ts`: refused elsewhere, refused for
  another client's live domain, 303 to a second live domain of the client, the
  lead stored, a fall back to the link after the domain is removed.
  `PublicFormRenderer.test.tsx` covers follows, link-only, bad address and embed.

---

## Addition 2026-12-22 — who is told about a response, and lead rules by form and answer

> Append the text below to `docs/adr/0330-forms-standalone-capture-primitive.md`, after its
> last section. ADR 0330 owns the submission sinks; ADR 0954 owns lead routing.

### Addition 2026-12-22 — alerts and routing rules for new responses (Campaign Studio FRM-11)

Status of this addition: Accepted (2026-12-22, user direction: build all planned work).
Requirement: FRM-11 (R1).

#### What exists, checked on `f3d6e28813` (paths under `backend/typescript/src/`)

| Seam | Where |
|---|---|
| One alert to the form's creator, no answers in it, off by default | `features/forms/submissionAlert.ts:35` (`alertFormOwner`), `:55` |
| In-app notice and web push for any type, with mutes | `notifications/emitter.ts`; known types in `features/notifications/preferencesRoutes.ts` |
| Email to a member who opted in, **approval types only** (`form.submitted` returns early) | `host/emailApprovalDelivery.ts:137`, `:156` |
| A message to Slack from a workflow | `core.openwop.integration.slack-message` in `packs/core.openwop.integration` |
| Access check of a recipient at send time | `resolveEffectiveAccess`, used in `submissionAlert.ts` |
| Lead routing rules, matched by band and lead source | `features/crm/leadIntel/routingPolicy.ts:21`, `routing.ts` (`ruleMatches`) |
| A form lead is bound, graded and routed on arrival, with caps | planned: ADR 0954 addition, D13 / P9 (area crm) |
| Forms open a ticket | `features/service-desk/intake.ts` |

Missing: anyone but the creator cannot be told, and a routing rule cannot see which form or
which answer brought the lead.

#### A1 — People to tell

`FormDef.alertUserIds?: string[]` (max 10), used when `alertOnSubmission` is true. Absent
means the creator, as today. The picker lists members who can read the org. Each person is
checked with `resolveEffectiveAccess` at send time, so someone who left is skipped. The
notification id becomes `(submission, recipient)`; the creator's id form is kept, so a
retry after the deploy does not repeat an alert.

- **App and push:** today's emitter. `form.submitted` joins the known types and their
  frontend mirror, so a person can mute it.
- **Email:** `FormDef.alertEmail?: true`. The opt-in email lane is extended to this one type.
  It keeps its rules: only to the address the member saved, only while that preference is on,
  through the workspace's own mail connection, once per notification. The text is a new
  registered template `form.response-notice` with a link to the form, not the approval text.
  A muted type sends no email. The form page names each person who has email off.
- **Chat:** a new chain `forms-intake.notify-chat` in the forms-intake pack, started by
  `host.forms.submission.created`, posts "New response: <form title>" and the link through the
  Slack node. The builder's "Post to Slack" button opens it with the form filled in, and a
  person picks the channel and connection. Forms itself has no Slack code.

The text still has no answers and no name. A held submission alerts nobody until release;
the form page shows the held count.

#### A2 — Rules by form and answer

`LeadRoutingRule.match` gains `forms?: string[]` and
`answers?: Array<{ formId: string; when: FieldWhen }>` (max 5). A rule matches when every
given part matches. `when` is checked by `sanitizeAnswerCondition`
(`host/formFieldConditions.ts:112`) against that form's fields, so there is one condition
grammar. The answers read are those of the submission that started the routing round, by
id, through `getSubmission`. The round's reservation freezes `submissionId`; a re-route and
a fork read the same submission. If it was erased or deleted, an answer rule does not match.

`validateRoutingRules` refuses a form of another org. A deleted form leaves a rule that
never matches, and the settings screen marks it.

Campaign source is already on the lead (`leadSourceOf`); a rule by UTM is an `answers` rule
on a `hidden` field (ADR 1323 D1). No third way is added.

#### A3 — The response target

The design's "Tell a team member within 5 minutes" is two existing things: the alert, which
is sent at once, and ADR 0954's first-touch target. The form page shows both and links to
the lead settings. No timer is added to forms.

#### Matrix, in short

Package: forms and crm. Toggle: `forms`, `crm.lead-intelligence`. One chain is added to the
forms-intake pack. Workflow surface, node pack, chat tool, agent pack, public route: none changed. RBAC: form edit needs
`workspace:write`; rules keep `authorizeModelEditor`. Replay: the decision row is stored
once per round and read back. Frontend: alert panel on `FormDetailPage.tsx`; rule editor on
the lead settings page of area crm.

**RFC verdict:** none. Host-extension fields on host records.

**Erasure:** `alertUserIds` is a person on `forms:def`; `eraseFormDefinitionsSubject`
(`formsService.ts:1308`) removes that person and the export lists the forms. The catalog
entry gains the field. Rules hold no visitor data; an authored match value is staff text.

#### Phases (each one PR)

- **P-A1 — people to tell, and email.** Files: `submissionAlert.ts`, `formsService.ts`,
  `emailApprovalDelivery.ts`, `preferencesRoutes.ts` and its frontend mirror, builder. Accept:
  two people are told once each after a retry; a removed member is not; a person with email
  off gets none. Tests: `forms-submission-alert.test.ts`. Sabotage: skip the access check;
  ignore the email preference.
- **P-A3 — chat chain.** Files: `examples/workflow-chain-packs/forms-intake/pack.json`,
  builder button. Accept: a response posts once, with no answers in the text. Tests:
  `forms-intake-chain-execution.test.ts`. Sabotage: put `values` in the message.
  The chain has no approval step: the server writes the text (title and link, no answer and no
  model output), and switching the notice on is the approval. The repo-wide gate rule names it as
  its one exception and pins that the post carries only that text.
- **P-A2 — rules by form and answer (after ADR 0954 P9).** Files: `routingPolicy.ts`,
  `routing.ts`, `runAdmission.ts`. Accept: an answer routes to the named owner; a fork gives
  the same owner after the form is edited. Tests: `adr0954-p2-lead-routing.test.ts`.
  Sabotage: read the newest submission instead of the frozen one.

#### Overlaps

Area crm P9 edits `formsSubmissionSink.ts` and `routingPolicy.ts`: P-A2 waits for it, and
P9 should pass the submission id into the route ask.

#### Open question, with the default taken

Email every response at once? Yes, for up to 20 per form per hour; above that one summary
notice says how many more arrived. A busy form must not flood a mailbox.
