# ADR 1240 — Films: audio analysis, decoded in the browser first

Status: Accepted (2026-12-10; P1 implemented in this PR, 61fca6917 + 77fc426c1; P2–P4 not started). Proposed 2026-12-09. The user picked the direction in the DeckTalk
release manager's session (decktalk-p4): "browser-first, no ffmpeg", with the
ffmpeg render job kept as a future option. Code ships in the same PR as this ADR
(#6718). Requested by DeckTalk (issue #6681; DeckTalk ADR-0101). Builds on
ADR 1075 (films) and ADR 1127 (render, Proposed).

## Context

Scenes that move with the music or the narration need to know where the beats,
onsets and pauses are, and how loud each video frame is. DeckTalk computes this
with a dependency-free TypeScript port of parts of librosa and stores the result
as JSON, so a renderer reads it by frame index and never touches audio. Issue
#6681 asks the host for the same: the analysis, plus a way to run it on a track.

Analysis needs decoded samples. The openwop-app backend image has **no ffmpeg**
(`features/podcasts/audioMux.ts` says so, and ADR 0086 deferred it), and the
tracks a film uses are mostly compressed (MP3 from TTS, AAC, Opus). The browser,
by contrast, decodes every format it can play, with no dependency, through
`OfflineAudioContext.decodeAudioData`. ADR 1127 already renders films in the
browser first and treats a headless-Chromium-plus-ffmpeg job as optional.

## Decision

**D1. One shared analysis module, `contracts/filmAudio.ts`.** Beats, tempo,
onsets, spoken stretches, pauses, a per-frame 0–1 envelope and `snapToBeat`.
Pure TypeScript, no I/O, no dependencies, strict under the frontend's
`noUncheckedIndexedAccess`. It lives in `contracts/` because the browser and the
backend both import it. Ported from DeckTalk, output byte-identical to DeckTalk's
on the same input (33 of 33 comparisons). librosa's ISC licence is in `NOTICE`.

**D2. The browser decodes (`frontend/react/src/features/films/filmAudioDecode.ts`).**
`decodeFilmAudio` tries the pure WAV decoder first, then the browser's decoder at
22 050 Hz (the analysis rate), averaging channels to mono. `analyzeFilmAudio`
decodes and analyses in one call. The film editor runs it when an author adds a
track and stores the JSON with the film, so playback and render read stored data
and never decode again.

**D3. A pure WAV decoder for runs without a browser (`decodeWav` in D1's module).**
8/16/24/32-bit PCM and 32/64-bit float, including WAVE_FORMAT_EXTENSIBLE.
Anything else is a typed `FilmAudioDecodeError` with `code: 'unsupported_codec'`,
never empty audio, so a caller can route the file elsewhere. The headless node
#6681 asks for builds on this: WAV now, other codecs per D5.

**D4. Bounds.** Both decoders refuse more than `FILM_AUDIO_MAX_SECONDS` (600 s)
with `too_long`, before allocating the samples.

**D5. Future option, not built: the ADR 1127 render job.** When that job (headless
Chromium plus ffmpeg, its own image) exists, a headless run with a compressed
track sends it there. The main backend image stays free of ffmpeg either way.

## Alternatives weighed

| Option | Why not (now) |
|---|---|
| ffmpeg in the main backend image | A system dependency and image size on every deploy and white-label, for a step the browser already does. Kept as D5's job image instead. |
| A JavaScript MP3 decoder from npm | A new third-party dependency to vet, and it covers one codec. |
| Analysis only, no decoding | Leaves every adopter to write the decode step; DeckTalk had to. |

## Consequences

- WAV analysed by the pure decoder keeps its own sample rate, while the browser
  path resamples to 22 050 Hz. Results are in seconds either way, but beat and
  onset times can differ by about one hop (≈ 23 ms at 22 050 Hz) between the
  two paths for the same audio. Resampling WAV to 22 050 Hz is a follow-up if
  that matters.
- Nothing reads the analysis yet. FilmSpec has no audio field; ADR 1126/1128 own
  narration and soundtrack. The film editor wiring lands with them.

## Phases

| Phase | Scope | State |
|---|---|---|
| P1 | D1 shared analysis, D3 WAV decoder, D2 browser decoder, tests | Implemented in #6718 (61fca6917 analysis, 77fc426c1 decoders) |
| P2 | Film editor stores the analysis with a track (with ADR 1128) | Not started |
| P3 | Headless node in a film node pack (WAV per D3) | Not started |
| P4 | D5 compressed audio through the ADR 1127 job | Future option |

## Evidence (P1)

- `backend/typescript/test/films-audio-analysis.test.ts`: 21 tests (analysis on
  synthetic music and speech, tempo within 2 %, WAV formats, chunk padding,
  typed errors, decode-then-analyse).
- `frontend/react/src/features/films/filmAudioDecode.test.ts`: 6 tests with an
  injected decoder (jsdom has no Web Audio): WAV never reaches the browser,
  mono averaging, typed errors, the length bound, malformed WAV is not retried.
- Strict frontend typecheck of all three files; ESLint clean.
