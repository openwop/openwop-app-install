# ADR 1319 — Dynamic text on pages, from approved values only

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: PAG-10 (R2): text filled from ad or campaign parameters, with safe defaults.

## Context

A visitor who clicked "Contract review for dentists" should see those words on the page. Nothing
does this today: `git grep` for a query-driven substitution in `features/cms`, `features/publishing`
and `frontend/react/src/features/site` finds only campaign tags read for analytics
(`features/site/visitorSignal.ts` `utmFrom`).

The danger is that anyone can write a link. A page that prints whatever the address says lets a
stranger put "Your account is locked, call this number" on a client's own domain. Escaping does not
help, because the harm is the words.

### Boundaries audit (paths under `backend/typescript/src`)

| Need | Existing owner, reused | Verdict |
|---|---|---|
| Page text and validation | `features/cms/cmsService.ts:1871` `validateSection`, `:2047` `validateSections` | Extend |
| Content that follows a version | `cmsService.ts:2911` `PageVersion.snapshot` | Additive field |
| One public projection for both renderers | `features/publishing/publishingService.ts:262` `publicPageBySlug` | Substitute here, once |
| Crawler and domain document | `features/publishing/prerenderService.ts:532` `prerenderPageCached` | Cache key extended |
| Two renderers | `sectionHtml.ts`, frontend `SectionRenderer.tsx` | Unchanged: they get finished text |
| Blockers | `cmsService.ts:3539` `publishBlockers` | One new rule |
| Per-visitor versions | page experiments (ADR 0236) and routing rules | Different job, not replaced |

## Decision

### D1 — A slot is declared on the page, and only approved values are shown

```ts
Page.dynamicText?: DynamicSlot[];            // at most 10; also in PageVersion.snapshot
interface DynamicSlot {
  key: string;                               // [a-z][a-z0-9_]{0,31}
  source: 'utm_source' | 'utm_medium' | 'utm_campaign' | 'utm_term' | 'utm_content' | 'dt';
  default: string;                           // required, 1–80 characters
  defaults?: Record<string, string>;         // per locale; falls back to `default`
  values: { match: string; text: string }[]; // 1–200; what a visitor may see
}
```

`source: 'dt'` reads `?dt_<key>=`. The parameter is folded (Unicode NFKC, lower case, spaces and
`-_+` joined) and compared with `match`. **On a match the page shows the stored `text`; otherwise the
default.** The visitor's own string is never printed, stored or logged.

There is no open mode that prints a free parameter.

### D2 — Tokens in text

Authors write `{{dt:key}}`. It is allowed only in plain text fields that a renderer escapes. In a URL,
an id, an `html` field, an embed or a `fields` section it is a 400. The list of allowed fields is
derived in one function beside `buildSectionData`, and a test walks every section type so a new field
is refused until someone classifies it.

A token with no slot, or a slot with no default, is a new publish blocker, `{ rule: 'dynamic_text' }`.
If one still reaches delivery (a shared block used on a page without the slot), the token renders as
nothing and is logged by page id.

Values pass the same cleaning and credential check as other page text, and brand and claim rules see
them: `values[].text` is part of what a reviewer approves, because it lives in the page row and moves
its version.

### D3 — One resolver, before the renderers

`resolveDynamicText(page, params, locale)` is a pure function called in `publicPageBySlug` after the
experiment arm and the locale are chosen. The SPA forwards only the six known parameter names with
its page request; the prerender takes them from the request query. Search title and description take
the default always, so a crawler and a social card never see a campaign's wording.

The canonical address carries no parameters. A crawler that follows a tagged link gets what a person
gets.

### D4 — Caching

The memo key gains the resolved text **ids** (which value of which slot), not the parameters. The key
space is therefore bounded by the author's list. A page with slots answers `private, no-cache` when a
non-default value was used, so a shared cache cannot give one campaign's words to another.
A page with no slots keeps its key and headers byte for byte.

### D5 — Editor

A "Words from the ad" panel lists slots, their approved values and where each is used. Preview has a
value picker and shows the longest value on a phone, which is where text breaks. The ad editor's
"match the ad people clicked" (the ads area) can propose values; a person adds them.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `features/cms` (model, validation), `features/publishing` (resolve, cache) |
| 2 | Toggle | None new: a page without slots is unchanged |
| 3–4 | Surface, nodes | `getDraftPage` returns slots so an agent does not drop them. No new node |
| 5–6 | Chat, agents | `get-draft-page` includes slots; `update-section-draft` accepts tokens and is validated |
| 7 | Public surface | The existing page routes; unknown parameters ignored |
| 8 | RBAC | As any page edit, including the approval gate |
| 9 | Replay | No run reads visitor parameters |
| 10 | Frontend | `CmsPage.tsx` panel and preview, `site/publicPage` client, four locales |

**RFC verdict:** none. Stored host metadata and host-extension reads. The `/content/*` façade returns
the default text, never a token.

**Consent, privacy, erasure.** Reading a parameter to pick a stored phrase stores nothing, so it needs
no consent, as `visitorSignal.ts` already reasons. Analytics keeps recording campaign tags under its
own rule. Session replay records the shown phrase, which is author text.

## Alternatives

- **Print the parameter, escaped.** Rejected: content spoofing on the client's domain.
- **Substitute in the browser.** Rejected: a flash of the default, and the domain document has no
  editor script to do it.
- **A section variant per ad.** Rejected here: that is routing and experiments.

## Phases (one PR each)

| Phase | Scope and files | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | Model, field classification, blocker, snapshot, restore and rollback carry slots, resolver, `publicPageBySlug` | Match shows stored text, a miss the default; a token in a URL is 400; the parameter never appears in the output | `cms-section-validation.test.ts`, `publishing-route.test.ts`, `cms-route.test.ts`. Return the parameter: red |
| P2 | Prerender parameters, memo key, headers | Two campaigns never share a document; a page with no slots is byte-identical | `adr0384-prerender-routes.test.ts`, `custom-domains.test.ts`. Drop the value ids from the key: red |
| P3 | Editor panel, preview per value, SPA forwards parameters | Every value can be previewed at each width | `CmsPage.test.tsx`, `publicPageLoading.test.tsx`. Forward nothing: red |

## Dependencies and overlaps

- ADR 1321 P2: the working row's snapshot carries slots.
- The ads area proposes values; the routing area chooses versions and must run **before** this step.

## Open questions (defaults chosen)

1. City or region from the address? **No**: only the listed parameters.
2. Slots inside shared blocks? **Yes**, resolved by the page's slots; a missing one renders nothing.
