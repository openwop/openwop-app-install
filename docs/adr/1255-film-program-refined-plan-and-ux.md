# ADR 1255 — Film program: the refined, browser-first plan and its UX

Status: Accepted (2026-12-20). Planning only; no code. · **Addition 2026-12-22: accepted, phases open** (film formats and release checks)

> **DECIDED 2026-12-20 (user):** Accepted. It sequences ADRs 1126–1130, which the user
> accepted on 2026-12-18/19, and its one question (Q1, batch render) was answered on
> 2026-12-19. Prior Status line, kept for the record: "Proposed (2026-12-19)."

The original status paragraph, kept as written: Refines ADRs 1126, 1127, 1128, 1129
and 1130, which the user accepted on 2026-12-18/19, as one sequenced program on ADR 1240
(browser-first). It composes ADRs 1207–1209 (film contract, already largely built), 1246
(Campaign Studio guided flow), 1131 (sole-admin self-approval), 1134 (run admission
preflight) and 0073 (`EmbeddedChatPanel`). The one question for the user (Q1, batch
render) was answered the same day; see the note below.

> **DECIDED 2026-12-19 (user, release manager session 76):** "Big batches trigger the server job." Batches of up to 12 episodes render in a
> resumable browser queue. A batch bigger than that is the trigger to build the server render
> job (1127 R3/R4, 1240 P4). Q1 below is closed.

## Why this ADR exists

The user's decisions (`.git/probes/adr-triage/DECISIONS.md`, 1126–1130 and the "MERGED
2026-12-19" block):

- accept 1126 P0–P6 as written, sequenced browser-first on ADR 1240, starting with P0
  (FilmProduction + `film.from-brief`) alongside ADR 1246;
- revise 1127 to browser-first, keeping RenderRequest, `renderCore`, captions and the meter,
  with the ffmpeg job as a future option that has a trigger, and folding in the 1207–1209
  obligations;
- accept 1128 rebased on 1240 (browser decode, 1240 P2 landing with it, the FilmSpec audio
  field here);
- accept 1129 after 1126 P0 and the 1127 browser render, and 1130 last;
- run an `/architect` pass, then a `/feature-refinement` pass, before any film build;
- **"Make sure it is amazing UX."** UX is a hard requirement.

The five ADRs were written on 2026-11-15, against a job-plus-browser renderer and before the
guided flow (1154/1246) and the film contract work (1207–1209). This ADR records what the two
passes changed, the build order, and the UX each screen must meet. The five ADRs carry dated
decision notes that point here. Their original text is kept as the reasoning trail.

The architect notes are in `.git/probes/adr-triage/film-architect.md`. They are local to the
release machine; the findings that matter are restated below.

## Boundaries audit (origin/main `bba90ef223`, 2026-12-19)

| Concern | Measured | Consequence |
|---|---|---|
| Film contract | 1207 P1–P3 built (8db6618869, 88645fba49, reversal in `contracts/filmPerformance.ts:7-12`); 1208 T1/P1/P2/P3/P5-host built (f9e2d4fe98, 05cc8004f2, 7ceea942da, 3651db9763, 4cd1d2e8ae); 1209 not built (`contracts/films.ts` has no `branch`/`linearFilm`) | `renderCore` builds on a contract that already has delays, holds, reversal, scene renderers and transitions. Detail branches are not yet in it. |
| Audio analysis | 1240 P1 built (`contracts/filmAudio.ts`, `frontend/react/src/features/films/filmAudioDecode.ts`) | Beats, onsets and the per-frame envelope already exist; 1128 wires them to a stored track. |
| `film-creative` | `grep -rn film-creative backend/typescript/src packs frontend/react/src` finds nothing | Net-new package; no route collision under `/host/openwop-app/film-creative/*`. |
| Campaign Studio | Six `hubTab: { hub: 'campaigns' }` routes (`frontend/react/src/features/campaign-*/routes.tsx:27-28`) that ADR 1154 P6 retires; the Create step lists channels from `CAMPAIGN_CHANNELS` (`backend/typescript/src/features/campaign-brief/types.ts:16`, five channels); channel chains `campaign-studio.channel.<channel>` (`campaign-channels/channelWorkflows.ts:38`) | The film surface plugs into Create as a sixth channel. It is not a seventh hub tab (D2). |
| Media | Inline upload cap 32 MiB decoded (`features/media/routes.ts:80`); no chunked or signed upload anywhere; per-org cap already configurable as `OPENWOP_MEDIA_ORG_MAX_BYTES` (`media/mediaService.ts:411`); `video/mp4` allowed (`host/allowedUploadMime.ts:42`), `text/vtt` and SRT not | Browser exports need a chunked upload (D5). Captions need MIME entries (D5). 1126's new cap variable is dropped. |
| TTS | MiniMax and OpenAI request MP3 (`providers/dispatchSpeech.ts:125`, `:186`); Google wraps PCM to WAV (`:277`) with `pcmToWav` (`:223`) | Narration asks for WAV, so headless runs stay pure (D4). |
| Suspend | `SuspendKind` includes `'external-event'` (`executor/suspendSignal.ts:19`); `ctx.suspend` precedent in `host/connectionInterrupt.ts:108` | The render node suspends on an existing kind. No wire change (D3). |
| Run preflight | ADR 1134 built (`host/runPreflight.ts`, chain `requiresFeatures` in `workflowChainPackLoader.ts`) | 1126 D1's "no silent half-on state" rides it unchanged. |
| Chat | `frontend/react/src/chat/EmbeddedChatPanel.tsx` (ADR 0073, implemented) | The Director panel in the workspace is this component. There is no second chat. |
| Chain packs | Feature chains ship as `examples/workflow-chain-packs/<name>` (`campaign-channels`, `creative-briefs-reel`); `core.openwop.workflows.*` are registry-installed only (CLAUDE.md, ENG-PACKS-1) | The film chain pack is `examples/workflow-chain-packs/film-creative` (D6). |

## Decision

### D1 — Browser-first, with one render contract and two possible fulfillers

The browser is the renderer. The Cloud Run job (1127 D2) is a **future second fulfiller of
the same RenderRequest**. It is not a second design.

- **Render node.** `feature.film-creative.nodes.render` validates the approved cut, reserves
  frames on the meter (1127 D5) and writes the RenderRequest. It then suspends with
  `ctx.suspend({ kind: 'external-event', key: 'film-render:<requestId>' })`.
- **Who renders.** A person with `workspace:write` on the production renders it in their tab,
  from the workspace or the Inbox item. The film-creative render-result route resumes the run
  only after the upload is admitted (D5). A future job would resume the same key.
- **Replay and fork.** The RenderResult is recorded on the run. Replay and fork read it
  verbatim and never re-render.
- **Timeout.** A request nobody renders within its TTL (default 7 days, operator setting)
  expires typed (`render_request_expired`) and releases its reservation. A person can re-issue
  it from the workspace. It is never re-issued automatically.
- **The job's trigger.** Build 1127 R3/R4 (and 1240 P4) when any one of these holds:
  1. a batch of more than 12 episodes is needed (DECIDED 2026-12-19 (user, release manager session 76); Q1);
  2. the R5 browser measurement fails its bar: a supported desktop browser cannot encode a
     180 s film in all three formats within about 3× real time, or AAC encode is missing on a
     browser an adopter's users need;
  3. an adopter needs renders with no person present (1126 P8 public catalogs);
  4. a headless run must analyse compressed audio (1240 P4).
  Until then `OPENWOP_FILM_RENDERER` is not read, and `/readiness` reports `film-render:
  browser`.

### D2 — Where film lives in the product: a Campaign Studio channel plus its own workspace

1126 D4's Film **hub tab** is withdrawn. The hub's six tabs are what ADR 1154 P6 retires, and
ADR 1246 D3 makes the Create step the one place a channel's work starts.

- **Channel.** `film` joins `CAMPAIGN_CHANNELS`. Its chain, `campaign-studio.channel.film`, holds
  `film.from-brief` as a sub-chain (CLAUDE.md: "workflows can hold workflows"), with one
  production per selected persona. The brief's channel config enables it.
- **Gating.** The channel is listed only when `film-creative` is enabled for the tenant. The
  chain's `requiresFeatures` makes ADR 1134 preflight refuse it before any provider call.
- **Workspace.** A production opens in its own route, `/film-creative/:productionId`. That works
  for productions with no campaign (an adopter source such as KickTodo's challenge days).
- **Entry points, no new nav entry:** the Create card (ADR 1246 D3 "Generate"); a "Films" card in
  the Studio home library (ADR 1246 D7); the Creative Briefs "Reel" action (1126 D6); and the
  chat. The productions list at `/film-creative` is reachable from the library card and from the
  workspace's breadcrumb.

### D3 — The production workspace is one screen with a stage rail

One fullbleed screen, `/film-creative/:productionId`, with a stage rail. Inner views use the
`view` query param, never `tab` (CC-HUB-1). The stages are **Story · Voice · Look · Captions ·
Review · Export**, in that order. The rail shows each stage's state, as the campaign step rail does
(ADR 1154 P3). Section "UX" specifies each view.

The existing `FilmEditorPage` (a 68-line canvas editor) stays the canvas-level tool for hand-built
films. The workspace writes the production's `canvas.film` through the canvas factory, as 1126 D1
says, and never forks the contract.

### D4 — Audio stays headless-pure: WAV from TTS, canonical WAV for takes, one mixer

- **TTS.** `dispatchSpeech` gains `audioFormat?: 'mp3' | 'wav'`, default `'mp3'` so every current
  caller is unchanged. Film narration asks for `'wav'`. Each provider has a PCM or WAV output
  (MiniMax `audio_setting.format`, OpenAI `response_format`, ElevenLabs `pcm_*`), wrapped by the
  existing `pcmToWav`. A provider that cannot return WAV fails typed
  (`speech_format_unsupported`) and never silently returns MP3.
- **Recorded takes.** These are decoded in the browser at record time (1240 D2) and stored as
  canonical 48 kHz mono 16-bit WAV, with the original kept for lineage. The canonical PCM hash
  is the clip's lineage source (1128 D3).
- **Result.** Every narration clip is WAV. Duration, verification input, canonicalisation and
  analysis all run headless on 1240 D3's pure decoder. Nothing in the narration lane needs ffmpeg
  or a job.
- **One mixer.** `contracts/filmMix.ts` is pure TypeScript over PCM: beat offsets, gain, fades,
  sidechain ducking and EBU R128 integrated loudness to a target (default −14 LUFS for social, an
  operator setting). The browser decodes music (1240 D2); the mixer does the rest. It replaces
  1127 D3's "ffmpeg graph in the job vs JS ducking in the browser" and 1128 D4's two-backend parity
  test. A future job reuses it, with ffmpeg used only to decode.

### D5 — Uploads big enough for a film, and caption files Media accepts

- **Chunked upload, owned by `media`** (the only upload owner; no film-specific path):
  1. `POST /host/openwop-app/media/uploads` opens a session `{contentType, totalBytes, sha256}`
     and reserves the bytes against `OPENWOP_MEDIA_ORG_MAX_BYTES`, refusing typed
     (`media_quota_exceeded`) up front.
  2. `PUT …/uploads/:sessionId/parts/:n` takes parts of 8 MiB or less, idempotent per `n`.
  3. `POST …/uploads/:sessionId/complete` assembles the parts, recomputes sha256, checks magic
     bytes (ADR 0818), and creates the asset.
  4. A mismatch is `upload_integrity_failed`, a missing part `upload_incomplete`. Sessions expire
     after 24 h and their reservation is released.
  Route tests run over HTTP (`createApp` + cookie jar), with a sabotage witness for the integrity
  check.
- **Bitrate ceilings** per format keep files near 25–45 MB for 180 s (1080p H.264 at about
  1.5–2 Mbit/s, AAC 128 kbit/s). The ceilings are operator settings, measured in R5.
- **Caption MIME.** `text/vtt` (sniffed by its `WEBVTT` header) and `application/x-subrip`
  (sniffed by an index line followed by a `-->` line) join `host/allowedUploadMime.ts`.

### D6 — Corrections to the five ADRs (recorded as notes in each)

| ADR | As written | Now |
|---|---|---|
| 1126 D1 | Film Director in `vendor.openwop-app.campaign-studio.agents` | Own pack, `vendor.openwop-app.film-creative.agents` (D7). Film sources are pluggable, so the agent must not depend on Campaign Studio. |
| 1126 D3 | Chain pack `core.openwop.workflows.film-creative` | `examples/workflow-chain-packs/film-creative` (the registry-only namespace is not in `DEFAULT_PACKS`) |
| 1126 D4 | Film hub tab, `hub: 'campaigns'` | Withdrawn; a `film` channel on Create plus the workspace route (D2) |
| 1126 D4b | New `OPENWOP_MEDIA_MAX_BYTES_PER_ORG`, citing `mediaService.ts:232` | The existing `OPENWOP_MEDIA_ORG_MAX_BYTES` (`:411`) |
| 1126 RFC verdict | `/v1/host/openwop-app/*` | `/host/openwop-app/*` (`/v1` is retired) |
| 1126 P3 | Cloud Run job + browser export | Browser export; the job behind D1's trigger |
| 1127 D2/D4 | Job backend, `OPENWOP_FILM_RENDERER` | Future fulfiller (D1); the variable is reserved and not read |
| 1127 D3 | Browser mix in JS beside an ffmpeg mix | One pure mixer (D4) |
| 1127 D3 trust | Final-files review mandatory for browser exports | Now applies to every export, as the Release step (UX §6) bound to the approved `specHash` and each file's sha256 |
| 1127 R5 | Measure the job | Measure the browser (Chromium, Safari, Firefox; see D1 trigger 2) |
| 1128 D1 | TTS clip of any format | WAV for film narration (D4) |
| 1128 D3/D4 | Canonicalise in the job or the browser; two-backend mix parity | Canonical WAV at record time in the browser; one mixer |
| 1129 D4 | Derivatives in the job or the browser | AI derivatives at the provider (`dispatchImages`); crop and extend in the browser; nothing in the API process |
| 1130 D4 | Batches render on the job only | Up to 12 episodes in a resumable browser queue; more than 12 triggers the job (Q1, decided) |

### D7 — AI through the one chat

- **Agent pack** `vendor.openwop-app.film-creative.agents` contains one agent, the **Film
  Director**. Its prompt is generated from or test-pinned to the beat rules (1126 D2) and the tool
  ids (`promptCatalogParity.test.ts`, `agent-prompt-tool-ids.test.ts`).
- **Chat-time tools** (`registerFeatureAgentTool`; each shares its route's access predicate and
  fails empty without an acting user). None is added to the ADR 0315 default-on baseline.
  - `film.get-production` and `film.list-productions`: read before write.
  - `film.get-source`: resolves the production's `FilmSourceRef`, so the agent quotes the
    approved text.
  - `film.start-from-brief`: starts the chain. Writes stay on the run's replay record.
  - `film.propose-beats`: writes a **draft revision** only. It is validated closed-world against
    the beat rules (exact `sourceQuote` substring, 1–12 beats, length and reading-rate bounds).
    Invalid output is a typed failure with one error-fed repair, never a placeholder.
  - `film.request-alternatives`: hooks, titles and beat copy through `campaign-channels`
    `generate` `refineOp` (1129 D3).
  - **No tool approves, renders, releases, exports or publishes.**
- **Node pack** `feature.film-creative.nodes` holds the nodes 1126 D3, 1127, 1128, 1129 and 1130
  list, plus `render` (D1) and the 1240 P3 headless analysis node (WAV, per D4).
- **Surfaces.**
  - The workspace's **Director** side panel is `EmbeddedChatPanel` scoped to the Film Director,
    with the production id in its empty state. It inherits the BYOK gate and the session.
  - The Create card's "Ask the Film Director" deep-links `/?agent=<film-director>&production=<id>`.
  - Campaign Studio's Creative Director gets `film.get-production` (read-only), so it can comment
    on a film.

### D8 — Toggle and admin UI

- **Toggles.** `film-creative`: ON by default, bucket `tenant`, category `Marketing`. `films`
  flips to ON by default, as 1126 D1 says (user-accepted). The white-label "Upgrading from" block
  must say both. Turning `film-creative` on in `FeatureTogglePanel` uses the existing bundle
  `dependsOn` closure rule; there is no film-specific enable path.
- **Admin "Film" settings** sit in the feature's admin section and are tenant-scoped, with
  `workspace:admin` to change them:
  - default voice per locale, from the RFC 0105 catalog, with a 5-second preview;
  - caption style (font, size, background, position) on brand tokens, previewed in all three safe
    zones;
  - loudness target;
  - the review approvers (ADR 0899 named approvers; ADR 1131 for a sole admin);
  - the render allowance used today against the cap (read-only; the cap itself is the operator's
    `OPENWOP_FILM_RENDER_FRAMES_PER_DAY`).
- **Readiness.** `/readiness` reports `film-render: browser`, the TTS provider per locale, and
  whether STT verification is available.

### D9 — RBAC, replay and the RFC gate

- **RBAC.** As 1126 D5: read is `workspace:read`; create, edit, narrate, render and upload are
  `workspace:write`; approve and release are named approvers only (ADR 0899, ADR 1131).
  - Render-result upload is accepted only from a `workspace:write` member of the production's
    tenant and org, against a live RenderRequest. Its token is single-use, bound to the
    reservation, and expires with the request.
  - Every route is `featureRoute` + `requireFeatureEnabled('film-creative')`, IDOR-guarded and
    fail-closed.
- **Replay.** Paid calls write reuse receipts (1128 D5). The RenderResult and the release decision
  are recorded on the run. A fork reads the parent's receipts and results and pays again only
  for inputs that changed. Nothing new is stamped on `run.metadata` beyond the campaign run tag
  for channel runs.
- **RFC.** **Host extension, no RFC.** `external-event` is an existing suspend kind, all routes
  are `/host/openwop-app/*`, FilmSpec stays host-local (ADR 1075), and TTS rides RFC 0105.

## Build order

Already on main: 1207 P1–P3, 1208 T1/P1/P2/P3/P5-host, 1240 P1. Each wave is one or more
per-PR-bar PRs sent READY to the openwop-app release machine, backend before frontend. The ids
in brackets are the original phase ids.

| Wave | Scope | Phases | Depends on | Gate |
|---|---|---|---|---|
| W0 | `film-creative` package; both toggles; FilmProduction store; `registerFilmSource` + the `campaign-brief.kernel` resolver; REST read/create; productions list and workspace shell with designed empty, loading and error states | [1126 P0] | — (runs alongside ADR 1246) | route tests: toggle, RBAC, IDOR; dependsOn-closure enable |
| W1 | Story, outline, pacing and evidence nodes; `film.from-brief` to the review gate (captions-only draft); Story view (beat board); chain pack `examples/workflow-chain-packs/film-creative` | [1126 P1] | W0 | beat-rule validation both sides; sabotage witness on the exact-quote rule |
| W1∥ | `contracts/filmRender.ts`, `renderCore`, captions module, `linearFilm` (identity until 1209 P1), `filmTimeline` / narration timing, `phase` + transition composites in the frame state | [1127 R0] + [1207/1208 P4/1209 P3 obligations] | — | evaluator parity; byte-identical existing fixtures |
| W2 | Canvas rasteriser + its fit diagnostics + bundled fonts; the workspace preview switches to it; scene renderers via OffscreenCanvas; `scene_renderer_unavailable` / `scene_renderer_drift` refusals | [1127 R1a] + [1208 P4 browser half] | W1∥ | SSIM against the DOM stage on fixed films |
| W2∥ | Clip contract; `dispatchSpeech` `audioFormat:'wav'`; narrate node; FilmSpec `audio` field + analysis sidecar (1240 P2); Voice view | [1128 N0] + [1240 P2] | W0 | existing callers byte-unchanged; films without `audio` byte-identical |
| W3 | Recorded takes (canonical WAV at record time, DTQA-020 WAV fix); `verify-take` + WER + the unverified-clip gate rule; reuse receipts + fork reuse + retention | [1128 N1, N2, N3, N4] | W2∥ | fork pays nothing for unchanged clips (route test with a counting provider) |
| W4 | `contracts/filmMix.ts`; browser encode (codec gate, WebCodecs, MP4 mux to OPFS, burn-in); `media` chunked upload; caption MIME; render node suspend/resume; render meter; Review and Export views; the Release step | [1127 R1b, R2] + [1128 N5] + D5 | W2, W3 | HTTP tests for admission and release with sabotage witnesses; **R5 browser measurement** |
| W5 | Export finished state; Film Director agent pack + tools + Director panel; `film` channel on Create; Creative Briefs reel deprecation; 1240 P3 headless analysis node | [1126 P4] + [1240 P3] | W4; ADR 1246 P5 (Create cards) | agent prompt parity; production browser walk |
| W6 | Assists: theme, scene library, blocks, image dimensions → starters → copy rewrite → beat images → derivatives | [1129 A0–A4] | W5 | 1129's own gates |
| W7 | Series: store + view → episode chain → cadence stack → batch (S3: a resumable browser queue for up to 12 episodes; a bigger batch triggers the job, per Q1) | [1130 S0–S3] | W5 (W6 for intro/outro scenes) | 1130's own gates |
| Later | Job fulfiller [1127 R3/R4, 1240 P4] on the D1 trigger; import a finished video [1126 P7]; public delivery [1126 P8] | — | trigger | — |

**Release 1 = W0–W7** (1126's "P0–P6"). W1∥ and W2∥ run beside W1 and W2. They are pure
contract work on different files.

## UX

UX is a hard requirement (user, 2026-12-19). Every screen below meets the app's bar: the
`ui/` cohesion layer (`.surface-card`, `.chip`, `.action-bar`, `<Notice>`, `<StateCard>`),
Lucide icons and no emoji, tokens only, dark-mode parity, the four locales, keyboard access,
`prefers-reduced-motion`, and WCAG 2.2 AA. Each screen designs its empty, loading and error
states; none is left to a default.

**Benchmark.** Descript, Synthesia, HeyGen, Canva (video editor + Magic Resize), CapCut, Adobe
Express, InVideo AI and Frame.io (review). The patterns below are reconstructed from these
products' public behaviour as of mid-2026, from knowledge, not from screenshots taken in this
pass. A `/upgrade-ux` pass with captured screenshots runs on W1 and W4 before those screens are
called complete.

**What makes ours best-in-class:**

1. **Every sentence is traceable.** Each beat shows the approved source line it quotes. None of
   the benchmarks ground a script in an approved brief.
2. **Every spoken word is verified before approval.**
3. **The preview is the export,** with the same pixels (D3, architect H6).
4. **All three formats are checked together** before anything renders.
5. **Regenerating never re-pays for what did not change.**

### 1. Productions list — `/film-creative`

- **Flow.**
  - Header: "Films" with a primary "New film". Rows show the poster (the first settled frame),
    the title, the source chip (brief, persona or adopter source), the stage chip ("Story",
    "Voice", "In review", "Ready to render", "Released"), the formats, "Updated", and the owner.
  - Filters: All / In progress / In review / Released, with server-side counts. A series groups
    its episodes under one row that expands.
- **Empty.** A `<StateCard>` with one sentence on what a film is: "A short narrated film from an
  approved brief, in every channel format." It offers "New film" and, when Campaign Studio is on,
  "Start from a campaign". No fake sample productions.
- **Loading.** Skeleton rows at the final row height, so nothing jumps.
- **Error.** A `<Notice>` with a retry. A disabled dependency names the toggle and links an admin
  to it.
- **Benchmark.** Synthesia's and HeyGen's video lists show a thumbnail and status but no stage or
  source. Ours shows where each film is stuck and what it came from.

### 2. New film

- **Flow.** A three-step sheet, not a page:
  1. **Source**: a brief, an approved persona's copy, or an adopter source (resolvers listed by
     `registerFilmSource`), with the source text previewed.
  2. **Shape**: persona(s), locales, formats (16:9 / 9:16 / 1:1, all on by default), target
     length, and a starter (W6).
  3. **Voice**: the locale's default voice with a 5-second preview, or "I'll record it".
  "Create" starts `film.from-brief`. From the Create card, step 1 is pre-filled and the sheet
  opens at step 2.
- **Empty.** No approved brief: the source step says so and links to the Brief step. It never
  offers an unapproved draft.
- **Loading.** The sheet stays responsive. The run starts and the workspace opens on Story with
  live beat progress.
- **Error.** Preflight refusals (ADR 1134) show before the run starts: the disabled toggles,
  missing BYOK keys (`speech_key_missing` names the provider and links the Secrets Vault), or
  `film_source_required` under strict grounding.
- **Benchmark.** InVideo AI and Synthesia "AI video" start from a prompt. Ours starts from an
  approved source, so nothing in the film is invented.

### 3. Workspace — Story view (the beat board)

- **Flow.**
  - **Layout:** the beat list on the left, the live preview in the centre, the inspector on the
    right, and a timeline strip below. Script-first: **edit the words, and the film follows**
    (Descript's model).
  - **Each beat card** shows its title, body, and a **source chip** with the exact quoted line;
    hovering highlights it in the source. It also shows its duration, as reading time now and
    narration time after Voice.
  - **Edits are guarded.** A beat edit that breaks the exact-quote rule is refused inline with the
    nearest valid quote offered, never saved invalid. Beats drag to reorder. Each beat has
    "Alternatives" (W6 rewrite) and "Ask the Director".
  - **Undo and redo** cover every edit (`useHistoryState`), autosave writes a draft revision, and
    the rail shows "Saved".
- **Empty.** While the chain drafts, beats stream in as skeleton cards that fill in place. A
  production with no beats yet says "The story is being drafted from <source>" with the run
  status.
- **Loading.** The preview shows the first settled frame as soon as beat 1 exists.
- **Error.** A failed node shows on its beat with the typed reason and "Try again", which reuses
  receipts. A run failure keeps every drafted beat.
- **Benchmark.** Descript (text-first editing), Synthesia (scene-by-scene script). Ours adds source
  grounding and the rule checks at the moment of editing.

### 4. Workspace — Voice view

- **Flow.**
  - **One row per beat:** the script, the take, a waveform with play, and a chip: Verified, Words
    differ, Unverified (no STT key) or Not narrated.
  - **"Narrate all"** synthesises in parallel with per-row progress. Unchanged beats reuse their
    receipts, and the button says how many are reused ("3 new, 5 reused").
  - **Words differ** shows a word diff (script vs transcript) with "Regenerate" or "Record".
  - **Record** uses a large keyboard-operable button with a 3-2-1 count-in, a level meter, and
    pause and retake candidates marked on the waveform (1128 D3).
  - **Takes.** Every take is kept until approval, so the person can switch back.
- **Empty.** "No narration yet". Offer "Narrate all with <voice>" and "Record my own".
- **Loading.** Per-row spinners. The preview plays the narrated beats already available.
- **Error.** `speech_key_missing` names the provider and links to it. `speech_format_unsupported`
  says which provider cannot return WAV and suggests a voice that can. A failed microphone shows
  the browser's reason and how to allow it.
- **Benchmark.** Descript (word-level transcript, regenerate a word), HeyGen and Synthesia (voice
  per scene). None of them verifies that the take says the script before approval. Ours does.

### 5. Workspace — Look and Captions views

- **Look.**
  - The **format strip** shows 16:9, 9:16 and 1:1 side by side at the current time, with
    safe-zone overlays (ADR 0946). Fit warnings per beat per format (`layout_overflow`) are
    listed with "Jump to beat".
  - Theme from brand (W6), music with beat-snapped cue timing (1240 `snapToBeat`), transitions
    (1208 built-ins).
- **Captions.**
  - Cues listed with their timing, editable inline (still at most 6 words, 42 characters and 2
    lines per cue). Style comes from the admin settings.
  - A per-locale track switcher. "Burn in" is a per-format toggle, previewed live.
- **Empty.**
  - Look: brand theme applied by default. With no brand: "Using the neutral theme", linking the
    Brand settings.
  - Captions: generated from narration, or "Captions appear after narration" when there is none.
- **Loading.** The format strip renders each format progressively.
- **Error.** Fit failures block Review with the list of beats to fix; they are never silent.
- **Benchmark.**
  - Canva's Magic Resize makes the formats but does not check fit.
  - CapCut's auto-captions offer styles but are not tied to verified narration.
  - Ours checks every format before rendering, and its captions come from verified words.

### 6. Review and Release (the two gates, designed as one experience)

- **Review (gate 1, approve the cut)** is an Inbox approval card plus the workspace's Review view.
  - It shows the film playing in the format strip, the script with source chips, the narration
    verification summary ("8 of 8 verified", or the list needing explicit acceptance), the
    caption tracks, and frame-accurate comments on the timeline (Frame.io's model).
  - Approve or Request changes. Requested changes land on the beats they name.
  - An unverified clip needs an explicit, recorded acceptance (1128 D2).
- **Export view (render).**
  - After approval it shows "Ready to render", one button for all formats, and an honest time
    estimate from R5's measurement.
  - Progress shows per format, with frames done and the time left. The tab stays awake, and
    leaving warns that the render stops.
  - A closed tab cancels cleanly; nothing half-written reaches Media. Reopening offers "Render
    again", and each format that finished and uploaded is kept.
  - An unsupported browser is told which browsers work (`browser_codec_unsupported`) before
    anything starts.
- **Release (gate 2, the final files; every export is user-attested).**
  - Each format's MP4 plays inline beside its poster and caption files.
  - Pre-filled automated checks: duration and frame count match, bound to the approved cut,
    loudness within target, captions cover all speech, poster present.
  - With all checks passing it is one action, "Release files". A failing check names itself and
    blocks.
  - The named approver releases. For a sole admin, ADR 1131's audited self-approval applies.
- **Empty.** Nothing to review until the cut is complete. The rail explains what is missing.
- **Error.**
  - `render_result_mismatch`, `upload_integrity_failed` and `render_budget_exhausted` (with the
    remaining allowance and when it resets) each get a sentence and an action.
  - `render_request_expired` offers "Render again".
- **Benchmark.**
  - Frame.io: frame-accurate review.
  - Synthesia and HeyGen: a render queue with a notification, but no approval bound to the
    content.
  - Ours approves the cut, then releases exactly the files that match it.

### 7. Export — the finished state

- **Flow.** Per format: download the MP4, the poster, VTT and SRT. "Download all" gives one zip.
  "Copy embed" is for in-app viewers. Export without publishing is a finished state (1126 D4).
  The rail shows Released, with who released it and when.
- **Empty.** Not applicable; the view exists only after a release.
- **Error.** A missing asset (for example, erased) names itself and offers "Render again" from the
  approved cut, which reuses receipts.

### 8. Campaign Studio Create card (`film` channel)

- **Flow.** The card follows ADR 1246 D3/D4: the core message, the persona films with their stage
  chips, "Generate" when not started, "N waiting in Review", "Open" to the workspace, and "Ask the
  Film Director".
- **Empty.** The channel is off in the brief: "Film is off for this campaign", with "Turn on in
  Brief".
- **Error.** Preflight refusals show on the card before anything spends.

### 9. Series view (W7)

- **Flow.**
  - The template (theme, voice, intro and outro, formats) and the episodes as a board: Planned →
    Drafting → In review → Released. Cadence shows the next card date.
  - Batch shows per-stage progress ("Scripts 12 of 12 · Narration 9 of 12") and one batch review
    per stage, where single episodes can be sent back.
- **Empty.** "No episodes yet". Offer "Import topics" and "New episode".
- **Error.** A batch refused by the meter names the frame shortfall before starting.
- **Benchmark.** No benchmark product has grounded, approval-gated episodic batches. The nearest
  are Canva's bulk create and Synthesia's bulk CSV, both ungated.

### 10. Assists (W6)

- **Theme.** Applies the brand in one click and previews in all three formats.
- **Scene library.** A drawer of saved beats with slot previews; drag to insert.
- **Blocks.** Charts, tables and flows, with data entry and a live reveal preview.
- **Starters.** A gallery with a format-strip preview.
- **Beat images.** Generated in place, with the daily budget shown ("4 of 20 images left today").
- **Empty and error.** Each assist has its own: missing key, budget exhausted, nothing saved yet.
- **Benchmark.** Canva templates and brand kit; Adobe Express brand kit.

### 11. Admin

- **Flow.** `FeatureTogglePanel` shows `film-creative` as "requires Animated films, Media, Brand",
  and enabling it enables the closure. The "Film" settings are D8's list, each previewable.
- **Empty.** Defaults are shown as defaults, never as blank fields.
- **Error.** Saving a voice the provider no longer lists is refused with the current list.

### 12. Chat (the one chat)

- In the main chat, "/film" or the Director deep link opens the Film Director. Its replies cite
  beats by number and link into the workspace. Its proposals arrive as draft revisions the person
  accepts in the Story view.
- In the workspace, the Director panel shows the same agent through `EmbeddedChatPanel`, with an
  empty state that suggests three asks tailored to the stage ("Tighten beat 3 to 12 words", "Give
  me two hook alternatives", "Why is beat 5 flagged in 9:16?").

## Alternatives weighed

| Option | Why not |
|---|---|
| Keep the 1126 hub tab | ADR 1154 P6 removes the hub tabs, and ADR 1246 makes Create the start point. The tab would be built and then deleted. |
| Build the job now ("as written") | The user chose browser-first; the job is a future fulfiller behind D1's trigger. |
| Inline upload with a raised cap | Cloud Run's 32 MiB request limit still applies, and a single 90 MB request is fragile on real networks. |
| Keep MP3 TTS and decode in the job | Puts the job on the critical path of every narrated film. |
| DOM preview, canvas export | Two pixel paths the reviewer cannot tell apart until a file is released. |
| Film Director in the Campaign Studio pack | Couples a pluggable-source feature to one source owner. |

## Open questions

1. **Q1, batch render. DECIDED 2026-12-19 (user, release manager session 76): big batches trigger the server job; batches of up to 12
   episodes render in a resumable browser queue.** The question as asked: Batch series (1130 D4, ~177 KickTodo day-films) were
   written to render on the job, which browser-first defers. Recommendation: a batch bigger than
   the browser can carry is the job's trigger (D1 trigger 1), and batches of up to 12 episodes
   render in a resumable browser queue meanwhile. The alternative is a browser-only queue for every
   batch, with a tab open for hours.
2. Bitrate ceilings and the R5 bar (about 3× real time): set from R5's measurement.
3. Muxer library (1127 OQ3): licence review in W4.
4. The scene library per workspace or per client org (1129 OQ2). Assumed per client org (ADR 0944).
5. A series across personas (1130 OQ1). Assumed per persona.

---

## Addition: a version for each platform, and one set of release checks (CRV-08, CRV-09) — 2026-12-22

Status: Accepted (2026-12-22, user direction: build all planned work). Requirements: CRV-08 (R2, owned by
this ADR's waves W0 to W7), CRV-09 (R3, the film side).

### State on `origin/main` `f3d6e28813`

No wave has started: there is no `film-creative` package in `backend/typescript/src/features` and no
`examples/workflow-chain-packs/film-creative`. **W0 to W7 stay the plan and are accepted for building as
written.** Two things are missing: a 4:5 version, and one definition of "checked".

### F1 — Versions come from the placement table

A film's formats become **placements**: ids from `channelSpecs.json` (`channelSpec(id)`), not a fixed list of
three shapes. The renderer still draws an aspect. It draws each needed aspect once.

- Aspects: 16:9, 9:16 and 1:1 as planned, plus **4:5**. The render contract's aspect list gains `4:5` in W1∥,
  before any film is stored, so nothing migrates.
- `placementsFor(film)` returns, per placement: aspect, longest allowed length, safe areas and file limits, each
  from its spec row and the row's dates (ADR 0946 addition, D12). The Shape step preselects from the channels of
  the campaign brief.
- A film longer than a placement allows is refused **before rendering**, with "Make a shorter version" (W6
  derivatives). A film is never cut automatically.
- Captions and headlines are laid out inside the placement's safe area by the fit diagnostics of W2.
- Export groups files by aspect and lists the placements each one serves.

### F2 — Release calls the shared video check

The Release step (UX §6) calls `checkVideo` from ADR 1313 for each file with its
placements, and shows the result beside this ADR's own checks. Captions come from the film's narration, so they
count as reviewed when gate 1 approved the script. The transcript for the claim check is that script. A
`needs_review` result is decided by the same approver in the same action, and the release approval stores the
check's digest. A later publish of the same bytes to the same placements accepts it and does not ask again.

A film that uses an AI voice, picture or clip is stored with `aiOrigin`, so the file carries the mark and every
publish edge labels it. A film made only of drawn scenes and recorded voices is not labelled AI.

### Matrix, RFC, privacy

No change to the package, toggles, RBAC, replay or RFC verdict. No new store.

### Phases

| P | Where | Acceptance | Tests | Sabotage |
|---|---|---|---|---|
| F1a | inside W1∥ | 4:5 frames are deterministic and in the parity fixtures | W1∥'s evaluator tests | Drop 4:5 from one evaluator |
| F1b | inside W2 and W0's Shape step | A 95 s film for a 60 s placement is refused before a render meter is charged | W0's route tests | Check length after the reservation |
| F2 | inside W4 | Release refuses a file whose captions run past its end; publishing the same bytes does not ask twice | W4's release tests, `adr0945-p3-publish-gate.test.ts` | Bind to the asset id, not the bytes |

F2 needs P1 to P3 of ADR 1313. If W4 is ready first, it ships with its own checks and F2
follows as its own PR.

### Defaults

1. 4:5 on by default? **Only when the brief has a Meta channel.**
2. Alternative refused: crop 4:5 out of 9:16 after export. It cuts captions.
