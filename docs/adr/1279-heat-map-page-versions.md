# ADR 1279 — heat maps tied to the page version visitors saw (Campaign Studio BEH-09)

Status: implemented

## Context

Campaign Studio BEH-09 asks for "maps tied to the page version visitors saw". The gap
analysis: "Send and store the published page version with each batch, and let the
viewer pick a version drawn on that layout."

Before this ADR, heat rows (ADR 0951) were keyed by page, day, device and experiment arm.
A page edited mid-window mixed the clicks of two layouts into one grid. The viewer drew
that grid on a blank 50 × 50 square, because "the host has no page-snapshot capability".

Measured before deciding:

- The public page read already carried `publishedVersion`. The CMS already stores a
  snapshot of the sections at every submit and publish (`PageVersion`, newest 50 kept).
- **`publishedVersion` is the wrong number to report.** A direct save of a live page
  (approval gate off) raises `version` and serves the new sections, but moves neither
  `publishedVersion` nor the snapshot history. Reporting `publishedVersion` would pin
  those visits to an older layout than the one they saw.
- An experiment variant with a `versionId` serves a stored snapshot over the live page,
  so the version a variant visitor saw is the snapshot's, not the live page's.
- The custom-domain runtime has no page JSON. It reads only the prerendered HTML.

## Decision

### D1 — the page names the version whose sections it carries

The public page JSON gains `layoutVersion`:

- for an experiment variant, the version of the snapshot it served;
- otherwise, the live page's own `version`.

The prerendered head carries the same number as `<meta name="owp-layout-version">`.
The SPA (`FrontPage`) and the custom-domain runtime both pass it to heat capture, and
every batch sends it as `version`.

### D2 — the server keeps a version only when the page stored it

The intake asks the cms, through the existing heat section seam
(`host/heatSectionResolver.ts`, `registerHeatPageVersions`), whether the page has that
version stored. The answer is held for a minute per page, with a bounded cache.

> **CORRECTED 2026-12-21 (same PR, before merge):** a minute was too long once PAG-07
> keeps every live edit as a version: the first minute of visits after an
> edit or a publish named a version the held answer predated, and lost it. A batch
> naming a version **newer than any held** now re-reads after 5 s, at most once per 5 s
> per page, so a forged high number costs one read per page per window. An older
> unknown number still waits out the minute. Witnessed in `adr0951-p1-heatmaps`
> (three breaks: no early re-read, an unbounded one, and one for older numbers too).

- **Stored:** the version is kept on the row.
- **Not stored:** the batch is still recorded, without a version. This covers a stale or
  forged number, a live edit's new number, and a failed read. A visit is never put under
  a layout nobody saw, and the response is the uniform `204` either way.

A malformed `version` (not a whole number from 1 to 1,000,000) is a typed 400 naming the
field, like every other closed-world field of the batch.

The version is not trusted the way the arm is re-derived, because it decides nothing:
it only labels which layout aggregate counts go under. The stored-version check is
enough to keep the label truthful.

**Consequence:** after a live edit, visits are kept without a version until the page is
next published, because nothing stores that layout. *(Corrected: PAG-07, live page history, closes this
once it merges; every live edit is then stored and its visits keep their version.)* PAG-07 ("a snapshot of every live
edit") would close this; it is not done here.

### D3 — a version is one more row dimension, like the arm

- `HeatRow.version?` is added to the pinned field set. It carries no visitor data.
- The row id gains a `:v<n>` segment **only when present**, so every existing row keeps
  its id and stays under the page prefix.
- `readHeatmap` lists `versions` (page views per version under the chosen arm and
  device, newest first) and takes `version`.
- The GET route takes `?version=`, which must be a number. It returns each version with
  its CMS `versionId` and `publishedAt`, where the page still stores them, plus
  `cmsPageId`.
- Asked for a version, section names and places come from that version's snapshot.
- The BEH-18 minimum (30 page views) applies to the chosen version's map as to any.

### D4 — the viewer draws the map on that layout

The heat map gains a **Layout** picker. The panel already uses "version" for experiment
arms, so the word is avoided. Each layout is named:

- "live <date>";
- "a test variant";
- "no longer kept".

Choosing a stored layout reads only those visits. `HeatLayout`, its own lazy chunk,
fetches the version through the existing CMS route
(`GET …/cms/orgs/:orgId/pages/:pageId/versions/:versionId`, `workspace:read`, the same
scope as the heat map). It renders the sections with the site's own public
`RenderSections` at the device's width (desktop and "all" 1280, tablet 820, mobile 390),
scales the result to the frame, and lays the click grid over it in the document
fractions the clicks were recorded in.

- The rendered page is a picture: `aria-hidden`, `inert`, no pointer events. The grid
  keeps its accessible name, and every number stays in the tables.
- The caption says it is a redraw, not a screenshot, so positions are close, not exact.
- A layout no longer kept, or one that cannot be read, shows the plain grid with a note.
- A comparison keeps the chosen layout on both sides, and a new page clears it.

## Alternatives considered

- **Derive the version on the server at intake** (the page's current version). This
  misattributes every visit that loaded before a publish and flushed after it, which is
  the normal case for a 10-second batch.
- **Trust the client's number.** A forged or stale number would put clicks on a layout
  nobody saw. The stored-version check costs one cached read per page per minute.
- **Screenshots.** The host has no capture pipeline. Re-rendering the stored sections
  through the site's own renderer gives the layout with no new infrastructure.
- **Snapshot every live edit here.** This changes the CMS history for every page; it is
  PAG-07's decision.

## Not done here

- **Live edits.** Their visits carry no version until the next publish (D2).
- **Exact visual fidelity.** Fonts, images still loading and visitor-dependent content
  can shift positions. The caption says so.
- **Blog posts, pricing and funnel steps in the SPA.** These still start no heat
  capture, as before. On custom domains the runtime reports the version for every page
  it measures.

## Implementation record

| Part | What | Where |
| --- | --- | --- |
| D1 | `layoutVersion` (variant snapshot, else live `version`), prerender meta | `features/publishing/publishingService.ts`, `prerenderService.ts` |
| D2 | Version seam + one-minute cache; intake keeps only stored versions | `host/heatSectionResolver.ts`, `features/cms/heatSectionLabels.ts`, `features/analytics/heatIngest.ts`, `routes.ts` |
| D3 | Row dimension, `versions`, `?version=`, section names from the version | `features/analytics/heatStore.ts`, `routes.ts` |
| D4 | Capture sends the version; Layout picker; map over the layout | `frontend/react/src/features/site/heatCapture.ts`, `FrontPage.tsx`, `site-runtime/main.ts`, `features/analytics/HeatmapPanel.tsx`, `HeatLayout.tsx`, `HeatCompare.tsx` |
| Tests | Backend | `adr0951-p1-heatmaps`, `adr0951-heat-capture-markup`, `adr0384-prerender-routes`, `cms-bound-snapshot-delivery` |
| Tests | Frontend | `heatCapture.test.ts`, `visitorSignal.test.tsx`, `siteRuntime.test.tsx`, `heatmapPanel.test.tsx` |
