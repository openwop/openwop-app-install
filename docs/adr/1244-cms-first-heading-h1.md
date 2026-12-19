# ADR 1244 — A CMS page with no hero takes its first section heading as its <h1>

Status: implemented

## Context

A published CMS page's only `<h1>` was its hero's heading. Every other section
heading renders as `<h2>`: `SectionHead`, the cta title, the design sections'
heads, and the server prerender's `head()`. So a page with no hero had no `<h1>`.

That is an accessibility miss (screen-reader users jump to the `<h1>` to find the
page) and an SEO miss (bots read the prerender, which had none either). It was
found on the TGW port (ADR 1243): the downtime-calculator page and the three
legal pages have no hero.

A post was already handled: ADR 0813 adds the post title as the prerender's
`<h1>`, and `BlogPostPage` renders it in the SPA. Pricing renders its own
`<h1>` in the SPA.

## Decision

On a published page that owns no other `<h1>`, when the page has no `hero`
section, the FIRST section whose `data.heading` is a non-blank string renders its
heading as `<h1>`. Every other heading stays `<h2>`.

- **One rule, two copies held to one answer.** `pageTitleSectionIndex` lives in
  `frontend/react/src/features/cms/pageTitleRule.ts` and in
  `backend/typescript/src/features/publishing/sectionHtml.ts`. The backend test
  calls both on the same inputs.
- **SPA.** `SectionTitle` renders `<h1>` inside `PageTitleContext`, otherwise
  `<h2>`. It replaces the section-title `<h2>`s (`fp-head__title`,
  `fp-cta__title`, `fp-h2`) in `SectionRenderer`, `DesignSections`,
  `ProjectSimulator` and `DowntimeCalc` (ADR 1243's calculator, which the audit
  below caught still drawing its own `<h2>`). `RenderSections` and `CatalogView` take `pageTitle` and
  provide the context to the one section the rule picks. `FrontPage` passes it.
  `BlogPostPage` and `PricingPage` do not, because they own their `<h1>`.
- **Look unchanged.** The size comes from the class, which is the same at either
  level. The anchor id is the same too. `.fp-h2` had no rule of its own: it took
  the browser's `h2` look, so as an `<h1>` it would have grown. It now spells out
  that look (`1.5em`, `0.83em` block margin, bold), so it is the same at both
  levels. `.fp-head__title` and `.fp-cta__title` already set size and margin.
- **Prerender.** `pageBodyHtml(sections, { pageTitle })` marks the picked section,
  and `head()` defaults to level 1 there. `prerenderService` passes
  `pageTitle: page.kind !== 'post'`, so a post keeps its title `<h1>`.
- **Custom domains look unchanged too.** The designed-pages sheet (ADR 1030,
  `site-runtime/site.css`) styles the classless prerender by element, and it draws
  `h1` as a hero title, much larger than `h2`. The promoted heading carries
  `data-owp-title`, and the sheet gives `h1[data-owp-title]` the `h2` rule (and
  the eyebrow rule that keys on the following `h2`). The selector outranks
  `[data-owp-site] h1`. This matters for TGW, whose site moves to a custom domain
  at cutover.

## Alternatives

- **Add a visually hidden `<h1>` from the page title.** It duplicates the first
  heading for screen readers, and the page title is often an internal name.
- **Let the author mark a section as the title.** It is more control, but it adds
  a field nobody would set, and a page without it would still be broken.

## Implementation

| Phase | What | Test |
|---|---|---|
| 1 | SPA `SectionTitle` + rule; prerender `pageTitle` + rule | `frontend/react/src/features/cms/__tests__/pageTitleH1.test.tsx`, `backend/typescript/test/adr1244-page-title-h1.test.ts` |

## Audit: a stored heading that is not shown

A section type that stores a `heading` but does not show it would leave the page
with no visible `<h1>`. Both renderers were audited.

- **Server prerender:** every type's branch emits `head()`, except `hero`, which
  has its own `<h1>`.
- **SPA:** each public type was rendered with only a heading
  (`frontend/react/src/features/cms/__tests__/pageTitleAudit.test.tsx` pins the
  result). Twenty types show it. Three do not: `faq` with no complete
  question-and-answer, `quotes` with no quote, and `form` with no form. They draw
  an empty band, heading and all.
- **Decision:** the rule skips those three when empty, in both copies, so the
  next heading becomes the `<h1>`. The audit test also checks that the rule picks
  a heading-only section exactly when the SPA shows its heading.
- **Pre-existing drift, not changed here:** for those three empty cases the
  prerender still emits the heading (as an `<h2>`), while the SPA shows none.
