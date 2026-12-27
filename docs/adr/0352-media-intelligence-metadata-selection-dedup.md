# ADR 0352 — Media intelligence: marketing metadata, AI auto-tagging, weighted selection, dedup, renditions

| Field | Value |
|---|---|
| **Status** | implemented (Phases 1–6, 2026-07-12 — FE facet editor deferred, see corrections) · **Addition 2026-12-22: accepted, phases open** (media library completion) |
| **Date** | 2026-07-12 |
| **Feature** | extends **`media`** (ADR 0007) — toggle id stable, no new toggle |
| **Closes** | `CSG-MED-1..6` ([gap register](../CAMPAIGN-STUDIO-GAP-FINDINGS.md)) |
| **Composes** | AI envelope surface (vision-capable model via aiProviders, honest-off), campaign-brief personas (ADR 0156), creative-briefs (ADR 0353 — the fallback "go shoot this" brief), Media usage-refs |
| **RFC verdict** | **Host-ext, no new RFC.** |

## Context (boundaries audit)

CS-002 is the largest unported pillar. Today `MediaAsset` = name/free-tags/lineage only
(`media/mediaService.ts:43-61`); listing is a plain filter (`:227-247`); upload is single-asset with
client tags (`routes.ts:116-147`); no hashing (`:82-91` counts bytes only); usage-refs are
`cms-page`-only (`:320-332`). The ONLY campaign↔media flow is write-in (generated concept images →
library with lineage, `packs/feature.campaign-channels.nodes/index.mjs:508-541`). Single owner
confirmed: `mediaService` owns assets/collections/bytes — this ADR extends it; nothing forks it.
FEATURES.md line 544 already *advertises* an "AI media-selection/mood-board matcher over `media`"
that does not exist — this ADR makes that row honest.

## Decision

1. **Marketing metadata facet (CSG-MED-1).** Optional typed `marketing` object on `MediaAsset`:
   `{ product?, sku?, angle?, background?, industry?, personaIds?, useCase?, palette?: string[] }`
   (closed enums where the source spec had them; length-capped). Additive + optional — zero
   migration; patchable via the existing asset PATCH.
2. **AI auto-tagging (CSG-MED-2 input).** A `media.autotag` envelope + `feature.media.nodes`
   `autotag` node: vision model → proposed `marketing` facet + free tags + subject bounding box +
   dominant palette. **Honest-off** without a vision-capable provider (422 reason, never fake tags).
   Proposals land as *suggestions* the user confirms (or auto-apply per collection flag). Filename
   parsing (deterministic `product_angle_persona.ext` convention) seeds tags on bulk upload.
3. **Weighted selection (CSG-MED-2).** `selectAssets(criteria)` on the media service + a
   `media.select` node + `ctx.features.media.select`: **deterministic** weighted score
   (product 40% / industry 25% / use-case 20% / persona 10% / recency 5% — weights as named
   constants) over the metadata facet, with the spec's 5-level fallback chain; the terminal
   fallback returns a **"needs new asset" signal** the creative-briefs feature (ADR 0353) turns
   into a visual brief. Deterministic ⇒ replay-safe as a node.
4. **SHA-256 dedup (CSG-MED-3→5).** Content hash computed at upload, stored on the asset;
   same-hash upload returns the existing asset (200 + `deduplicated: true`) instead of a copy.
   Bulk upload endpoint (`POST .../assets/bulk`, size/count-capped) wraps the same single-asset
   path per file — no second write path.
5. **Renditions as geometry, not rasters (CSG-MED-3).** The autotag subject box yields stored
   **crop geometries** for 16:9 / 1:1 / 9:16; the serve path accepts `?rendition=` and the FE crops
   via CSS/canvas from geometry. *No native image dependency* (sharp et al.) in v1 — raster
   derivation is a flagged follow-on if a platform upload leg needs real bytes (ads media legs
   currently upload originals).
6. **Campaign usage-refs (CSG-MED-6).** `MediaUsageRef.refKind` gains `campaign` + `creative-brief`;
   the channel generator + ADR 0353 stamp refs, giving "used in N campaigns" and feeding
   creative-fatigue correlation (ADR 0357).

## Phases

| Phase | Ships | Gaps |
|---|---|---|
| 1 | Metadata facet + PATCH + FE editor chips | MED-1 |
| 2 | SHA-256 dedup + bulk upload + filename parsing | MED-4, MED-5 |
| 3 | `media.autotag` envelope/node (honest-off) + suggestion review UI | MED-2 (input) |
| 4 | Deterministic `media.select` + fallback chain + `ctx.features.media.select` | MED-2 |
| 5 | Crop geometries + `?rendition=` serve + FE crop | MED-3 |
| 6 | usage-ref kinds `campaign`/`creative-brief` | MED-6 |

## Matrix highlights

Toggle `media` (stable). Packs: `feature.media.nodes` (`autotag`, `select`) — version bump, signed.
Envelope `media.autotag`. Agent: media-librarian verb added to the existing roster rather than a new
agent (AI-first through the ONE chat). RBAC: all new routes org-scoped read/write as siblings;
autotag is `workspace:write`. Replay: selection is deterministic; autotag proposals are node outputs.
No public surface change (serve path already tokened).

## Alternatives weighed

- *Native raster cropping in v1*: rejected — new native dep + image pipeline for a need the FE can
  meet with geometry; revisit when a dispatch leg requires derived bytes.
- *Auto-apply AI tags silently*: rejected — suggestions with confirm (or explicit per-collection
  opt-in) keep the library trustworthy.
- *A separate "media-intelligence" feature package*: rejected — would be a second owner over the
  same store (the `orgs`↔`accessControl` cautionary tale).

## As-built corrections (2026-07-12)

- **Dedup scoped to (org, collection-context)** — identical bytes aimed at a DIFFERENT
  collection are a deliberate organizational copy, not a duplicate; swallowing them would
  silently discard caller intent (review finding + test).
- **No `feature.media.nodes` pack** — media had no pack; the `select`/`createAssetFromServeUrl`
  surface ops are the workflow seam and the consumers are OTHER features' packs (channels,
  creative-briefs). A standalone media pack would add registry weight for nothing.
- **`?rendition=` serve param dropped** — crop geometry rides the asset record
  (`renditions`), the FE/consumer crops via CSS/canvas; the serve path stays byte-opaque.
- **Autotag is a suggest-confirm PROPOSAL route** (`POST /assets/:id/autotag` → apply via
  PATCH) rather than a chat envelope; chat drivability arrives with ADR 0353's Creative
  Director agent tools. Honest 422 without a vision-capable provider.
- **FE facet editor deferred** — no asset-edit UI exists at all today (even tags are
  API-only); the facet's primary consumers are programmatic (selection, mood boards). The
  editor ships with ADR 0353's mood-board UI where a human actually curates. Client fns
  (`autotagAsset`/`selectAssets`/typed facet) landed for it.
- Palette = free hex/name strings (bounded); weights = named constants, no tenant override.

## Phase → implementation record

| Phase | Ships | Evidence |
|---|---|---|
| 1 | `MediaMarketing` facet (create + PATCH replace-or-clear, bounded) | `mediaService.ts`; `test/media-intelligence.test.ts` |
| 2 | SHA-256 dedup pre-storage (collection-context-scoped) · `POST /assets/bulk` (≤20, 207 per-item) · `parseFilenameTags` | same |
| 3 | `autotagAsset` — one vision pass → tags/facet/palette/subject box (honest-off 422) | same |
| 4 | `selectAssets` — 40/25/20/10/5 named weights, facet=full/tag=half, 5-level fallback, `needsAsset` signal; surface op + route | same |
| 5 | `deriveRenditions` (pure geometry 16:9/1:1/9:16, centered+clamped) + `renditions` on the asset | same |
| 6 | `MediaUsageRefKind` gains `campaign` + `creative-brief` | same |

### P6 as-built — the campaign→asset edge is now durable (CS-DATA-5, 2026-07-12)

Phase 6 shipped the `creative-brief` kind (stamped by `stampMoodBoardUsage`) but left
`'campaign'` as declared-ahead vocabulary: no campaign→media-asset edge existed in the model, so
generated concept images lived only in `renderConcepts` run output and were orphaned forever.
CS-DATA-5 closes that:

- **Durable edge** — `MarketingCampaign` gains `assetIds?: string[]`
  (`campaign-orchestration/types.ts`): the media asset ids associated with a campaign (generated
  concepts + attached library assets).
- **Service** — `attachCampaignAssets(tenantId, campaignId, assetIds, actor?)`
  (`campaign-orchestration/campaignService.ts`) UNIONS ids into `campaign.assetIds` (dedupe, stable
  order) and stamps the media usage graph best-effort (the `stampMoodBoardUsage` precedent):
  resolve each assetId → serveToken via `media.getAsset`, then reconcile the FULL set with
  `syncUsageRefs({ kind: 'campaign', id, label })`. `deleteCampaign` now cascades via
  `clearUsageForRef('campaign', …)` before the row is deleted.
- **Surface** — `buildCampaignStudioSurface` gains `attachAssets` (resolve by campaignId, else
  briefId → `{ found: false }` for neither).
- **Node wiring** — `renderConcepts` (pack `feature.campaign-channels.nodes` 1.8.0) calls
  `ctx.features['campaign-orchestration'].attachAssets({ briefId, assetIds })` after concepts are
  built, best-effort (never fails a render); node return shape unchanged.
- **FE** — the media "used by" modal chip now labels per `refKind` (`campaign` /
  `creative-brief` / `cms-page`, ×4 locales) instead of always "CMS page".

The `'campaign'` kind is live vocabulary and orphan-free: rows are created when a campaign renders
or attaches assets and cleared on campaign delete.

### Addition: filter by tag and kind, and saved filters (Campaign Studio MED-05, part) — 2026-12-19

`frontend/react/src/features/media/mediaFilters.ts` and `MediaFilterControls.tsx`,
on the media library page. Frontend only.

- **By tag.** The list read already took a `tag` parameter with no control on
  screen. The choices are the tags seen so far for the organization, most used
  first; choosing one does not shrink the list of choices.
- **By kind of file.** Images, videos, audio or documents, decided from the
  content type on the rows already read. No new request.
- **Saved filters.** A named collection + search + tag + kind, kept in the
  browser per organization (said on screen), at most 12. The same name replaces.
  A stored entry that is malformed is dropped without breaking the rest. A saved
  collection that no longer exists reads as every collection.
- A library that is empty only because of a filter says so and offers "Clear
  filters"; it never reads as an empty library.

**Decision: saved filters are not stored on the server.** They are a personal
shortcut, not shared data. Storing them per user server-side would add a
collection, a route, and erasure handling for one select box. If shared team
filters are wanted, that is a new decision.

Not built: filter by details (dimensions, date, product, alt text state); usage
tracking for email and live ads; saved filters shared with a team or across
browsers.

---

### Addition: finish the library (MED-01 to MED-05, CRV-03) — 2026-12-22

Status: Accepted (2026-12-22, user direction: build all planned work). Requirements: MED-01 (R1), MED-02,
MED-03, MED-04, MED-05 (R2), CRV-03 (R2, similarity).

#### What main has, and what is left

Read on `origin/main` `f3d6e28813`.

| Req | Already there | Left |
|---|---|---|
| MED-01 | Tags and product, SKU, angle, background, industry, use case edited in `AssetDetailsDialog.tsx` | Personas, linked product and shot role in that dialog; video in the picker (`MEDIA_UPLOAD_ACCEPT`, `MediaUploadQueue.tsx:27`); SVG logos |
| MED-02 | 20-file queue; exact duplicates reused | No screen calls `autotagAsset` (`mediaClient.ts:228`); near-duplicates are not found |
| MED-03 | `selectAssets` (`mediaService.ts:1747`) with five fallback levels | The brief page sends only a product; level 4 returns any recent picture with no label; campaign briefs have no suggestions |
| MED-04 | `deriveRenditions` (`:607`) for three ratios | Nothing shows or uses a crop; the subject box is thrown away |
| MED-05 | Collections, tag and kind filters, saved filters, used-by for four kinds | Filter by details; used-by for ads, social posts and email |

#### D7 — Details complete; video in; SVG never stored

The dialog gains personas (from campaign-brief's persona list, hidden when that feature is off), linked
product (`marketing.productId`) and shot role. The picker accepts `video/mp4` and `video/webm`, which
`ALLOWED_UPLOAD_MIME` already allows. The media route checks video magic bytes by moving the intake's
signature test (`features/campaign-ops/collaboration/intake.ts`) into `host/allowedUploadMime.ts`; intake
imports it back.

An SVG is **converted in the browser to a PNG** (2048 px long edge, transparent) and only the PNG is
uploaded. The dialog says so. `image/svg+xml` stays out of `ALLOWED_UPLOAD_MIME`, because an SVG served from
this origin is stored script. The browser draws it through `<img>`, where script and external loads do not run.

#### D8 — Focus is stored; crops are made when used

- `MediaAsset.focus?: MediaCropBox` stores the subject box that autotag already finds. A person moves it.
- `cropFor(focus, size, ratio)` replaces the fixed three. It is pure, and `deriveRenditions` becomes a caller.
  Ratios come from `channelSpecs.json` (4:5, 1.91:1, 2:3 and the rest), never from a second list. Stored
  `renditions` stay valid as hand-set overrides.
- `POST …/assets/:assetId/crop {ratio | channelSpecId}` creates a PNG through
  `host/creativeFidelity/raster.ts`'s resvg path as a **new library asset**: `lineage.derivedFrom`,
  `crop: {ratio, box}`, inherited `generatedBy` and rights. The same source, box and ratio returns the same
  asset (found by content hash). Because the result is an ordinary asset, pages, ads and social posts use it
  with no change to how they reference media.
- `grounding` is not inherited. A crop can cut a product in half, so an AI product crop needs its own
  accuracy check before publishing.
- resvg reads PNG, JPEG and GIF (`isRasterisable`). WebP answers 422 `crop_format_unsupported`.

#### D9 — Near-duplicates and visual similarity from one stored hash

`MediaAsset.pHash?: string` (64 bits, hex) comes from `pHash` over `rasteriseFull`
(`creativeFidelity/stageA.ts:70`, `raster.ts:38`), computed when an asset is created and is rasterisable. A
failure leaves it absent and never fails an upload. An operator backfill step fills older rows.

- **Near-duplicate:** distance ≤ 6 bits. The upload queue says "Looks like <name>" with Keep both or Use the
  existing one. It is never merged automatically.
- **Similar pictures:** `GET …/assets/:assetId/similar?limit=` orders the org's readable assets by distance,
  up to 20 bits. The mood board's picker gets "More like this" (CRV-03). It compares composition, not
  meaning, and the screen says "similar layout and tone". Embedding search stays out.
- The variant diversity check uses the same hash (see the ADR 0946 addition).

#### D10 — Suggestions say why, and say when they do not match

`selectAssets` returns `matchQuality: 'full' | 'partial' | 'none'`. Level 4 is `none`, and every screen
labels it "Nothing matches this brief. These are recent pictures". A `none` result is never written to a
mood board automatically. The creative brief sends industry, persona and use case from its campaign brief.
The campaign brief gets a "Suggested pictures" block calling the same `POST …/assets/select`; picking one
calls `attachCampaignAssets`. An asset whose rights would be refused is listed last with its reason
(ADR 1312).

#### D11 — Find by details; know where it is live

- `AssetFilter` (`mediaService.ts:1264`) gains `product`, `angle`, `industry`, `personaId`, `useCase`,
  `orientation`, `origin: 'ai' | 'uploaded'`, `missingAlt` and `rightsStatus`. The filter runs on the
  server over the existing tenant-indexed read, after the ADR 1211 readable filter.
- `MediaUsageRefKind` gains `ad`, `social-post` and `email`. The ads adapter stamps `ad` after a dispatch
  (the ledger gains `mediaAssetId`; see ADR 1311). Social stamps on save. Email is
  stamped by LIF-01's image block. Each owner clears its rows on delete. A dispatched ad's row is kept and
  labelled "sent to Meta on <date>", because the ad outlives the campaign row.
- Saved filters stay in the browser (the 2026-12-19 decision stands).

#### Matrix changes

Package, toggle (none), RBAC and RFC verdict are unchanged: **host extension, no RFC**. Surface:
`ctx.features.media.select` returns `matchQuality`; new `crop`. Pack: `feature.media.nodes` minor bump. No
new store, agent or envelope. `focus`, `pHash` and `crop` are not personal data; they are deleted with the
asset. `select` stays pure, so replay is unaffected.

#### Phases (one PR each)

| P | Scope | Acceptance | Tests to extend | Sabotage |
|---|---|---|---|---|
| 7 | D7 | An MP4 uploads from the page; a file named `.mp4` with HTML inside is refused; an SVG arrives as PNG; personas and linked product round-trip | `media-route.test.ts`, FE `assetDetailsDialog`, `mediaUploadQueue` | Skip the magic check: the disguised file is accepted |
| 8 | D8 with the crop panel and focus handle (keyboard movable) | Six ratios keep the focus point inside; asking twice gives one asset; an AI product crop is refused by the gate until checked | `media-intelligence.test.ts`, `adr0945-p3-publish-gate.test.ts` | Copy `grounding` onto the crop: the refusal case reddens |
| 9 | D9 and the autotag review screen (accept per field, never automatic) | A re-saved JPEG of one photo is flagged; two different photos are not; an unreadable project asset never appears as similar | `media-intelligence.test.ts` | Remove the readable filter: the project case reddens |
| 10 | D10, D11 | A no-match brief shows the label and leaves the board unchanged; each filter returns only matching rows; an ad appears in used-by | `media-intelligence.test.ts`, `creative-briefs-route.test.ts`, FE `mediaLibraryFailedRead` | Return `full` for level 4: the label case reddens |

Phase 7 is R1 and goes first. Phase 10's `ad` usage kind needs P1 of ADR 1311.

#### Overlaps and defaults

- Open PR #7271 edits `mediaFilters.ts` (storage registry). Phase 10 lands after it.
- Default distances (6 and 20 bits) are constants with fixture tests. Change them with evidence, not per org.
- Alternatives refused: storing SVG with a sanitiser (a new security surface for one file type); a crop
  parameter on the serve URL (needs signing, a cache and a second render path on an auth-exempt route).
