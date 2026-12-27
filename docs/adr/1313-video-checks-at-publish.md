# ADR 1313 — A video is measured, captioned and checked before it can be published

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: CRV-09 (R3). Extends ADR 1051 (D4, the MP4 probe that was not built), ADR 0946 D5 (creative
rules) and ADR 0945 D5 (publish gate). The film channel (ADR 1255) calls these checks at Release.

## Context

Read on `origin/main` `f3d6e28813`; paths are under `backend/typescript/src/`.

- Rules for videos exist: duration, ratio, file size and type (`host/contentRules/creative/channelPolicy.ts`),
  missing captions (`accessibility.ts`). `MediaFacts` already has `durationSec` and `hasCaptions`.
- Nothing supplies those facts. A search for `mp4Probe` finds only ADR 1051. Uploads are never measured, and
  generated clips record the duration that was **asked for** (`features/creative-video/videoService.ts`).
- No caption file can be stored: `ALLOWED_UPLOAD_MIME` (`host/allowedUploadMime.ts`) has no caption type.
- What is said in a video is never compared with approved claims.
- AI product videos already go to a person, because no frame is judged (`videoService.ts:282`).

### Boundaries audit

| Need | Reused | New |
|---|---|---|
| Facts on the asset | `media:asset` | `videoFacts`, server-only |
| Rules | `checkCreative`, `channelSpecs.json` | none; two findings added |
| Gate | `assertCreativePublishable` | one arm |
| A person decides | `creative-publish-review` (`creativeReview.ts:35`) | none |
| Speech to text | `transcribeManaged` (`aiProviders/aiProvidersHost.ts:607`), managed budget | none |
| Claims | the claims check of ADR 1308 D5; `adPolicyRules.ts` until it lands | none |

## Decision

### D1 — Measure the file

`host/mp4Probe.ts` is the parser ADR 1051 D4 describes: pure, bounded (depth 8, 10,000 boxes), no dependency.
It returns:

```ts
interface VideoFacts {
  probeVersion: string; contentHash: string;
  durationSec?: number; width?: number; height?: number;   // rotation applied
  hasAudioTrack?: boolean; hasTextTrack?: boolean;
  unmeasured?: 'fragmented' | 'not_mp4' | 'malformed';
}
```

It runs when a video is stored, by upload or generation, and writes `MediaAsset.videoFacts`. The client cannot
set it. WebM is `not_mp4`: unmeasured, never guessed. An older video is measured on its first check.

### D2 — Captions

- `text/vtt` and `application/x-subrip` join `ALLOWED_UPLOAD_MIME`, as ADR 1255 D5 plans; whichever lands first
  adds them. They are parsed and written back as plain cues, served as downloads, and never as HTML.
- `MediaAsset.captions?: Array<{ locale; assetId; source: 'uploaded' | 'transcribed' | 'script'; reviewedBy?;
  reviewedAt? }>`. **Burned-in** captions are a person's statement: `captionsBurnedIn: { by, at, contentHash }`.
- "Write captions" transcribes the audio through the managed transcriber, under the existing spend budget, and
  saves a draft. A draft does not count until a person has reviewed it. With no provider the button says so.
- Each cue must lie inside the measured duration, and cues may not overlap.

`hasCaptions` is true for a reviewed caption file, a burned-in statement on these exact bytes, or no audio
track at all. It is false when there is audio and none of those, and undefined when audio is unmeasured.

### D3 — Claims in what is said and shown

The text checked is the reviewed captions, else the film script, plus the person's list of words shown on
screen. It goes through the claims and policy rules that ad copy uses. No transcript means
`claims.not_checked`, which is `needs_review`. The check never says that no claim was made.

### D4 — One check, one digest

`checkVideo(tenantId, orgId, assetId, channelSpecIds, asOf)` builds `CreativeRulesInput` with one member per
destination and calls `checkCreative`. It is computed on demand, not stored. Its digest covers the content
hash, caption hashes, statements, rules version and destinations.

| Result | Effect at publish (ads, social, page) |
|---|---|
| any `block` (too long, wrong ratio, too big, audio without captions) | refuse `video_check_failed`, listing findings |
| `needs_review` (unmeasured, claims not checked, safe area not confirmed) | refuse `video_needs_review` until a person approves a `creative-publish-review` bound to the digest |
| clean | continue to the rights and product checks |

Safe areas cannot be measured without decoding frames. The screen shows the video with the platform's zones
drawn over it, and a person ticks "Words are inside the area" per destination. A destination with no spec row
has only the caption and claim checks. A page has no maximum length.

Live video ads still fail closed as `video_dispatch_live_pending` (`host/adsAdapter.ts:2824`). This ADR does
not change that; dry runs, posts, pages and film releases are checked now.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | `features/media` (facts, captions), `host/mp4Probe.ts`, `host/videoCheck.ts`, the gate |
| 2 | Toggle | None. It is a publish floor. Generation keeps the creative-video toggle |
| 3 | Workflow surface | `ctx.features.media.checkVideo`, read only |
| 4 | Node pack | `feature.media.nodes.check-video` (minor bump), used by chains before an approval |
| 5 | Chat / envelopes | None new |
| 6 | Agent pack | None. No agent can review captions or tick a statement |
| 7 | Public surface | A page's video player loads the reviewed caption track |
| 8 | RBAC | Read `workspace:read`; captions and statements `workspace:write`; approval by approvers; cross-org 404 |
| 9 | Replay / fork | Facts are keyed by content hash; the check is pure with `asOf`; transcription is a recorded side effect |
| 10 | Frontend | A Checks panel on a video asset and on the brief's video section; caption editor; 4 locales |

## RFC verdict

**Host extension, no RFC.**

## Authorization, tenancy, consent, erasure, replay

A transcript is what people said, so captions are personal data. The caption asset is deleted with its video,
is in the media eraser and exporter, and never enters logs or audit text. Sending audio to a provider uses the
workspace's configured provider and shows its name before the first use. `reviewedBy` and `by` join
`eraseMediaSubject`. Voice and likeness consent stay with ADR 0945 and `likenessConsent`.

## Alternatives

- **ffmpeg or a hosted video service.** Refused: a native binary, or files leaving the tenant (ADR 0399).
- **Let a model watch the video.** Later, as advice. A gate must give the same answer twice.
- **Trust the requested duration.** Refused: it is not a measurement.

## Phases (one PR each)

| P | Scope | Acceptance | Tests to extend | Sabotage |
|---|---|---|---|---|
| P1 | D1 | Built-in-code MP4 fixtures measure exactly, with rotation; a hostile size field ends quickly; fragmented is unmeasured | `adr1051-video-contracts.test.ts`, `media-route.test.ts` | Return the requested duration: the mismatch fixture reddens |
| P2 | D2 | Cues with markup are stored as text; a draft does not count; a new file drops the burned-in statement | `media-route.test.ts`, `adr0946-creative-rules.test.ts` | Count drafts as captions |
| P3 | D3, D4, gate arm, Checks panel | Each row of the table on ads dry run, social and page; an approval for one digest does not cover another | `adr0945-p3-publish-gate.test.ts`, `adr0946-creative-rules.test.ts` | Leave destinations out of the digest |
| P4 | Node, page caption track, brief video section | The chain stops at a failed check; the public player lists the track | `chain-config-conformance.test.ts`, `cms-video-section.test.ts` | Drop the track |

P1 → P2 → P3 → P4. P3 lands after P2 of ADR 1312.

## Dependencies and overlaps

- **ADR 1255:** its Release step calls `checkVideo`; see that ADR's addition.
- **knowledge-brand:** P3 uses the claims check when BRD-07 P4 is there, else the phrase rules, and says which.
- **copy-ads:** social and ads publish edges. **pages:** the video block's player.
- ADR 1051 P2 no longer needs D4; the rest of that phase stays.

## Open questions (defaults chosen)

1. Does a silent video need captions? **No**, but words on screen must be listed.
2. Do captions block or warn on a page? **Block**, for accessibility. A person can state they are burned in.
3. Which languages? **One caption file in the video's language is enough.**
