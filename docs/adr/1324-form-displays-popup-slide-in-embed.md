# ADR 1324 — Forms on the page: pop-up, slide-in and embed on other sites

Status: Accepted (2026-12-22, user direction: build all planned work)
Date: 2026-12-22
Feature: `forms` (extends ADR 0330, 0331, 0332, 1015). No new package, toggle, store or agent tool.
Requirement: FRM-10 (R2)

## Context

A form is a hosted page or a page section today. It must also open over a page, slide in at
the edge, and sit inside a site we do not serve. In each case it stays the same published
form with the same submit path.

### Boundaries audit (origin/main `f3d6e28813`)

| Seam reused | Where |
|---|---|
| Form inside a page we render (React) | `frontend/react/src/features/cms/SectionRenderer.tsx`; `features/forms/render/PublicFormRenderer.tsx`, `embedContext.tsx` |
| Form inside a custom-domain page (HTML) | `backend/typescript/src/features/forms/siteForm.ts`; port `host/publicFormPort.ts:33` |
| Visitor script on customer domains | `frontend/react/src/site-runtime/main.ts:94`; `features/publishing/siteRuntime.ts`; toggle `custom-domains.visitor-runtime` (`host/boundSite.ts:12`) |
| Consent and visitor key in the browser | `frontend/react/src/features/site/visitorConsent.ts:139` (`decisionFor`), `:158` (`getVisitorKey`) |
| Accessible dialog | `frontend/react/src/ui/Modal.tsx` |
| Script for outside sites, and its origin check | `features/chat-widget/publicGateway.ts:294` (`embed.js`); `features/chat-widget/originAllowlist.ts:41`, `:62` |
| One switch back to default pages | `host/experiments/serveDefaults.ts:72` (`servingDefaults`) |
| Submit, burst limit, spam timing | `features/forms/publicSubmit.ts:86`, `submitBurst.ts`, `submitTiming.ts:58` |

Our hosting sends `frame-ancestors 'none'` (`firebase.json:364`,
`publishing/siteRuntime.ts:48`), so an iframe embed would weaken a protection for every
page. The embed therefore draws the form in the host page, as the chat widget does.

## Decision

### D1 — Display rules live on the form

```ts
FormDef.displays?: Array<{              // max 5
  displayId: string; enabled: boolean;
  as: 'popup' | 'slide-in';
  pages: { all: true } | { pageIds: string[] };              // this org's pages, max 50
  trigger: { kind: 'delay'; seconds: 5..120 } | { kind: 'scroll'; percent: 10..90 }
         | { kind: 'leave' } | { kind: 'button'; label: string };
  audience?: 'everyone' | 'returning';
  everyDays: 1..365;                    // default 30
}>
FormDef.embedDomains?: string[];        // normalizeAllowedDomain, max 20
```

A new store is not needed: a display has no life without its form, and publishing,
erasing, copying and deleting the form must take it along. `pageIds` are checked against
the org on save; a deleted page is ignored.

### D2 — One rule engine, two mounts

`frontend/react/src/features/site/displayRules.ts` is a pure function: given the rules, the
page, the time, the scroll, and what was seen before, it answers what to open. It knows
nothing about forms, so on-page surveys (BEH-15) and guides (ENG-09) call it too. The
React page and `site-runtime/main.ts` both use it. Nobody writes a second one.

Hard limits in the engine, not settings:
- At most one overlay per page view, and never within 5 seconds of arrival.
- Never on a checkout, upsell, downsell or application step, and never on top of an open
  dialog or while the visitor types in a field.
- `leave` needs a mouse. On touch it does not fire; there is no back-button trick.
- After a submit, that display never opens again for that browser.
- No overlay while `servingDefaults` is on for the org.

### D3 — How often, and consent

What was seen is kept in the browser: `localStorage` when analytics consent allows it,
otherwise `sessionStorage`, so without consent the memory ends with the tab. `returning`
is true only with a consented visitor key from an earlier day. Without consent a
"returning" display does not open. The server stores nothing about views in this ADR.

### D4 — Accessibility

A pop-up is `ui/Modal.tsx`: focus moves in, is held, and returns; Escape and a visible
Close both work. A slide-in is a labelled region, does not take focus, and is announced
politely once. Reduced motion removes the slide. On small screens a pop-up is a bottom
sheet under half the height, so it does not cover the page on arrival. The custom-domain
runtime follows the same contract with its own small markup. Text is in four languages.

### D5 — Embed on another site

- `GET /host/openwop-app/public-forms/embed.js` serves one static script, the same for
  every form. The snippet is `<script src="…/embed.js" data-form="<formId>" async></script>`,
  with optional `data-as="popup"`. It draws into a shadow root with text nodes only, no
  `innerHTML`, no inline style element, so it is safe on a strict host page.
- The script reads the existing public form JSON and posts to the existing submit route.
  Both routes answer cross-origin only when `originAllowed` passes for `embedDomains`; with
  an empty list, embed is off. The origin is a courtesy check, not a security boundary: the
  form is public, and the burst limit, timing signal and quarantine still decide.
- The script supports text, choices, conditions, steps, endings and consent text. File
  fields, saved progress and known-visitor questions are left out. A form that requires a
  file shows a link to the hosted page instead.
- No cookie is set and no visitor key is made on a site we do not own. UTM tags on the
  page address are sent as today. A redirect ending becomes a link.
- `PublicFormRenderer.tsx` stays the renderer for our pages, `siteForm.ts` for no-script
  pages. The embed script is a small third drawer of the same JSON. A parity test feeds all
  three the shared `whenCases.json`, so they cannot disagree on what is shown.

### D6 — Measurement

`form.display_shown`, `form.display_closed` and the ordinary submission, through the
existing consented event path (`features/cdp/collectService.ts:139`), with ids only. The
display id rides `meta.context` so a submission can be traced to its pop-up. Rates appear
in the form's display panel with a small-sample note.

## Matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature-package | `features/forms`; engine in `features/site` (frontend) |
| 2 | Toggle | `forms`; on customer domains also `custom-domains.visitor-runtime`. None new |
| 3 | Workflow surface | None |
| 4 | Node pack | None |
| 5 | AI chat | None. Turning on a pop-up is a person's act |
| 6 | Agent pack | None |
| 7 | Public surface | `embed.js`, and `GET /public-forms/displays?org=&page=` returning enabled displays of published forms for that page |
| 8 | RBAC | `workspace:write` on the org to edit displays or domains |
| 9 | Replay / fork | Not in runs |
| 10 | Frontend | "Where it shows" panel on `FormDetailPage.tsx`; page view; site runtime |

## RFC verdict

Host-extension. No RFC. Displays are not part of the form content pack vocabulary.

## Authorization, tenancy, consent, erasure

`displays` returns forms of the page's own org only. The prefix `/public-forms` is already
public. No personal data is added at rest, so erasure and export do not change; events
follow the collected-event eraser. Editing a published form's display changes a live site,
so the save dialog names the pages it will appear on.

## Alternatives

- An overlay feature of its own: a second place to publish and erase forms. Refused.
- Displays on the CMS page: one form on 20 pages means 20 edits, and a pop-up on "all
  pages" has no page to live on.
- An iframe: needs `frame-ancestors` opened. Refused.

## Phases (each one PR)

**P1 — engine and overlays on our pages.** Files: `displayRules.ts`, `formsService.ts`,
`routes.ts`, page view, builder panel. Accept: each trigger works; Escape closes and focus
returns; a second visit inside `everyDays` shows nothing; nothing opens on a checkout step.
Tests: `forms-service.test.ts`, `forms-route.test.ts`, `PublicFormRenderer.test.tsx`.
Sabotage: remove the once-per-view limit; remove the money-step rule.

**P2 — customer domains.** Files: `site-runtime/main.ts`, `site.css`, `siteRuntime.ts`.
Accept: same behaviour on a bound domain with the runtime on, none with it off. Tests:
`site-runtime/__tests__`, `custom-domain-form.test.ts`. Sabotage: skip the consent read.

**P3 — embed script.** Files: `features/forms/embedScript.ts` (new module), routes, builder
snippet panel. Accept: a listed site can submit, an unlisted one cannot; a markup answer is
shown as text. Tests: `forms-route.test.ts`, `deriveFields.when.test.ts`. Sabotage: use
`innerHTML`; answer any origin.

## Dependencies and overlaps

- ENG-09 and BEH-15 (areas engage and analytics) reuse `displayRules.ts`. This ADR's P1
  owns the file; if one of them lands first, it creates the file with this contract.
- ADR 1323 P1 and P4 change what the embed must draw.
- Area experiments-routing: content rules (RTE-01) choose content, not overlays.

## Open questions (default chosen)

1. Open pop-ups for visitors who have not answered the consent question? Yes, after the
   consent banner is closed; both never show together.
2. Move `originAllowlist.ts` to `host/`? Yes, in P3, with no behaviour change.
