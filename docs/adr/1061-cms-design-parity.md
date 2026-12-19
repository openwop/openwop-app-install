# ADR 1061 — CMS editorial sections and a public-form hero

Status: implemented (draft consolidation; qualification and adopter rollout pending)

## Context

The MyndHyve design reference needs incident cards beside prose, a pull quote with source labels, an inquiry form beside the hero, and a CTA note below its button. The existing CMS can author the prose and form separately but cannot represent this composition. Its example run log also needs an optional repeating reveal with a pause control.

## Decision

Extend existing sections; add no feature package, route, feature toggle or protocol capability. These are host-defined CMS body fields (ADR 0009/0027/0748). No RFC or database migration is needed.

1. `richText` accepts optional `lede`, `quote`, and `sourceLabels` (at most six plain-text labels). Strings use the existing bounded content cleaners; credential-shaped content is refused. Plain text and the existing safe markdown subset are the only rendering inputs.
   **Correction (2026-11-26, ADR 1064 and ADR 1073):** `sources: true` still renders inline citations. Named labels use `sourceLabels`, with older draft arrays normalized on save. The shared pull quote keeps its 240-character limit, and editorial content can accompany the existing card, screenshot or chat visual.
   **Correction (2026-11-06, ADR 1063 D3):** merged `columns.layout=incidents` owns timestamped incident cards and their editor/export/CSS. This proposal removes its unmerged duplicate `richText.incidents` rail. MyndHyve’s Home content will use the merged columns shape (`eyebrow` for time, `text` for the incident); ordinary editorial prose, quote and sources remain here. Previous focused/build evidence predates this consolidation; refresh it before merge.

2. `hero.visual=form` holds the existing opaque `formId` and editor `orgId` reference, plus optional `formHeading`. It reuses the lazy PublicFormRenderer, including its public-read, unavailable and submit semantics. It never copies fields, invents a form, grants public access, or adds a submit endpoint. Existing media token/alt can show an authored portrait.
3. `cta.note` is a bounded plain-text note after the button. Existing subheading remains explanatory copy.

   **Correction (2026-11-05, ADR 1062 D4):** the independently merged site-chrome implementation now owns CTA presentation: a 240-character content note, inline markdown in the SPA, and `split` alignment with a copy/actions wrapper. This branch reuses that validator and all three renderers rather than retaining its earlier 280-character/plain-text implementation. ADR 1061 retains the note editor and translations. Shared CTA CSS comes from ADR 1062 so an extra note selector cannot override split alignment.
4. `hero.loop=true` is base-layer presentation only, accepted solely for visual run. It repeats the illustrative event rows, with a keyboard-operable pause/play button outside the aria-hidden artwork. Both OS and app reduced-motion settings show the complete static log.
5. Crawler HTML and Markdown expose the same authored editorial copy, sources, form heading and CTA note. Form submission remains interactive-only, as for a standalone form section. Editor controls author every new field.

MyndHyve-specific colors, proof-shot sizing and glyph polish remain in its brand overlay; content changes are reviewed, validated DevTools scripts for David to run. No production CMS writes are part of implementation. Real feature screenshots must come from an existing authorized workspace, never fabricated UI.

## Alternatives and trade-offs

- CSS-only reconstruction cannot place form content in the hero or reliably recover incident/source boundaries from prose.
- A new section type duplicates existing section/editor/render paths. Optional fields keep old content unchanged and reuse forms.
- Raw HTML would bypass the content-safety contract and is rejected.
- Source labels are text, not invented bibliographic URLs. Authors can retain inline safe links in prose when they have sources.

## Implementation phases

| Phase | Work | Evidence |
| --- | --- | --- |
| 1 | Bounds, editor controls, React/crawler/Markdown rendering and motion controls | Implementation c7711d52b plus source-label correction; focused backend 70/70 and frontend 24/24 passed, canonical frontend build exit 0. Fresh-main composition gate remains required |
| 2 | MyndHyve carry, brand treatment and validated content scripts | 63 sections across 12 pages survived strict mirror and real sanitizer unchanged; full overlay qualification and visual review pending |
| 3 | Real feature screenshots | David authorized two drafts; paused Riley and validated unrun workflow captured. One authorized read-only Riley chat captured; it reported missing assignment access and used no tools. No successful tool trace is claimed |

## Open decisions

- [x] Reuse the public form rail without new permissions or submission logic.
- [x] Preserve reduced-motion behavior and add a pause control for looping motion.
- [ ] Complete focused behavior tests, canonical build and the composition gate before merge.
- [x] Capture the authorized paused Riley and unrun workflow drafts; preserve the actual portable workflow export.
- [x] Capture one explicitly authorized read-only Riley reply with honest provenance.
- [ ] A successful Riley tool trace remains unavailable; never fabricate one.
