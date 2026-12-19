# ADR 1247 — a split layout for the CMS `video` section

Status: Accepted (implemented in the PR that carries this ADR)

## Context

The TGW port (ADR 1243) has pages that set a film beside its copy: a heading, a short
intro, a paragraph or two and one button in a narrow column, and the film in a wide one.
A `video` section could only stack: the head above, the film below. The nearest stock
options did not fit:

- `richText` with a picture (ADR 1080 D5, ADR 1074 D1) sets copy beside a chat, an image
  or a card, never a film;
- two sections in a row (a `richText`, then a `video`) stack on every viewport, and the
  film loses the copy it belongs to.

The change was built and shipped first in the TGW white-label repo, and is ported here
under the rule that blocks are built upstream.

Nothing here touches the wire: these are host CMS section fields. No RFC is needed.

## Decision

**D1 — `layout: 'split'`.** An optional `video` field. Absent (or any other value) is
today's stacked layout. With `split`, the page renders two columns: the copy at 5fr and
the film at 7fr, centred vertically. Under 900 px the columns stack, copy first.

**D2 — `side: 'start'`.** Kept only with `layout: 'split'`; puts the film first (the same
enum as a `richText` picture's side, ADR 1080 D5). Under 900 px the copy still comes first.

**D3 — `text`.** An optional markdown body (≤ `MAX.markdown`), rendered under the head in
the copy column. It is copy, so an overlay may translate it.

**D4 — one button: `ctaLabel` / `ctaUrl`.** The ADR 1243 D10 rule for a `columns`
section's button, unchanged: both or neither on the base, and a link `safeLink` refuses
counts as missing, so either is a 400. An overlay may translate the label; the link is
always the base's. It renders as one primary button (`CtaLink primary`).

**D5 — a second film keeps the stack.** A split section that also has `film2` renders the
stacked two-film layout (ADR 1032), since two films do not fit a 7fr column. The fields
are kept, so removing `film2` restores the split.

**D6 — prerender.** The HTML emits the body's paragraphs and a link for the button after
the lede, before the `<figure>`. The markdown emits the body and a `[label](url)` line
after the lede. Both do so for any layout that carries the fields, so crawlers and no-JS
readers lose nothing.

**D7 — the page shows the same copy in every layout.** The body and button render under
the head in the stacked and two-film layouts too, and `note` renders under the film in the
split layout.

> **Correction (found in the merge review of #6823):** P1 rendered `text` and the button
> only in the split layout, while the editor offered them and D6 emitted them for every
> layout. A stacked section could give crawlers copy its readers never saw. P1 also
> dropped `note` when a section switched to split. D7 fixes both in the renderer.

## Alternatives weighed

- **A new `videoSplit` section type.** Rejected: every film field, the VideoObject, the
  YouTube facade and the editor would be duplicated for what is a layout choice.
- **A film visual on `richText`.** Rejected: `richText` would gain the whole film model
  (src, poster, captions, length, YouTube, VideoObject), and two section types would then
  own films.
- **Splitting with a second film.** Rejected for now (D5): it needs a third column
  arrangement and nothing asks for it.

## Implementation

| Phase | What | Tests |
|---|---|---|
| P1 | D1–D4 validator (`cmsService.ts`), D6 prerender (`sectionHtml.ts`, `sectionMarkdown.ts`) | `backend/typescript/test/adr1247-cms-video-split.test.ts` |
| P1 | D1, D2, D4, D5 renderer (`SectionRenderer.tsx` `VideoSection`), `.fp-video-split__*` styles, editor fields (`SectionsEditor.tsx`), 4-locale strings | `frontend/react/src/features/cms/__tests__/adr1247VideoSplit.test.tsx` |
| P2 | D7 renderer (`SectionRenderer.tsx` `VideoSection`), `.fp-video-copy` style | `frontend/react/src/features/cms/__tests__/adr1247VideoSplit.test.tsx` |

## Open questions

- [ ] A split layout with `film2` (D5), if a site asks for one.
