# ADR 0562 — Podcast ingest lane: published transcripts, chapters, and AI audio ingest

Status: implemented (P1–P3, uploads-only P3), 2026-12-20: #7107, #7112, #7132, #7133 (live). URL ingest is not built. `podcasts-ai-ingest` stays OFF by the user's decision.

> **UPDATED 2026-12-20 (user):** P1–P3 merged and verified live at 06c5879ebe; the two
> census reds they caused on main were fixed by #7161. The phase table's "in review"
> entries are superseded by this line. Prior Status line, kept for the record: "Accepted
> (decided 2026-12-19); build all three lanes — P1–P3 in review (uploads-only P3; URL ingest
> not built)".

> **DECIDED 2026-12-19 (user, release manager session 76):** accept all three and build: published feed transcripts, chapters, and the AI audio-ingest lane. The ingest lane is an agent pack plus a node pack driven through the one chat.
>
> Prior Status line, kept for the record: Proposed

Date: 2026-08-14
Feature: podcasts (extends ADR 0086 generation + ADR 0390 distribution — toggle id stable, no new toggle)
Origin: UX_UPGRADE-podcasts round-2 deferrals PR2-2 (transcripts), PR2-7 (chapters), PR2-10 (AI ingest), queued explicitly as "the right build is an ingest/authoring lane (agent + node packs on the ONE chat, ADR 0058)".

## Context

Round 2 benchmarked the podcast feature against Buzzsprout, Transistor, Descript,
and Spotify for Creators (catalog + citations in `docs/steward/UX_UPGRADE-podcasts.md`;
research basis bounded — no new WebSearch this round, all evidence is the standing
cited catalog). Three leader-standard capabilities were deferred with reasons:

- **PR2-2 Transcripts** — every leader publishes transcripts (`<podcast:transcript>`
  is table-stakes in Podcasting 2.0 clients; Apple auto-transcribes and lets
  hosts supply their own). We already *have* the text: the generation run writes
  a multi-speaker transcript Document (`PodcastEpisode.transcriptDocRef`,
  `podcastsService.ts:102`; pipeline node `feature.podcasts.nodes.transcript`,
  `generateWorkflow.ts:13`). Nothing projects it publicly.
- **PR2-7 Chapters** — leaders ship chapter markers (`<podcast:chapters>` JSON).
  The outline Document (`outlineDocRef`, `podcastsService.ts:101`) already
  carries the segment structure a chapters file needs.
- **PR2-10 AI ingest** — leaders let a creator hand the tool an existing audio
  file/URL and get a titled, described, transcribed, chaptered episode. Our
  pipeline only *generates* episodes from notebooks; there is no intake door for
  audio produced elsewhere.

## Boundaries audit (pre-existing surface — compose, don't fork)

- **Transcript/outline text**: versioned Documents (ADR 0053) owned by the
  notebook — `outlineDocRef`/`transcriptDocRef` on the episode row. Owner:
  documents service. The public lane must PROJECT these refs, never copy the text
  onto the episode row (copies dodge retention/erasure — the ADR 0560 lesson).
- **Public surface**: `publicRoutes.ts` already owns the published-only, uniform-404,
  tenant-from-resource door (`resolvePublicOrg` → `getPublishedShowBySlug`), and
  `podcastFeed.ts` now declares `xmlns:podcast` (R3 shipped `<podcast:guid>`).
  New feed tags ride the same builder; new public routes ride the same gates.
- **Media intake**: `storeMediaAsset` (host inMemorySurfaces / media feature) is
  the single owner of audio bytes; the ADR 0086 pipeline already records results
  via `recordEpisodeResult`. Ingest reuses both — no second audio store.
- **Agent lane**: `agentTools.ts` already registers podcasts agent tools on the
  ONE chat (`registerFeatureAgentTool`, sharing the routes' access predicate).
  Ingest agents extend this file + the `feature.podcasts.agents` pack — never a
  new chat surface (single-chat rule).
- **Workflow lane**: the generation pipeline is `generateWorkflow.ts` composing
  `feature.podcasts.nodes.*`. Ingest is a SIBLING pipeline in the same node
  pack, run by the one shared executor. Never a hard-coded builtin.
- **No route collisions**: `…/podcasts/episodes/:id/transcript` and
  `…/public/:orgId/podcasts/:showSlug/:episodeSlug/transcript.(vtt|json)` and
  `…/chapters.json` are new literals under existing prefixes (grep clean).

## Decision

Ship one **ingest/authoring lane** in three phases, all under the existing
`podcasts` toggle:

### Phase 1 — Published transcripts (`<podcast:transcript>`)
- Public route `GET …/:episodeSlug/transcript.vtt` (WebVTT with speaker voice
  tags, derived from the transcript Document's turn structure) + `transcript.json`
  (the Podcasting 2.0 JSON format). Published-episode gate + uniform 404 +
  `Cache-Control` mirroring `feed.xml`.
- Feed: `<podcast:transcript url="…" type="text/vtt"/>` (+ `application/json`)
  per item, emitted only when the episode HAS a `transcriptDocRef` — no tag
  without data (the XP-R2-4 honesty rule).
- Episode page projection: a transcript panel on the public episode JSON +
  prerender (readable + SEO; Apple/Descript both surface transcripts inline).
- **Derivation is at read time from the Document** (no copied text on the row);
  a deleted/erased Document drops the tag and the route 404s — erasure reaches
  the public lane by construction.

> **CORRECTED 2026-12-19 (release manager session 76):** the transcript Document
> carries no timings. It is plain `**Speaker:** text` turns, and an `EpisodeClip`
> had no duration, so neither timed format could be "derived from the turn
> structure" without inventing times. Timings are now **measured per clip at
> publish**: an optional `durationSeconds` on each `EpisodeClip`, set by the
> publish route from the stored clip audio (the same choke point and caps as the
> episode's `durationSeconds`), never by a run. The timed formats are **left out
> unless they line up exactly**: the same number of turns as clips, the same
> speaker at every index, every clip measured, the transcript not truncated, and
> the clip total within max(2 s, 2%) of the enclosure's measured duration. Any
> miss is a 404 and no feed tag. The untimed text already rides the episode JSON
> and prerender (PODU-1, ADR 0603 §4), so the "episode page projection" bullet
> above was already shipped. The text is still read only through
> `getPublicEpisodeTranscript`, so the toggle, kind, tenant and erasure behaviour
> above holds unchanged. This is a correction of the mechanism, not a reversal of
> the phase.

### Phase 2 — Chapters (`<podcast:chapters>`)
- `GET …/:episodeSlug/chapters.json` (Podcasting 2.0 chapters JSON) derived from
  the outline Document's segments + clip offsets. The mix step already knows
  each clip's duration (`durationSeconds` shipped in R2); cumulative offsets
  give `startTime` per segment without new stored state. Emit the feed tag only
  when derivable.
- If clip offsets prove unavailable for older episodes, the tag is simply
  absent for them — no backfill fabrication.

> **CORRECTED 2026-12-19 (release manager session 76):** the outline's segments
> cannot be mapped to clip offsets as written: transcript turns do not record
> which outline segment they belong to. P2 therefore adds a **segment index on
> each turn** (written by the `transcript` node) and computes `startTime` from
> the per-clip durations P1 measures. Episodes generated before that change get
> no chapters (absent, never backfilled). The same exact-alignment rule as P1
> applies.
>
> **Implementation note (2026-12-19, P2):** the segment index rides each
> `EpisodeClip` as `segmentIndex` (the transcript node keeps a 1-based `segment`
> per turn only when every turn has one, in range, never going backwards and
> covering every segment; `synthesize` copies it onto the clip; the run-lane
> surface stores it only as an integer 0–999). Chapter titles are the outline
> Document's top-level bullets, read through the same public Document read as the
> transcript (documents toggle, `podcast-outline` kind, tenant + org, erasure).
> The outline parser exists twice, in the node pack (the numbering the model
> sees) and in the backend (the titles), and a parity test pins them equal.
> `chapters.json` is served by P1's route, whose last segment is now constrained
> to `transcript.vtt | transcript.json | chapters.json`, so the ADR 1185 ISO-10
> census count does not grow. Episodes from before the pack bump have no
> segment numbers and get no chapters (absent, never backfilled).

### Phase 3 — AI ingest (agent + nodes on the ONE chat)
- Node pack additions (`feature.podcasts.nodes.*`): `ingest-audio` (URL/media
  ref → stored Media asset + duration probe), `transcribe` (speech-to-text via
  the provider adapter seam — BYOK, same posture as speech synthesis), and
  reuse of existing summarize/outline nodes to draft title/description/chapters
  from the transcript.
- Chain pack (RFC 0013): `ingest` pipeline — intake → transcribe → draft
  metadata → **human gate** (the episode stays draft; publishing remains the
  operator's explicit act) → `recordEpisodeResult`.
- Agent pack: an "Episode producer" persona whose tools start/steer the ingest
  run through the existing chat (`?agent=` deep-link from the studio), per the
  ADR 0058 agent+nodes pattern. Model output reaches durable state only through
  the run's validated envelopes + the human gate (LLM-EXCHANGE rules; new tools
  get tracker rows in `docs/steward/LLM-EXCHANGE-AUDIT.md`).

> **DECIDED 2026-12-19 (user, given in release manager session 76):** Phase 3
> starts with **uploads only**: no URL ingest, so no new egress in its first
> build. It is gated by a dedicated **`podcasts-ai-ingest`** toggle, **default
> OFF**; turning it on in production is the user's call. URL ingest comes later,
> through the existing egress checks (`assertEgressAllowed` in
> `host/egressPolicy.ts` plus `host/webhookEgressGuard.ts`). Every model or
> transcription call goes through the BYOK resolver and the existing provider
> seam; no new client. (Also note: "validated envelopes" above predates ADR 1007,
> which deleted the AI Envelope; the lane is structured output with a
> `responseSchema` plus the human gate.)

> **CORRECTED 2026-12-19 (P3a, while building) — the node list above changed, and
> one step is stricter than written.**
> - **No `ingest-audio` node.** Uploads only means the audio is already a stored
>   Media asset (the existing `media/upload` route). The start door (P3b) checks
>   the asset is the tenant's own audio and creates the episode with it as its one
>   clip and its audio (`createIngestEpisode`). The duration is measured at publish
>   (P1), as for every episode.
> - **`transcribe` is `ingest-transcribe` on `ctx.callTranscriber`** (RFC 0106 §B,
>   the finite host-asset `audio.url` path). It resolves the bytes from tenant
>   storage and refuses any other URL, so there is no fetch and no new egress. The
>   model call is the host's existing `callAI` path with the workspace's key
>   resolution. No new client.
> - **Nothing durable before the gate.** The plan had transcribe write the
>   transcript and only the metadata wait for the gate. Now `ingest-transcribe` and
>   `ingest-draft` only output; `ingest-apply` writes the transcript Document, the
>   outline Document and the title and description, and it refuses without an
>   approval input, so the gate is enforced in the node, not only by the chain.
> - **A dedicated `ingest-draft` node, not the existing outline node.** That node
>   is grounded on a notebook. The draft is one closed-world `responseSchema`
>   (`INGEST_DRAFT_SCHEMA`, also printed into the prompt), one repair, then a typed
>   `podcast_draft_invalid`.
> - **What an ingested episode does NOT get, by P1/P2's own rule:** no
>   `transcript.vtt`/`.json` and no `chapters.json`. It has one clip and an untimed
>   transcript, and those files exist only when times line up exactly. Its
>   transcript shows on the public episode page once published, like any
>   episode's, and its chapters are the outline Document.
> - **Limits stated, not solved here:** `media/upload` caps a file at 8 MiB (about
>   8 minutes at 128 kbps), so this lane takes short episodes until that cap is
>   raised (a separate decision). The transcript also rides the run log (the
>   transcriber's `voice.*` events and the node outputs) under the run log's own
>   retention and erasure. The transcription provider default is
>   `callTranscriber`'s (open question 1 is unchanged).
> - **Erasure and export:** no new store. The episode row gains `source`; its
>   drafted `title` and `descriptionOverride` are subject text now (they come from
>   someone's recording), so the CAT-11 eraser blanks and the exporter lists them
>   when they mention the subject, for every episode.

> **CORRECTED AGAIN 2026-12-19 (P3a review, #7132) — three fixes.**
> - **The approval is the apply node's own, bound to the exact draft.** A
>   `core.approvalGate` node hands on only the approver's resume value, so on a
>   diverged replay or fork (the WFAWF-24 class: a recorded approval next to a
>   freshly re-drafted `ingest-draft`) nothing tied the approval to the draft it
>   was given. `ingest-apply` now asks through its own `ctx.suspend` (kind
>   `approval`), with the resume key `podcast-ingest-approve:<sha256 of the
>   canonical {draft, transcript}>`. The host serves a resolution only to a suspend
>   with the same key (`makeSuspendFn`, and the pack worker's mirror), so an
>   approval for draft X can never let draft Y through: apply asks again and writes
>   nothing. (On a `replay` fork apply is also replay-served, being
>   `side-effectful`, and the run lane refuses a run that is not the episode's
>   claimed run; the key is the guarantee that does not depend on either.) The
>   P3b chain therefore has no separate gate node. The `approval` input is gone.
> - **One audio rule, ADR 1211 D5.3.** `ingestAudioAccess` (`podcastsAccess.ts`)
>   is shared by `authorizeIngest` and the P3b chat tool: this tenant's `audio/*`
>   asset; stamped for the workspace root, the episode's org or unstamped; and a
>   project-owned upload only in that project's org, and only from the episode's
>   own project, which the run's person may write. Before this, the run lane checked
>   only tenant and type, so an org-A run could transcribe org B's or a private
>   project's audio.
>
>   > **CORRECTED 2026-12-20 (review of `0707cabd0b`):** the first fix also accepted
>   > a project-owned upload from ANY project the person could read. That is wider
>   > than media's copy rule (`media/surface.ts`, D5.3: no project other than the one
>   > named, plus the inherited-project write check), and it exposed data: the public
>   > episode routes check only the tenant, so a reader of private project B who
>   > could write an episode in A could make B's audio public. The helper now
>   > accepts the home project only and calls media's own `resolveAssetOwnerSubject`
>   > for the write check (a reader of the home project is refused too).
> - **Only a canonical serve path is stored.** The helper accepts only a
>   root-relative `/host/openwop-app/assets/<token>` (an absolute URL whose tail
>   names a real token is refused) and returns the URL rebuilt from the token;
>   `createIngestEpisode` refuses anything else, because the Studio player renders
>   the stored value.

## RFC verdict

**Host work only — no OpenWOP RFC.** `<podcast:transcript>`/`<podcast:chapters>`
are Podcasting 2.0 RSS vocabulary (external standard), not OpenWOP wire. The
ingest chain rides RFC 0013 as-is; transcription rides the existing provider
adapter seam (RFC 0105 precedent for synthesis). No capability advertisement
changes.

## Alternatives weighed

- **Copy transcript text onto the episode row** — rejected: dodges Document
  versioning/retention/erasure (ADR 0560's snapshot-copy lesson) and duplicates
  an owner.
- **Auto-publish ingested episodes** — rejected: publishing is the editorial
  gate (ADR 0390); model-drafted metadata must pass a human gate.
- **A bespoke "ingest wizard" UI with its own AI textarea** — rejected by the
  single-chat rule; the chat + agent pack is the drivable surface, the studio
  deep-links to it.
- **Whole-file transcript upload for external audio without transcription** —
  kept in scope as the trivial case of Phase 3 (`transcribe` skipped when the
  operator supplies a VTT); not a separate lane.

## Open questions

1. Transcription provider default: managed key vs BYOK-only (search ADR 0494
   found no defensible zero-config default for search; audio likely lands the
   same way — assume BYOK-only until a managed deal exists).
2. VTT speaker labels: persona names vs voice ids (privacy: persona names are
   operator-authored content, safe; assume persona names).
3. Chapters for generated episodes predating durationSeconds: absent vs
   re-mixable (assume absent; re-mix is operator-triggered).

## Deferred (named)

- PR2-8 embeddable player — separate surface, own ADR if pursued (unchanged
  from R2).
- Soundbites (`<podcast:soundbite>`) / value tags — no catalog evidence they are
  leader-differentiating; out of scope.

## Phased implementation record

| Phase | Status |
|---|---|
| 1 transcripts | in review (2026-12-19): per-clip durations at publish, `transcript.vtt` / `transcript.json`, `<podcast:transcript>` only when aligned |
| 2 chapters | in review (2026-12-19, stacked on P1's PR): transcript node numbers each turn's outline segment (pack 1.4.0), clips carry `segmentIndex`, `chapters.json` on P1's route, `<podcast:chapters>` only when valid |
| 3a ingest run lane | in review (2026-12-19, stacked on P2's PR): sub-toggle `podcasts-ai-ingest` (OFF); `ingest-transcribe` / `ingest-draft` / `ingest-apply` nodes (pack 1.5.0); `authorizeIngest` + `applyIngestDraft` on `ctx.features.podcasts`; `createIngestEpisode`; erasure and export cover an episode's title and description |
| 3b ingest chain + agent | in review (2026-12-19, stacked on P3a's PR): chain `podcasts.ingest` in `core.openwop.workflows.podcasts` 1.2.0 (transcribe → draft → apply; apply's own review, keyed to the exact draft and transcript, gates the write, per the P3a review fix), resolved by id through `chainBackedWorkflows`; the Producer's chat tool `openwop:podcasts.ingest` (agents pack 1.0.4) taking only this tenant's uploaded audio, through the same `ingestAudioAccess` call as the run lane and stored as the canonical serve path; Retry re-runs an ingested episode's own chain behind the sub-toggle; the Studio's "Bring in a recording" uploads the audio owned by the project and opens the Producer in the one chat with the link staged (en, es, fr, pt-BR) |

> **CORRECTED 2026-12-19 (P3b build):**
> - **Chat attachments cannot carry the audio.** An attachment over 256 KB uploads
>   and reaches the turn as a `file` part with a URL, and dispatch refuses an audio
>   `file` part for every provider but Gemini (`unsupported`). So the door is the
>   Studio's "Bring in a recording": it uploads through the one `media/upload` path
>   with the project as owner (ADR 1211) and opens the ONE chat on the Producer with
>   a staged composer draft naming the link (`chat/composerSeed`). No second chat.
> - **The tool takes an asset, not a URL.** `openwop:podcasts.ingest` calls the run
>   lane's own `ingestAudioAccess` (P3a review fix; ADR 1211 D5.3), with the target
>   project as the home project: only a root-relative serve path, this tenant's
>   `audio/*`, the workspace root or the target org, a project-owned upload only from
>   that project, which the caller may write (corrected 2026-12-20, see P3a's note).
>   It stores the URL rebuilt from the
>   token, never the model's string. Anything else is one answer, `audio_not_found`.
> - **No separate gate node.** The P3a review moved the approval into `ingest-apply`
>   (bound to the exact draft by its resume key), so the chain is transcribe → draft
>   → apply.
> - **The target needs no sources.** An ingested episode only owns Documents in its
>   project, so `ingestTargetAccess` asks write in the org and read on the project,
>   not ADR 1115 D4's "has sources" rule for generation.
> - **Retry follows the episode's source.** An ingested episode re-runs
>   `podcasts.ingest` (behind the sub-toggle), never `podcasts.generate`.

