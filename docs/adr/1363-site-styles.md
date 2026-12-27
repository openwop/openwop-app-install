# ADR 1363 — Site styles

Status: implemented (accepted 2026-12-23)
Date: 2026-12-23
Program: ADR 1361. Extends ADR 0171, ADR 1030 P2 and ADR 1096
RFC verdict: none

## Context

A customer site can take its colours, corners and motion from a brand, but only a brand that has an `identity`, and no screen sets one for an organisation's brand. The help text sends people to a page with no such field. Type, spacing and button shape cannot be set at all.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| Colour, contrast, corners, motion | `BE/features/brand/theme/generate.ts`; `BrandTheme`, `BE/features/brand/types.ts:158` | Reuse. It already solves text contrast for AA |
| Which brand a site uses | `BE/host/siteBrand.ts`, one row per organisation | Extend the row |
| Token names for page design | `--site-*` in `FE/styles/global.css:18` (ADR 1096). An operator sets them in `brand.css` | Reuse the names, set per site |
| App-wide appearance | `FE/brand/AppearancePanel.tsx`, host admins only | Share its fields, not its authority |
| API to set an identity | `PATCH /brand/brands/:id` already accepts it | Reuse |

`FE/site-runtime/site.css` uses none of the `--site-*` names today, so P2 must teach it to.

## Decision

### D1 — Colour stays with the brand, layout goes with the site

Colour, contrast, corners and motion stay in `Brand.identity.theme`, so emails and pages agree. Type, spacing, width and buttons are about the site and join the existing site-brand row:

```ts
interface SiteStyle {
  headingFont?: FontId; bodyFont?: FontId;       // closed list
  typeScale?: 'compact' | 'standard' | 'large';
  spacing?: 'tight' | 'standard' | 'airy';
  width?: 'narrow' | 'standard' | 'wide';
  button?: 'square' | 'rounded' | 'pill';
  sectionRule?: 'none' | 'line';
}
// SiteBrand row gains: style?: SiteStyle; draft?: { brandTheme?, style?, baseVersion }; version: number
```

Choices, not numbers. Each maps to fixed `--site-*` values that were tested together. No free CSS: ADR 1046 owns custom code.

### D2 — Fonts are a closed list served from the same site

About eight open-licence families ship with the app and are served through the existing hashed `/_rt/` asset route. A visitor's browser never calls a font company. At most two families load, with `font-display: swap`. An unknown id falls back to the system font.

### D3 — One panel, with the real page beside it

**Site styles** opens from the CMS page list and the custom-domain screen. It shows the customer's page through ADR 1362 D3 and changes it as choices are made.

- If the organisation has no brand with an identity, the panel offers to add one to an existing brand or start one. This closes the dead end.
- Colour pairs that fail AA are corrected by the generator, and the panel says which colour it moved.
- The misleading text in `FE/features/custom-domains/i18n/` is replaced in all four locales.

### D4 — Styles are drafted, then published

Save writes `draft`. **Publish styles** checks `baseVersion`, swaps the row, bumps `version` and keeps the last 20 as history for one-step undo. A changed base is a 409 `live_moved`. In ADR 1366 a release can carry the draft instead.

Publishing a style changes the brand's theme too. Where the same brand is used by other sites or emails, the panel names them first.

*Corrections while building (2026-12-23):*

- **P1, P2 and P4 landed together.** They share one stored row and one panel; building P1 on the old immediate save would have been thrown away by P4.
- **Routes:** `GET /custom-domains/orgs/:orgId/site-look`, `PUT` and `DELETE …/draft`, `POST …/publish`, `POST …/undo`. The older `site-brand` route still works and publishes at once.
- **A colour with no brand starts a brand** named after the organisation, on publish and not on save.
- **The brand's own lock applies.** Publishing new colours to a locked brand needs the same right as editing it.
- **A 409 also guards the first draft save**, so starting a draft late does not count as having seen the look somebody else published.
- **Undo restores the site's look**, not a second brand's colours: after switching to brand B and recolouring B, undo returns the site to A and leaves B as edited.
- **Light only** marks `<html class="theme-light">`, which the token sheet already obeys.
- Publishing a look does not pass through the page approval queue. It needs `host:content:publish`, as publishing a page does.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `custom-domains` owns the routes, `host/siteBrand.ts` the row, `brand` the theme |
| 2 | Toggle | Existing `custom-domains.designed-pages`: a style needs a stylesheet to act on |
| 3 | Workflow surface | None in this ADR. ADR 1366's release operations carry styles |
| 4 | Node pack | None |
| 5 | Chat | None. The assistant may suggest a style in words; a person sets it |
| 6 | Agent pack | None |
| 7 | Public surface | The existing page and `/_rt/` routes. Token values pass the existing `SAFE_TOKEN_VALUE` grammar |
| 8 | RBAC | Draft: `workspace:write`. Publish: the same right as publishing a page. Org-scoped, uniform 404 |
| 9 | Replay | Not a run |
| 10 | Frontend | New panel, `ui/` layer, keyboard and screen-reader labels on every choice, four locales |

## Privacy and erasure

`updatedBy` is the only personal field. `eraseSubjectSiteBrand` and its export already cover the row; both are extended to the draft and the history entries.

## Alternatives weighed

- **Put type and spacing on the brand.** Rejected: one brand may serve a dense product site and an airy landing site.
- **Free numeric tokens.** Rejected: they produce broken pages and cannot be tested.
- **A link to a font service.** Rejected: it sends visitor addresses to a third party, and the page policy admits no outside stylesheet (ADR 1030).
- **Give organisation admins the app-wide panel.** Rejected: it edits the host's own brand.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D3 for colour, corners and motion, on the existing API; corrected text | A person can brand a new site on screen | Site-brand route test, custom-domain page test. Hide brands without an identity: red |
| P2 | D1 fields; `site.css` reads `--site-*` | Each choice changes the served page and nothing else | `adr1015-site-runtime.test.ts`. Drop one mapping: red |
| P3 | D2 | Only chosen fonts load, from the same origin | The same file. Emit an outside URL: red |
| P4 | D4 | Visitors see nothing until Publish; undo restores the last look | Site-brand test. Write the draft to live: red |

## Implementation record

| Phase | Code | Tests |
|---|---|---|
| P1 | `SiteLookPanel.tsx`, `SitePreview` with `look`, `cleanSiteLook` | `DomainsPage.test.tsx` "site styles", `adr1030-p2-site-brand.test.ts` "publishing a colour with no brand" |
| P2 | `SITE_STYLE_CHOICES`, `siteStyleCss`, `site.css` `--site-*` | `adr1030-p2-site-brand.test.ts` "each layout choice sets its own tokens" |
| P4 | `saveSiteLookDraft`, `publishSiteLook`, history, erasure and export | The same file, "a draft is invisible until published" and "redacts the person in the draft" |
| P3 | `SITE_FONTS`, `fontFaces` in `siteRuntime.ts`, `frontend/react/src/site-runtime/fonts` | `adr1030-p2-site-brand.test.ts` "loads the chosen fonts only" and "offers exactly the fonts that ship", `DomainsPage.test.tsx` "offers the fonts by name" |

*Notes from building P3 (2026-12-24):*

- Eight families, all under the SIL Open Font License, with the licence beside each: Inter, Source Sans 3, Work Sans, Manrope, Source Serif 4, Lora, Playfair Display and Fraunces. Each is one variable file per alphabet range, taken unchanged from the Fontsource packages, 25 to 85 KB. The 16 files add about 0.6 MB to the image and nothing to a page that chooses no font.
- Latin and extended Latin letters are covered. Other alphabets show the system font.
- The editor's preview carries the chosen font inside the document, because it is drawn in the app and not at the site's address.
- Fonts belong to the site's style, not to the brand, so emails do not change.

## Open questions, with the default used

1. Dark mode on customer sites? **As today:** it follows the visitor's device. A "light only" choice is added in P2, because many brands have no dark version.
2. Which fonts? **Eight, chosen in P3 on licence, language coverage and file size** (see the notes above).

> **NOTED 2026-12-25 (review of #7556): the panel must say when visitors get plain pages.**
> App migration 28 (ADR 1362 D5) keeps `custom-domains.designed-pages` off where a site was
> already up. Styles are still saved and published there, but nothing changes for visitors.
> The first version of the panel answered "Your site has the new look". It now says so
> before any choice is made, and a publish or an undo says the styles are saved.
