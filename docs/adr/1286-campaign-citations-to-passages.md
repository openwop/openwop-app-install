# ADR 1286 — Every factual claim with the passage behind it (Campaign Studio KNO-06)

Status: implemented

Date: 2026-12-21

## Context

Campaign Studio KNO-06 asks for a "citation on every generated factual claim, opening
at the passage". The gap analysis: "Markers do not map to a stored passage, and no
screen opens one. Only percent, multiplier and superlative claims are checked at all."

What `origin/main` does (2026-12-21, read before the change):

- **How it reads the markers.** The channel generate node
  (`packs/feature.campaign-channels.nodes/index.mjs` `generate`) asks the model to cite
  `[src_N]`. N is the Nth passage `kb.rag` returned
  (`kbService.ts` `buildRagContextBlock`).
- **What it keeps.** It keeps those passages (`contexts`) only for the length of the
  run, to judge claims (ADR 0355 decision 2). Nothing in its outputs says which
  document or passage `[src_2]` was.
- **What counts as a claim.** A claim is a sentence matching `CLAIM`
  (`platformLimits.mjs`): a percentage, a multiplier, `#1`, "number one" or
  "best-in-class". "Serving 450 warehouses since 1998 [src_1]" is never checked, with
  or without a citation.
- **What "supported" means.** A claim's figure appears in ANY retrieved passage. A claim
  that cites `[src_1]` while only `[src_3]` states it reads as supported.
- **Where a person sees the claims.** The campaign page's claims check (GEN-05,
  `channelChecks.ts`) shows counts and the claims that failed, with no sources. The KB
  page opens a document (`?doc=`) but cannot point at a passage. No chunk has a stored
  offset, and no route serves one passage.

## Decision

### D1 — the run records each source as a reference, never its text

The generate node writes `outputs.sources`: one entry per retrieved passage it could
identify, `{ n, collectionId, documentId, chunkIndex, headingPath?, pageNumber?,
fingerprint }` (`groundingSources`). It records no passage text and no title.
`fingerprint` is FNV-1a over the passage text (32 bits, hex). The KB computes the same
value (`kbService.ts` `passageFingerprint`), so a reader can tell that a passage
changed after it was cited.

Why references and not text: the run log outlives access changes, and KNO-13 (#7261) lets a
document be restricted by role. A passage copied into a run would be readable by anyone
who can read the campaign. A reference is opened through the knowledge base's own
access check each time (D4).

### D2 — every factual claim is judged, against the source it cites

`claimEvidence` (`platformLimits.mjs`) judges every sentence that is a claim:

- a sentence `CLAIM` matches, as before;
- a sentence with a figure (`statesFigure`): a number of two or more digits, or one
  with a scale ("4 million", "3.5bn"). Offers (as strict grounding sets them aside),
  prices without a scale, dates, times, phone numbers and year ranges are set aside
  first, because a source does not state those;
- a sentence with a citation: the model presented it as a fact.

Each claim gets:

- `cited`: the real source numbers its markers name. Invented numbers are dropped.
- `matched`: the sources that state it.
  - For a sentence with figures, every figure token must be in the source.
  - Otherwise its salient words must be: the same containment test and threshold
    (0.34) that `verifyClaims` already applies to superlatives.
- `verdict`, one of:
  - `supported` — a cited source states it;
  - `miscited` — only another source does;
  - `unsupported` — no source does;
  - `uncited` — it has no real marker.

**Report only.** The existing narrow verdicts (`verifyClaims`, `claimVerdicts`) and
strict withholding (`strictClaimVerdicts`, KNO-07) are unchanged, and so is every
score. Claims only the wider check finds are named in one `claims_unbacked` warning that
costs no points. Widening strict withholding to every figure would withhold claims a
person may well want, such as "since 1998" or "4.8 stars from 200 reviews". That is a
separate decision for the user.

### D3 — the KB serves one passage, placed in the text

`GET /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/:documentId/passages/:chunkIndex`
(`workspace:read`), backed by `documentPassage`.

- **How it finds the passage.** Chunks are not stored with offsets, so the document is
  cut again by the one chunker (`chunkStructured`, which is deterministic and needs no
  embedding). Each passage is then found in the text in turn, from where the previous
  one started, so a passage that appears twice is placed at the right copy.
- **What it returns.** The passage, its heading path and page, its fingerprint, and
  `start`/`end` when it was found.
- **Its read path.** `getDocument`, so a stranger, another org, a private project's
  collection and (once KNO-13, #7261, lands) a restricted document all get the same 404.

### D4 — the campaign page names only what the viewer may open

The claims check (`foldChannelChecks`) adds `evidence` (the claims, up to 60) and
`sources` (only those the claims name). A malformed recorded entry is dropped and never
guessed; a source the run could not identify is `{ n, unavailable: true }`.

**Every read, per viewer.** `readChannelChecks` asks the knowledge base, through a new
host seam (`host/knowledgePassages.ts`, which the KB registers at boot), for the titles
of the documents THIS viewer may read. A source not in that answer becomes
`{ n, unavailable: true }`. Its ids, heading path and page are removed with it. A caller
with no person sees every source as unavailable, and the seam is not asked.

A recorded reference is never trusted to name only the campaign's own org. The route
test records a reference to another client's document, and it comes back unavailable,
with neither its title nor its id.

The seam keeps `campaign-orchestration` from importing `kb` (ADR 1106's distribution
closure). With no KB registered, no source is readable.

### D5 — screens

- **Campaign page, claims check.** A "Each claim and its source" disclosure lists each
  claim, its verdict in words, what it cites, and, for a miscited or uncited claim,
  where it IS stated. A source the viewer may open links to the KB at the passage:
  `/kb?org=…&collection=…&doc=…&passage=<chunk>&fp=<fingerprint>`. Any other source is
  its number alone, never a link.
- **KB page.** With `?passage=`, a "Cited passage" card shows where the passage is
  (headings, page) and quotes it.
  - It says when the passage has changed since it was cited (the fingerprint differs).
  - It says when the passage is no longer in the document, which is not the same as a
    failed read; a failed read offers a retry.
  - The reader marks the passage in the full text and scrolls to it. The mark is drawn
    only where the document text at `start`–`end` IS the passage; anywhere else, the
    card says it could not be highlighted.

## Alternatives weighed

- **Store the passage text in the run.** It would survive document edits, but it would
  expose restricted text to every campaign reader and duplicate KB content into run
  logs. Rejected (D1).
- **Store chunk offsets at ingest.** This would be exact, but it changes the chunk row
  and every chunker caller, and it still goes stale on an edit. The fingerprint tells
  the reader when a passage has changed, which is what they need. Re-cutting at read
  time costs one chunker pass per open.
- **Mark citations inside the approval card (GateEvidence).** That card is the generic
  run-approval viewer in `chat/reviews`, shared by every feature, so campaign-specific
  marker handling does not belong in it. The campaign page's claims check is where a
  reviewer looks at claims. The card still shows raw `[src_N]` markers (see Limits).
- **Widen strict withholding to every claim.** Deferred (D2).

## Limits

- **The approval card** still shows raw `[src_N]` markers with no links. The links are
  on the campaign page's claims check.
- **Only channel drafts** record sources. The campaign-brief kernel keeps document ids
  only (`sourceDocIds`), as before.
- **The verdict is a token test,** not a reading. A source that says "not 450" contains
  "450".
- **A document edited after the run.** Chunk N may now be a different passage. The
  fingerprint says so ("changed since it was cited"); it cannot find where the old
  passage went.
- **Published copy** (pages, emails, documents) has its markers stripped, as before
  (ADR 0355). Citations live on the campaign, not in what is published.
- **Titles are read per source.** Up to 50 document reads happen on each opening of the
  claims check.

## Implementation record

| Decision | Where | Witness |
|---|---|---|
| D1 | `packs/feature.campaign-channels.nodes/platformLimits.mjs` (`groundingSources`, `passageFingerprint`), `index.mjs` (`generate` outputs), pack 1.26.0 | `campaign-generation-qa.test.ts` (n) |
| D2 | `platformLimits.mjs` (`claimEvidence`, `statesFigure`, `offersSetAside`), `index.mjs` `scoreQuality` | `campaign-generation-qa.test.ts` (m), (n), and the linear-time case (f2) |
| D3 | `backend/typescript/src/features/kb/kbService.ts` (`documentPassage`, `passageFingerprint`, `readableDocumentTitles`), `kb/routes.ts` | `kb-route.test.ts` "KNO-06 a passage, where it sits"; `adr1185-iso10-cross-tenant-routes.test.ts` (1 row) |
| D4 | `campaign-orchestration/channelChecks.ts` (`claimEvidenceOf`, `sourcesForViewer`), `routes.ts`, `host/knowledgePassages.ts`, `kb/feature.ts` | `gen05-channel-checks.test.ts` "KNO-06" (2 cases) |
| D5 | `frontend/react/src/features/campaign-orchestration/ChannelChecksPanel.tsx`, `CampaignStepPanels.tsx`, `CampaignDetailPage.tsx`, `progressClient.ts`; `features/kb/CitedPassage.tsx`, `KnowledgeBasePage.tsx`, `kbClient.ts`; four locales each | `channelChecksPanel.test.tsx` "KNO-06" (2 cases); `readHonesty.test.tsx` "KNO-06" (4 cases) |

**Sabotage:**

- **17 backend breaks, all red:**
  - **claims:** figures not read as claims; cited sentences not read as claims; prices
    or dates read as facts; any source counted as support; invented source numbers
    kept;
  - **the run's record:** a different fingerprint; passage text stored; sources not
    output; the new warning costing points;
  - **the KB read:** each passage searched from the start (a repeated passage placed
    at the first copy); the passage read without the document gate;
  - **the campaign read:** titles named for any viewer; the knowledge base asked with
    no person; the route passing no caller; malformed entries kept; unknown verdicts
    kept.
- **14 frontend breaks, all red:** a changed passage not said; the mark placed where
  the text differs; a passage gone read as a failure and the reverse; the preview cut
  kept with a mark past it; the wrong collection read; a malformed `?passage=`
  accepted; where the passage is dropped; an unavailable source linked; the link
  without the fingerprint; "Stated in" hidden; the claim list hidden; a link with no
  org; a wrong-source claim drawn as supported.
- **Five breaks first stayed green, and each was a gap in a test, now closed:**
  - the "repeated passage" case had two passages that differed (the heading line
    opens a passage);
  - the stranger was refused before the service gate, so the passage door is now
    also tested on a private project's collection;
  - the route break was equivalent to the code whenever a person was signed in;
  - the test document was shorter than the 40,000-character preview;
  - the verdict test read the chip's words, not its colour.

**Runs:**

- **Backend:** 315 related files (campaign, KB, channel, packs, ISO-10, distribution).
  The one red was `pack-surface-arg-parity`, where four call-site line numbers in the
  channel pack had moved. The fixture was regenerated and the diff is exactly those
  four lines.
- **Frontend:** 51 KB and campaign files, 670 tests pass. ESLint, i18n (four
  locales), `check-css-tokens` and `check-tsx-color-literals` are clean.
- **Not run on this machine:** backend `tsc`, the frontend build, `npm run ci`.
