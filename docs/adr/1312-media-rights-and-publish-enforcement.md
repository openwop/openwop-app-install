# ADR 1312 — Media rights and releases travel with the asset and are enforced at every publish edge

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: MED-06 (R2), MED-07 (R2, residue), CRV-03 (R2, the licence-status part). Supplies the
mark in the file and the derived social label that PLT-13 needs. Extends ADR 0352 (media), ADR 0945 D5/D6 (publish gate, disclosure),
ADR 0953 (social), ADR 0958 D5 (vendor intake) and ADR 0836 D9 (CMS publish blockers).

## Context

Read on `origin/main` `f3d6e28813`.

- A media asset has one free-text rights field, `lineage.rightsNote`
  (`backend/typescript/src/features/media/mediaService.ts:59`). No code can decide anything from it.
- The vendor intake already collects structured rights: `INTAKE_LICENSES` and `IntakeRights`
  (`features/campaign-ops/collaboration/intake.ts:57`, `:61`), validated by `parseRights` (`:179`). On accept
  they are flattened to a sentence by `rightsSummary` (`:200`), so the end date and the release answer stop
  being usable at the moment they start to matter.
- One gate decides whether creative may leave: `assertCreativePublishable`
  (`host/creativePublishGate.ts:49`). It has **two callers**: `adsAdapter.publishAd`
  (`host/adsAdapter.ts:2847`) and the campaign-ops page adapter
  (`features/campaign-ops/adapters/cmsPage.ts:104`).
- **Defect found.** `host/socialAdapter.ts` publishes pictures (`checkMedia`) and never calls the gate,
  although ADR 0945 D5 and the gate's own header say it must. An AI product image that ads refuse would go out
  as a Facebook post. (Corrected 2026-12-22: nothing in production calls `publishPost` yet, so none has. The gate
  has to be there before the first caller.) `DisclosureDestination` (`host/creativeFidelity/disclosureRules.ts`) has no
  social value either, and a post's AI label is only what its author ticked
  (`features/social-publishing/postService.ts:161`).
- **Gap found.** An ordinary CMS publish does not call the gate. `publishBlockers`
  (`features/cms/cmsService.ts:3539`) checks `[TODO` markers only.
- Generated media carries a server-only, write-once `grounding` facet and `generatedBy: 'ai'`. A person can
  mark an upload as AI-made (`frontend/react/src/features/media/MarkAiDialog.tsx`). A human edit of an AI
  image is not recorded, and nothing is written into the file.

### Boundaries audit

| Need | Reused seam | New |
|---|---|---|
| Rights record | `MediaAsset` in `media:asset` (`mediaService.ts:154`) | one optional field, `rights` |
| Vocabulary | `INTAKE_LICENSES`, `IntakeRights` | moved to `host/mediaRights.ts`; intake re-exports |
| Enforcement | `assertCreativePublishable` | new refusal codes, no second gate |
| Page blockers | `publishBlockers` / `assertNoPublishBlockers` (`cmsService.ts:3539`, `:3571`) | a `media` blocker rule |
| "Where is it used" | `listUsageForAsset` (`mediaService.ts:1649`) | none |
| Schedule | `registerJob` (`host/schedulingService.ts:610`) + a chain | one chain, one node |
| Notices | `feature.notifications.nodes.notify` | none |
| Provenance view | `GET …/assets/:assetId/provenance` (`features/media/routes.ts:428`) | two fields |

ADR 0945 D4 said "no second lineage or rights record on the asset", meaning no record competing with
`lineage`. This ADR adds the one structured record. `rightsNote` stays as a human note and never decides
anything.

## Decision

### D1 — One structured rights record on the asset

```ts
// host/mediaRights.ts (pure, no feature imports)
type MediaLicense = IntakeLicense | 'ai-generated' | 'owned';
interface MediaRights {
  license: MediaLicense | 'unrecorded';
  termEndsAt?: string;                  // YYYY-MM-DD; required for 'licensed-term'
  regions: 'worldwide' | string[];      // ISO 3166-1 alpha-2, 1..60
  people: 'none' | 'released' | 'unreleased' | 'unknown';
  usage?: Array<'organic' | 'paid' | 'website'>;  // absent = any use; same words as SOC-06
  releaseAssetIds?: string[];           // PDFs in the same org's library, max 5
  credit?: string;                      // max 200; must be shown when set
  recordedBy: string; recordedAt: string; source: 'person' | 'intake' | 'system';
}
```

`MediaAsset.rights?` has three states that must not be confused:

- **absent**: stored before this ADR ("legacy");
- **`license: 'unrecorded'`**: created after it, and nobody has said;
- **recorded**.

`createAsset` stamps `unrecorded` when no rights are passed, so no clock or migration is needed to tell the
two apart. Generated media is stamped `ai-generated`, `worldwide`, `people: 'unknown'`; when it was made
from sources it takes the narrowest rights of those sources (`narrowestRights(sources)`: earliest end date,
intersection of regions, worst `people` value). Demo seeders and host system media pass `source: 'system'`.

### D2 — What the gate decides

`rightsDecision(rights, { today, regions, edge })` is pure and is called inside `assertCreativePublishable`
for **every** library asset, AI or not. Bytes that are not in the library keep today's behaviour.

| State | Ads and social | Page (CMS, campaign-ops) and catalog feed |
|---|---|---|
| term ended (`termEndsAt` < today, UTC) | refuse `media_rights_expired` | refuse |
| destination region outside `regions`, or unknown while `regions` is a list | refuse `media_region_not_allowed` | refuse (a public page is worldwide) |
| `usage` is set and does not include this edge (`paid` for ads and the feed, `organic` for social, `website` for a page) | refuse `media_use_not_allowed` | refuse |
| `people: 'unreleased'` | refuse `media_release_missing` | refuse |
| `people: 'unknown'` | refuse `media_release_missing` | refuse for a recorded or `unrecorded` asset; warn for legacy |
| `unrecorded` | refuse `media_rights_unrecorded` | refuse |
| legacy (absent) | refuse `media_rights_unrecorded` | **warn**, never refuse |

Legacy media warns on pages because refusing would stop every existing site from publishing a typo fix. It
refuses on ads and social, where money is spent or the content cannot be recalled. A store that cannot be
read refuses, as the gate already does.

Ads regions come from the caller: `context.regions`. `publishAd` derives them from Meta
`targeting.geo_locations.countries` and passes nothing for a shape it cannot read, which refuses a
region-limited asset. ADS-02's structured audience can pass them directly.

A replay or a repeat of an ad already dispatched is not re-judged; that is the existing `priorIsOurs` rule.

### D3 — Every edge calls the one gate

1. **Social.** `checkMedia` calls the gate with a new destination, `social:facebook-page`, before the
   autonomy check and before `reserveSend`. On save and again before publishing, AI-made media (from
   `lineage.generatedBy` or `grounding`) sets `aiDisclosure.aiGenerated`, whatever the author ticked, and the
   existing caption label is used. A person can add the label but never remove it (ADR 0953 D9).
2. **CMS.** `publishBlockers` stays pure. A new async `mediaPublishBlockers(page)` runs the gate over
   `collectMediaTokens(page.sections)` and is awaited beside every existing `assertNoPublishBlockers` call
   (`cmsService.ts:2530`, `:3376`, `:3625`, `contentApproval.ts:371`, `pageExperimentsService.ts`). It returns
   `{ rule: 'media', sectionId, assetId, code }` under the existing `422 publish_blocked` shape. An edit to
   an already published page checks only references the edit adds, the rule `gateNewMedia` uses.
3. **Catalog feed.** The feed's exclusion list (`catalogFeed.ts:57`) gains `media_rights`.
4. **Email** has no media reference on main. LIF-01 adds image blocks and must call the gate at send.

A ratchet case fails when a file outside an allowlist resolves library bytes for an outside destination
without calling the gate.

### D4 — Before a licence ends

Recording a `termEndsAt` registers, once per org, a daily job for the chain `media.rights-watch` (new chain
in `examples/workflow-chain-packs/media-rights-watch`; node `feature.media.nodes.rights-watch`). It lists
assets ending in 30, 7 and 0 days with their "used by" rows and sends one notice per asset per threshold,
claimed by compare-and-swap on `rightsNotice` on the asset. **It never unpublishes or pauses anything.** It
links to the page or the ad. Pausing an ad is one existing ungated click.

### D5 — The origin record: human edits, and a mark inside the file

- **Human edits.** `POST …/assets/:assetId/edited-version` stores an edited file as a new asset with
  `lineage.derivedFrom` and a server-only `humanEdit: { at, by, note? }`. An AI source keeps
  `generatedBy: 'ai'`, so the edit stays labelled. `grounding` is not copied, so an edited AI product image
  needs a new accuracy check before it can be published. The provenance view shows the chain (max depth 10).
- **The mark in the file.** `host/creativeFidelity/fileMark.ts`, pure, adds an XMP packet with the IPTC
  `DigitalSourceType` value `trainedAlgorithmicMedia`, or `compositeWithTrainedAlgorithmicMedia` for edits and
  composites: PNG `iTXt`, JPEG `APP1`, WebP `XMP ` chunk, MP4 `uuid` box at the end. Pixels are not re-encoded.
  It runs inside `storeMediaAsset` (`host/inMemorySurfaces.ts`) only when `aiOrigin` is present, before any
  hash is taken, so the stored hash and the verdict describe the file that leaves. It never holds the prompt,
  model, workspace or a person.
- A file it cannot parse is stored unmarked, logged, and shown as "No mark in the file". Older files are not
  rewritten, because approvals bind to their hashes; "Add AI mark" makes a derived asset. The screen says
  "marked in the file", never "protected": other tools can strip it.
- Signed C2PA credentials stay later (ADR 0945 Q7): they need a certificate from an outside authority.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | Extends `features/media`; pure code in `host/mediaRights.ts` and `host/creativeFidelity/fileMark.ts`; edits to `host/creativePublishGate.ts`, `host/socialAdapter.ts`, `features/cms` |
| 2 | Toggle | None. Media is always-on, and a legal floor must not have an off switch |
| 3 | Workflow surface | `ctx.features.media.createAssetFromServeUrl` accepts `rights`; new `rightsWatch` |
| 4 | Node pack | `feature.media.nodes` + `rights-watch` (minor bump) |
| 5 | Chat / envelopes | None. `openwop:media.list` rows gain a `rights` status word |
| 6 | Agent pack | None |
| 7 | Public surface | None new. The public feed drops refused images |
| 8 | RBAC | Read `workspace:read`; record rights `workspace:write`; cross-org is a uniform 404; ADR 1211 project filter applies |
| 9 | Replay / fork | The gate runs before the send and is skipped for a dispatch already made; the watch node is side-effect role |
| 10 | Frontend | Rights fields in `AssetDetailsDialog`; one rights choice for a whole upload batch in `MediaUploadQueue`; a status chip on cards, mood boards and the brief; blockers in the CMS checklist; 4 locales |

## RFC verdict

**Host extension, no RFC.** Routes are under `/host/openwop-app/media/*`. Nothing on the wire changes.

## Authorization, tenancy, consent, erasure, replay

- `credit` can name a person. `declarePiiFields('media:asset', …)` gains `rights`; `eraseMediaSubject`
  replaces `recordedBy` and clears a `credit` that the subject supplied through intake
  (`eraseSupplierDetails` already does this for the note). The exporter mirrors it.
- A release PDF is personal data. It is an ordinary library asset in the same org. The rights record holds
  only its id, and agent tools never return it. Deleting it turns `released` into `unreleased` on read.
- Rights changes write one audit entry with ids and codes, never the credit text.

## Alternatives

- **A separate rights register.** Refused: it can disagree with the asset (page grounding for Media says the same).
- **Parse `rightsNote`.** Refused: a sentence is not evidence.
- **Unpublish on expiry.** Refused: taking a live page down without a person is worse than a loud notice.
- **An org switch to turn refusal off.** Refused: the direction is that rights and releases fail closed.

## Phases (one PR each)

| P | Scope and files | Acceptance | Tests to extend | Sabotage |
|---|---|---|---|---|
| P1 | D1: `host/mediaRights.ts`, `mediaService.ts`, `media/routes.ts`, `intake.ts` maps onto it, upload and details UI, chips | Upload asks once per batch; an accepted intake keeps its end date as data; generated media inherits the narrowest source rights | `media-route.test.ts`, `adr0958-p3-intake.test.ts`, FE `assetDetailsDialog`, `mediaUploadQueue` | Drop the `unrecorded` stamp: the new-asset case reddens |
| P2 | D2 in the gate, ads regions, D3.1 social | An expired, region-limited or unreleased picture is refused in a dry run, a live ad and a post; an AI picture is labelled though nobody ticked it | `adr0945-p3-publish-gate.test.ts`, `adr0953-p1-social-adapter.test.ts`, `ads-adapter-meta.test.ts` | Remove the social call: its refusal case reddens |
| P3 | D3.2, D3.3 and the ratchet; CMS checklist UI | Every publish lane refuses with `rule: 'media'`; a legacy picture warns and publishes; a text fix on a live page with an expired picture still saves | `adr0836-cms-integrity-lanes.test.ts`, `ads-catalog-feed.test.ts` | Skip one lane: its row in the lane table reddens |
| P4 | D4 chain, node, job registration, notice | One notice per threshold under two concurrent runs; nothing is unpublished | `media-route.test.ts`, `chain-config-conformance.test.ts` | Replace the CAS with a put: two notices |
| P5 | D5 file mark at every AI store | Each format decodes to the same pixels and reads back the mark; a person's upload is byte-identical | `adr0945-p0-product-grounding.test.ts`, `media-image-gen-route.test.ts` | Mark after hashing: the hash case reddens |
| P6 | D5 human edit, provenance chain UI, "Add AI mark" | An edited AI picture still reads as AI-made; an edited AI product picture is refused until checked | `adr0945-p5-read-routes.test.ts`, `adr0945-p3-publish-gate.test.ts` | Drop the inherited `generatedBy`: the label case reddens |

P1 → P2 → P3. P4 needs P1. P5 needs nothing and goes before P6.

## Dependencies and overlaps

- **copy-ads (ADR 0953 addition, D16):** it adds `usage` to `IntakeRights` and refuses supplied media on posts. That
  check should call `rightsDecision` here. Whichever lands second removes the duplicate.
- **copy-ads:** ADS-02 passes `regions`; it also edits `adsAdapter.ts`, so land P2 first.
- **crm-lifecycle:** LIF-01 image blocks call the gate at send.
- **platform-production:** the ADR 0945 addition for PLT-13 owns the caption on published pages and reads this
  ADR's provenance. It lands after P2.
- **pages:** P3 edits `cmsService.ts` publish lanes; PAG-14 (import a page) records rights through D1.
- **video:** ADR 1313 adds a second arm to the same gate, after P2.

## Open questions (defaults chosen)

1. Should legacy media also refuse on pages? **Default: no, warn.** The user can tighten it later.
2. Is `people: 'unknown'` on AI images too strict for ads? **Default: keep it.** One click records "no people".
3. Do ads show `credit`? **Default: no platform field exists,** so an asset with a required credit warns on ads.

## Corrections from building P1 (2026-12-22, PR #7314)

**Erasing credits**

- A supplier's credit line is erased by the intake that gave it (`rights.creditIntakeIds`), not by its text, because two
  suppliers can give the same line.
- A credit line that names an erased person by email or user id is removed, whoever typed it.
- A line that has only a person's name is not matched, as for other typed text in the app (ADR 0464,
  `freeTextMentionForms`). Staff can remove it by editing the credit. Owner question 14 asks whether to flag such lines.

**What P1 does and does not record**

- A workflow node cannot state rights; `createAsset` stamps new assets.
- A caller-supplied `derivedFrom` lends no rights. Only sources the host pinned do.
- The vendor form asks nothing about countries or uses, so neither is limited.
- `modelReleases` "yes" means "released, or no one is shown" and is stored as released. "No" is stored as unreleased.
- Generated media takes the people answer from its sources as is, even when the edit changes the people.
- Accepting a file the library already holds fills in rights only if none were recorded.
