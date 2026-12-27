# ADR 1277 — funnel template gallery (Campaign Studio FUN-05)

Status: implemented

## Context

Campaign Studio FUN-05 asks for funnel templates: "lead magnet, webinar, launch,
consultation, tripwire, B2B demo and account campaign". The gap analysis found two of
the seven (lead magnet and tripwire), and both exist only as **AI blueprints**
(ADR 0948): chains in `core.openwop.workflows.funnels` that the Funnel Architect runs
from a confirmed campaign brief. The gap text names what is missing: "Webinar, launch,
consultation, B2B demo and account campaign templates, and a visible template gallery
that also works without AI."

So a person with no brief, no AI provider, or a preference for writing the words
themselves had one way to start a funnel: an empty one, then a CMS page per step by
hand.

## Decision

### D1 — a template is data, not a chain

A template is an ordered list of step kinds plus starter copy per step and per
language (`backend/typescript/src/features/funnels/templates.ts`,
`templateCopy.ts`). Using one runs nothing: `POST …/funnels/from-template` creates
the step pages as CMS **drafts** and a **draft** funnel bound to them, the way
`cloneFunnel` (FUN-10) makes a copy. Nothing is published and no model is called.

Considered: seven more blueprint chains. That is the AI lane and needs a brief and a
provider, which is exactly what this item must not need. Considered: templates as a
chain pack the user instantiates through the builder. A funnel is not a workflow; the
chain doctrine (CLAUDE.md) is about workflows, and a funnel's pages are content.

The blueprints stay as they are: the Architect drafts from a brief; a template is the
by-hand start. They share the page shape (D3), so the results edit alike.

### D2 — the seven templates

| Template | Steps |
| --- | --- |
| lead-magnet | optin → thankyou |
| webinar | webinar → thankyou |
| launch | optin → sales → checkout → thankyou |
| consultation | landing → application → thankyou |
| tripwire | sales → checkout → upsell → downsell → thankyou |
| b2b-demo | landing → application → thankyou |
| account-campaign | landing → optin → thankyou |

Only existing step kinds are used, so the viewer, routing, stats and the publish gate
need no change.

### D3 — what a created page holds

The same sections the blueprint's `compose-step-page` node writes: a hero (headline,
subheadline), the points as a bulleted rich text, and on an opt-in step the chosen
form. Square brackets mark what to replace. The copy is written per language
(en, es, fr, pt-BR), and the page is created in the language the reader chose
(`baseLocale`); an unknown language reads as English.

### D4 — what a template needs, said up front

The gallery says, per template, what the funnel needs **before it can be published**:
a lead form (opt-in), a webinar, an application form, products to sell. Only the
opt-in form is required to **create** one: an opt-in page without its form would
capture nothing. It must be one of this org's forms (the blueprint node's rule; a miss
and another org's form are the same 400). The application form may be chosen at
create; the webinar and the products are bound in the funnel editor, and the existing
publish gate refuses the funnel until they are.

### D5 — all or nothing

The pages are created first because the funnel binds their ids. If the funnel create
then refuses (a bad binding), the pages this call made are deleted again, so a failed
attempt leaves no orphan drafts.

### D6 — access

Both routes are org-scoped through `authorizeOrgScope` with the funnels toggle:
the gallery is `workspace:read`, the create `workspace:write` (as `POST /funnels`).
Pages are created through `createPage`, the CMS's own create. Both routes are covered
in `adr1185-iso10-cross-tenant-routes.test.ts`.

### D7 — the screen

The Funnels list gains **Start from a template** beside **Create funnel**, and the
empty state offers it too. A Viewer sees it disabled (ADR 1023). It opens a dialog in
the shape of the CMS `PageTemplatePicker` (PAG-06): cards with the name, a one-line
purpose, the steps in order and the needs line; **Use template** asks for a name and,
when needed, the form; **Create funnel** lands on the new funnel's own page.

## Not done here

- **Webinar and product binding at create.** The editor already binds both and the
  publish gate checks them. Adding them to the dialog would duplicate two pickers.
- **Templates per client or saved by users.** FUN-10's duplicate covers "start from a
  funnel I already have"; a user-saved library is a separate decision.
- **Funnel-level routing in templates** (for example tripwire's "declined the upsell →
  downsell"). Steps run in order; the editor adds rules.

## Implementation record

| Phase | What | Where |
| --- | --- | --- |
| P1 | Template catalog, starter copy in 4 languages, the two routes | `features/funnels/templates.ts`, `templateCopy.ts`, `routes.ts` |
| P1 | Behaviour tests: gallery, language, create, opt-in form rule, rollback, refusals | `test/funnel-clone.test.ts` (FUN-05 describe) |
| P1 | Cross-tenant rows for both routes | `test/adr1185-iso10-cross-tenant-routes.test.ts` |
| P2 | The gallery dialog and its entry points | `frontend/react/src/features/funnels/FunnelTemplatePicker.tsx`, `FunnelsPage.tsx` |
| P2 | UI tests | `frontend/react/src/features/funnels/__tests__/duplicateFunnel.test.tsx` (FUN-05 describe) |
