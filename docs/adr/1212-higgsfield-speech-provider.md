# ADR 1212 — Higgsfield as a speech provider, and an ElevenLabs voice lookup

Status: Accepted (ElevenLabs phases + H1); Higgsfield rejected, user 2026-12-03 (see § 7a; no phase
implemented yet)

> **Higgsfield rejected (user, 2026-12-03).** Decision H (H0, H2–H4) will not be built and no inquiry
> is sent. Sections 1.3–1.5, 3, 5 and the Higgsfield rows elsewhere are kept as the research record.
> What stays in force: Decision A (P-A0–P-A3) and H1 (§ 3.5's speech-job record and
> `speech_outcome_unknown`, for the four existing speech providers).

**Date:** 2026-12-03
**Requested by:** DeckTalk (session `decktalk-d5`), via the release manager (`openwop-app-14`)
**Depends on:** RFC 0105 (speech synthesis, Accepted), RFC 0067 (provider-catalog conventions, Accepted),
RFC 0150 §B (logical effect identity), ADR 0138 P3 (ElevenLabs BYOK speech), ADR 0411 (async video via
Replicate, the polling precedent), ADR 0341 / ADR 0531 / ADR 0572 (replay-fork side-effect serving),
ADR 0106 (media budget), ADR 0499 (credential-ref integrity), ADR 0712 (run AI credential refs),
ADR 1031 (adopter feature seam)
**Surface:** host-internal provider dispatch (`backend/typescript/src/providers/`,
`aiProviders/aiProvidersHost.ts`), one new host-extension route under `/host/openwop-app/*`, the Keys
page. No new RFC (see § RFC gate). One pre-existing wire-honesty gap is recorded, not fixed, here.
**Measured on:** `71778e807d` (this branch's base) and the live `app.openwop.dev` discovery document,
2026-12-03.

This ADR carries **two decisions of different size and priority**:

- **Decision A (ships first, higher priority):** a free, read-only **ElevenLabs voice lookup** so a
  caller can verify an ElevenLabs voice id with the user's own key before a paid synthesis, plus a
  proper **Keys-page home for speech-only provider keys** (ElevenLabs today). It does not depend on
  anything Higgsfield does.
- **Decision H (gated, lower priority):** a **`higgsfield` speech provider**. Its design is written
  down so it is ready, but **no Higgsfield code is approved until gate H0 passes**: Higgsfield's public
  API does not, today, document any audio model.

---

## 1. Context

### 1.1 What DeckTalk asked for

DeckTalk wants Higgsfield as a narration source:

1. a `higgsfield` speech provider with a credential reference in the host store (key id plus secret);
2. async job semantics (submit, poll to terminal, download into Media), with the same idempotency and
   unknown-outcome rule as the existing providers: never re-dispatch after an unknown outcome;
3. the model as a closed list of job types (start with `elevenlabs_v4` and `seed_audio_1_5`), voices from
   Higgsfield's voice list;
4. a price for budget preflight, from Higgsfield's cost endpoint if there is one;
5. a check of Higgsfield's terms for commercial, client-delivered use of the audio.

The release manager then added a second, higher-priority ask: DeckTalk's narration preflight blocks
ElevenLabs with `voice_unverified`, because the host has no ElevenLabs voice lookup; and ElevenLabs has
no entry in the BYOK provider catalog, so a user has no proper place to store their ElevenLabs key.

### 1.2 DeckTalk's findings, re-verified

| DeckTalk finding | Verdict | Evidence |
|---|---|---|
| The CLI lists audio job types `elevenlabs_v4`, `elevenlabs_v4_turbo`, `inworld_text_to_speech`, `qwen_audio_tts`, `seed_audio`, `seed_audio_1_5`, `text2speech_v2` | **Confirmed, and incomplete.** `higgsfield model list --audio` (CLI 1.2.2, build 2026-10-16) lists **12** audio job types: those 7 plus `elevenlabs_music_v2`, `elevenlabs_music_v2_5`, `mirelo_text_to_audio`, `realtor_studio_voice`, `sonilo_music`. The extra five are music, sound effects or a product-specific voice, not general TTS. | Local CLI, read-only, run 2026-12-03 |
| `higgsfield voices` exists | **Confirmed.** `voices list --json` returns `{cursor, items, total}`; 115 voices, every one `voice_type: "preset"`, ids are UUIDs (`e2a2d2e6-…` "Grady"). Cloned voices would be `voice_type: "element"`. | Local CLI |
| Higgsfield sells a pay-as-you-go developer API (an API key, or a key id plus secret) | **Confirmed.** Base URL `https://api.higgsfield.ai`; `Authorization: Key {key_id}:{key_secret}`; legacy `hf-api-key` + `hf-secret` headers still accepted. "The API runs on pay-as-you-go by default: you top up a balance and pay per generation." | docs.higgsfield.ai authentication, FAQ, `openapi.json` `securitySchemes.authKey` |
| Could not confirm whether the audio models are on that API or only in the CLI and web app | **Still unconfirmed, and the evidence leans "not documented on the public API".** See § 1.3. | |

### 1.3 Is audio on Higgsfield's public API? — NOT DOCUMENTED

What the public API documents (docs.higgsfield.ai, fetched 2026-12-03):

- The model reference (`/docs/models.md`) documents **84 models: 17 image, 67 video, zero audio**.
- The published OpenAPI document (`/docs/openapi.json`, "Higgsfield API 2.0.0", server
  `https://api.higgsfield.ai`) has **9 paths**: one image model, five video models, and the three
  request-lifecycle paths. No audio path, no voices path, no estimate path.
- The documentation index (`/docs/llms.txt`) has no audio, speech, voice or text-to-speech page.
- The FAQ says "Model availability depends on your account", without naming any audio model.

The one hint the other way: the request-lifecycle docs say a completed request's output is `images`,
`video`, **or `audio` / `audios`**, and the OpenAPI `MediaOutput`/`RequestStatus` schemas carry
`audio` and `audios`. So the response schema is ready for audio. No audio model is documented that
would produce it.

What the CLI actually calls (from the strings in the installed binary, `@higgsfield/cli` 1.2.2): a
**different gateway**, `https://fnf-api-gw.higgsfield.ai/fnf`, with paths under `/developer/v2alpha/…`
— among them `/developer/v2alpha/audios/{job_type}/generations`, `/developer/v2alpha/jobs/{id}`,
`/developer/v2alpha/media`, `/developer/v2alpha/account/balance`, and a cost path whose exact shape the
packed strings do not make unambiguous. The CLI authenticates with **OAuth 2.0 PKCE through Clerk**
(`clerk.higgsfield.ai`), a per-user browser login, not with a key id and secret.

**Conclusion.** Higgsfield's audio models are reachable today through the CLI's OAuth-authenticated
`v2alpha` gateway. They are **not documented** on the key-authenticated public API that a server-side,
multi-tenant BYOK integration has to use. Whether `api.higgsfield.ai` will accept an audio model for a
given account is unknown, and the URL to try is unknown too: documented model paths look like
`/kling-video/v2.5-turbo/pro/text-to-video`, not like CLI job-type names. **This ADR does not invent an
endpoint.** Gate H0 (§ 3.1) is the measurement that decides it.

Calling the CLI's `v2alpha` gateway from the host is rejected (§ 6, alternative H-c): it would need a
per-user OAuth token held server-side, it rides undocumented alpha paths, and Terms §11.5 forbids making
"Developer Access" available on a standalone basis.

### 1.4 Other Higgsfield API facts that the design relies on (all documented)

| Fact | Source |
|---|---|
| Async: a submit "creates a request and returns immediately" with `request_id`, `status`, `status_url`, `cancel_url`, `expires_after`. Use the returned URLs; do not build them. | `/docs/concepts/requests.md` |
| `GET /requests/{request_id}/status`; statuses `queued`, `in_progress` (non-terminal), `completed`, `failed`, `nsfw`, `canceled` (terminal). 404 = unknown or another account's request. | `/docs/concepts/requests.md`, `openapi.json` |
| Cancel only while `queued` (`POST /requests/{id}/cancel`, 202; 400 once processing). A cancelled queued request is refunded. | same |
| `Idempotency-Key` header on generation submits: 1–255 visible ASCII, UUID recommended, **per account**, survives key rotation. Same key + same endpoint, body, webhook and `Hf-Expires-After` → the **original `request_id`, not charged again**. Same key + different parameters → `422`. Retention window of a key: **not stated**. Concurrent same-key submits: **not stated**. | `/docs/api-reference/headers.md`, `/docs/concepts/idempotency.md`, `/docs/concepts/errors.md` |
| Retry guidance: after an ambiguous timeout, network failure or 5xx on a submit, resend the same request with the same key. 401/404/422 do not retry. `403` = insufficient balance. `423` model temporarily blocked, `429` queue full (`Retry-After`), `503` model disabled. Log `X-Correlation-ID` with `request_id`. | `/docs/concepts/errors.md` |
| Billing: only successful requests are charged; `failed` and `nsfw` are not, and any reservation is refunded. Funds expire one year after purchase. | `/docs/concepts/billing-and-retention.md`, FAQ |
| **Cost estimate: `POST /estimate/{model}`** with the generation parameters returns a USD amount; "the estimate returned for your authenticated account is the authoritative amount". Not in `openapi.json`. Whether an estimate call is itself free: **not stated**. | `/docs/concepts/billing-and-retention.md` |
| Retention: outputs are deleted 7 days after the request finishes (`expires_at`); `Hf-Expires-After` (≥ 3600 s) shortens it; `DELETE /requests/{id}` deletes files, prompt and parameters at once (`409` while running). "Copy completed media to your own storage." | same, `/docs/api-reference/headers.md` |
| Webhooks: `hf_webhook` query parameter on a submit. | `/docs/api-reference/headers.md` |

### 1.5 What the CLI says about the two requested job types

Read-only `higgsfield model get <job_type> --json`:

- **`elevenlabs_v4`** (and `_turbo`): params `dialogue` (array, **required**), `batch_size`,
  `stability`, `similarity_boost`. There is no `prompt` and no `voice_id`: text and voice live inside
  `dialogue` items whose shape the CLI does not publish. This is a dialogue model, not a
  one-text-one-voice model.
- **`seed_audio_1_5`**: `prompt`, `voice_id` + `voice_type` (`preset` | `element`, both or neither),
  `voices[]` (multi-voice, ≤ 6 with references), `mode` (`generate` | `video_translation` |
  `stem_separation`), `format` (`wav` default, `mp3`, `pcm`, `ogg_opus`), `sample_rate`,
  `speech_rate`, `pitch_rate`, `loudness_rate`, plus dubbing-only fields. Twelve CEL rules constrain the
  combinations (`ogg_opus` needs 48 kHz; voices only in `generate` mode; and so on).
- `text2speech_v2` (not requested) is the cleanest TTS shape: `prompt`, `voice_id`, `voice_type`,
  `variant` ∈ {`elevenlabs`, `minimax`, `seed_speech`, `vibe_voice`, `cozy_voice`}, with per-variant
  character caps (5 000; MiniMax 10 000; Seed Speech 15 000).

These are the CLI's schemas. Whether the public API accepts the same parameter names is part of H0.

### 1.6 The host today (measured on `71778e807d`)

**Speech dispatch.** `providers/dispatchSpeech.ts` has four synchronous dispatchers (MiniMax T2A,
OpenAI `/audio/speech`, Gemini TTS, ElevenLabs `/v1/text-to-speech/{voice_id}`), each one HTTP call
returning the whole file. `aiProvidersHost.ts` `callSpeechSynthesizer` validates, checks the ADR 0106
per-org **character** budget, resolves the credential (managed MiniMax, or BYOK through
`enforcePolicy` + `resolveCredential` for an explicit non-managed `credentialRef`), dispatches under
`runWithTimeout`, stores the bytes with `storeMediaAsset`, records character usage, and returns
`{ audio: { url, … } }`. `SPEECH_PROVIDERS = ['minimax','openai','google','elevenlabs','mock']`.

**Voice resolution substitutes silently.** `resolveMiniMaxVoice`, `resolveOpenAIVoice` and
`resolveGoogleVoice` map an unknown voice id to a **default voice** rather than failing (RFC 0105 makes
`voiceId` opaque and host-resolved, so this is legal). ElevenLabs passes the id straight into the URL;
an unknown id fails only at synthesis time. DeckTalk's preflight
(`backend/typescript/src/adopter/features/decktalk/preflight.ts:390-392` in its worktrees) imports the
three pure resolvers and blocks when `resolve(voice) !== voice`; for any other provider, including
ElevenLabs, it blocks with `voice_unverified` because no lookup exists. That is the gap Decision A
closes.

**Credentials.** A credential is **one opaque string** in the host store under a `credentialRef`
(`POST /host/openwop-app/byok/secrets`, pattern `[a-zA-Z0-9_.-:]{1,128}`). The ref ladder
(`aiProviders/credentialRefLadder.ts`) attributes a ref to a provider by name (`elevenlabs`,
`elevenlabs:prod`, `byok:elevenlabs`), and `explicitRefNamesOtherProvider` refuses a ref named for
another vendor before reading it. `CREDENTIAL_PROVIDERS` is derived from the chat, image, video and
speech lists, so **`elevenlabs` is already a credential provider on the backend.**

**The Keys page has no place for a speech-only key.** The frontend catalog is the repo-root
`providers.json` (read by both halves; the frontend validator in `byok/lib/providers.ts` requires every
provider to carry a **non-empty chat `models` array**). It lists anthropic, openai, google, minimax
(hidden) and `openwop-free`. `KeysPage` builds its provider cards from that list, so a stored
`elevenlabs:main` ref renders in the **"unscoped" warning bucket**, and there is no "Add ElevenLabs key"
button. `AgentVoicePanel` hard-codes its own speech-provider list and lets the user pick any stored ref.
DeckTalk's `decktalk/config/providers.production.json` (anthropic, openai, google, minimax) is mounted
at runtime for the backend from Secret Manager, with a recorded hash, while the frontend builds from the
repo-root `providers.json`.

**No idempotency or unknown-outcome rule exists for speech.** The ask says "the same rule as the
existing providers". Measured: **there is none to copy.** `callSpeechSynthesizer` has no invocation
log, no idempotency key and no persisted job state. A node retry after a timeout that ElevenLabs
actually completed synthesizes, and charges, again. The rules that do exist are elsewhere:
`ctx.callAI`'s RFC 0150 invocation log (retry-stable identity, served-if-recorded), and the
`outcome_unknown` patterns in `host/socialAdapter.ts` and `features/whatsapp/whatsappService.ts`
(ADR 1053). Video (`dispatchVideo.ts`, ADR 0411) polls Replicate inside one `runWithTimeout` and keeps
no prediction id: a timeout abandons a running, billable prediction, and a retry starts a new one.

**Replay and fork are already covered at the node level.** `docs/steward/SERVED-SET-BASELINE.json`
lists `core.openwop.ai.audio-synthesize` and `feature.podcasts.nodes.synthesize` under
`served/fast-path`: on a replay fork the executor serves the source run's recorded node outcome
(ADR 0341) and never calls the provider again. Any node DeckTalk uses for narration has to be in that
set too (its manifest must declare `role: "side-effect"`), or it is not covered.

**Speech assets carry no AI-origin stamp.** Image and video stores pass `aiOrigin: aiOriginOf(...)`;
both speech `storeMediaAsset` calls (mock and real) do not.

**Pre-existing wire-honesty gap (recorded, out of scope).** The live v2 discovery document
(`GET https://app.openwop.dev/.well-known/openwop`, `OpenWOP-Version: 2`, 2026-12-03) advertises
`aiProviders.providers: ["anthropic","openai","google","minimax"]` and **no `speechSynthesis`,
`imageGeneration` or `videoGeneration` flag**. The v2 corpus says "A `provider` that a `ctx` call names
MUST be in `providers`" and "Unadvertised synthesis or transcription MUST be rejected"
(`../openwop/spec/v2/core/host-services.md` § `aiProviders`). The host nevertheless exposes
`ctx.callSpeechSynthesizer` and routes `provider: 'elevenlabs'` (and `replicate` for video). A grep of
`routes/discovery.ts` finds no media flag at all. This predates this ADR and affects every media
capability, so it is not fixed here; § 8 Q-W1 asks the release manager to route it. Decision H must not
widen it: § 3.9 makes advertising `higgsfield` part of H3's definition of done.

---

## 2. Decision A — ElevenLabs voice lookup and a speech-key home (ships first)

### 2.1 The lookup endpoint (verified)

ElevenLabs documents **`GET https://api.elevenlabs.io/v1/voices/{voice_id}`** ("Get voice"): path
parameter `voice_id`; query `with_settings` is deprecated and ignored; the response carries `voice_id`
(required) and optional `name`, `category` (`generated` | `cloned` | `premade` | `professional` |
`famous` | `high_quality`), `labels`, `available_for_tiers`, `high_quality_base_model_ids`,
`verified_languages`, `is_owner`, `permission_on_resource`, and more. Regional hosts exist
(`api.us.elevenlabs.io`, `api.eu.residency.elevenlabs.io`, `.in.`, `.sg.`). Authentication is the
`xi-api-key` header for every request. Keys can be **scope-restricted**, given a credit quota, and
IP-allowlisted (a request from another IP gets `403`).

What the docs do **not** say, so P-A0 measures it:

- **Whether this GET consumes credits.** ElevenLabs' help center says only that "If you send a request
  to one of our API endpoints using your API key, it will deduct credits from your account", with no
  per-endpoint table. A metadata read is very likely free, but "free" is DeckTalk's premise, so it is
  measured, not assumed.
- **The status for an unknown voice id.** Only `422` (validation) is documented.
- **Which scope a restricted key needs** to read voices.

### 2.2 Decision A1 — one host voice verifier

Add `providers/speechVoices.ts` with one function, beside the dispatchers it describes:

```ts
verifySpeechVoice(scope, { provider, voiceId, credentialRef? })
  → { status: 'verified', voice: { id, name?, category? } }
  | { status: 'not_found' }
  | { status: 'unverifiable', reason: 'no_lookup' | 'key_invalid' | 'key_lacks_scope'
                                     | 'rate_limited' | 'upstream_error' | 'timeout' }
```

- **openai / google / minimax:** closed-set membership against the same `KNOWN_*_VOICES` sets the
  resolvers use (pure, no network). `verified` or `not_found`. This replaces DeckTalk's
  `resolve(voice) !== voice` idiom with an explicit answer, and the resolvers stay as they are (RFC 0105
  still permits substitution at synthesis time).
- **elevenlabs:** resolve the BYOK key through the **same** `enforcePolicy` + `resolveCredential` path
  synthesis uses (so a ref the caller could not synthesize with cannot be used to probe either), then
  `GET {ELEVENLABS_BASE_URL}/v1/voices/{encodeURIComponent(voiceId)}` with `xi-api-key`, a short
  timeout (5 s) and the existing `ELEVENLABS_BASE_URL` override. Status mapping, confirmed or
  corrected by P-A0: `200` → `verified`; `401` → `key_invalid`; `403` → `key_lacks_scope` (a scoped
  or IP-restricted key, which proves nothing about the voice); `404` and the documented-at-P-A0
  not-found body → `not_found`; `429` → `rate_limited`; `5xx`, network or timeout →
  `upstream_error` / `timeout`. **Only a `200` is ever `verified`.** An unreadable answer is never
  reported as "not found", and never as "verified".
- **higgsfield:** `unverifiable / no_lookup` until H0 shows a documented voices endpoint on the public
  API.
- **mock:** `verified` under the test seam only (the existing `mockProviderEnabled()` gate).
- `voiceId` validation: non-empty, ≤ 128 chars, no `/`, `?`, `#` or whitespace, before any network
  call (it goes into a URL path). RFC 0105 / v2: `voiceId` MUST NOT encode secrets; the verifier never
  logs the key, and logs the voice id only as a hash.

A short positive cache (keyed by tenant, the SHA-256 of the credential ref, provider and voice id;
10 minutes) keeps a preflight that checks every scene from re-reading the same voice. `not_found` is
cached for 60 s; `unverifiable` is never cached.

The verifier answers "does this voice exist for this key". It does **not** promise that synthesis
will succeed: ElevenLabs says Voice Library voices cannot be used through the API on the Free plan, so
P-A0 records whether `available_for_tiers` or `permission_on_resource` can tell a caller that in
advance (§ 8 Q-A3). Until then, the verifier returns the `category` and leaves the plan question to
the synthesis error.

> **CORRECTED 2026-12-03 (P-A1 build).** Three refinements of the mapping above, and one caveat.
> (1) A `200` is `verified` only when its body's `voice_id` equals the id asked for; a `200` naming
> another voice, or none, or an unparseable body is `unverifiable / upstream_error`. (2) Besides `404`,
> a `400` whose `detail.status` is `voice_not_found` is read as `not_found`; any other `400` is
> `unverifiable`. That arm is a guess at ElevenLabs' unknown-voice body, kept only because it is
> explicit. (3) The `voiceId` check also refuses `%` and the dot segments `.` / `..` (they survive
> `encodeURIComponent`, and a URL parser folds them into the parent path). **Caveat: P-A0 has not
> run.** The whole status table is still the ADR's mapping, not a measurement; Q-A1–Q-A3 stay open.
> Two more limits (review lane, 2026-12-04). (4) The lookup runs the synthesis path's `enforcePolicy`
> with an empty model, so a `restricted` ElevenLabs policy denies **every** voice lookup
> (`provider_policy_denied`, `model_not_allowed`) unless its allowlist holds a bare `*`. (5) The cache
> is keyed on the ref, not the key behind it: after a key is rotated behind the same ref, a `verified`
> answer can be up to 10 minutes stale. `not_found` (60 s) and `unverifiable` (never cached) are not
> affected in practice.

### 2.3 Decision A2 — expose it as a host-extension route, outside runs

`GET /host/openwop-app/speech/voices/verify?provider=…&voiceId=…&credentialRef=…`
(`OpenWOP-Version: 2`, non-normative). Authorization is the predicate that gates using that credential
for synthesis in this tenant (`resolveCredential`'s scope; anonymous and cross-tenant callers get the
same `byok_required` / `403` shapes the synthesis path gives). The rate limit is the standard read
budget. The response is the verifier's union, nothing more.

> **CORRECTED 2026-12-03 (P-A2 build).** An anonymous principal does **not** get a `byok_required`
> shape: the route runs `requireNonAnonymousPrincipal` first and answers `401 unauthenticated`,
> `details.reason: anonymous_principal_refused` (the ADR 0893 VOX2-F1b speech-seam rule). A reserved ref
> (`connection:` and the other ADR 0779 namespaces) is refused `403 credential_ref_reserved` by the
> user-named-ref door. The voice id is validated before any secret is read. `routes/speech.ts` joins
> the ADR 0779 user-named secret readers in `credential-ref-reserved-prefixes.test.ts`.

It is a **preflight, not a run step.** A lookup inside a run is network egress that a replay fork would
have to serve or refuse; DeckTalk's preflight already runs before launch, so the route keeps the lookup
out of the run entirely. A run that wants to re-check a voice calls synthesis and handles
`speech_synthesis_failed`, as today.

DeckTalk then replaces its `voice_unverified` block with a call to this route (or, in-process, to
`verifySpeechVoice`, since DeckTalk is an ADR 1031 adopter in the same image). `unverifiable` stays a
block with the reason shown; `not_found` becomes the existing `voice_unsupported` message.

### 2.4 Decision A3 — a Keys-page home for speech-only provider keys

ElevenLabs is a **speech-only** provider. Putting it in `providers.json` as a chat provider is wrong:
the frontend validator requires chat models, the chat `ProviderGrid` and model picker would offer it,
and every adopter that mounts its own catalog (DeckTalk does, with a pinned hash) would have to re-cut
that file to see it.

Instead:

- **One backend SSoT for speech providers.** Extend `SPEECH_PROVIDERS` into a small descriptor list in
  `providers/speechProviders.ts`: `{ id, label, managed, byok, voiceLookup, apiKeyConsoleUrl,
  keyFormatHint? }`. `SPEECH_PROVIDERS`, `MANAGED_SPEECH_PROVIDERS` and `CREDENTIAL_PROVIDERS` are
  derived from it (no re-typed list).
- **Serve it** on a host-extension read, `GET /host/openwop-app/speech/providers` (no secrets, the
  descriptors only, minus `mock` outside the test seam).
- **Keys page:** a "Voice and narration keys" section renders one card per BYOK speech provider that
  is **not** already a chat provider card (today: ElevenLabs; OpenAI and Google keys are already
  covered by their chat cards and are reused for speech, as now). Adding a key stores
  `elevenlabs:<name>` through the existing `POST …/byok/secrets`. Refs named for a speech provider are
  grouped under it, so they leave the "unscoped" bucket (`parseCredentialRef` gains the speech ids).
  Delete goes through the existing ADR 0499 referential check.
- **`AgentVoicePanel`** reads the same list instead of its hard-coded `VOICE_PROVIDERS` /
  `BYOK_PROVIDERS`, and filters its key picker to refs that name the chosen provider (today it offers
  every stored ref, so a Google key can be paired with ElevenLabs and is refused only at synthesis by
  `explicitRefNamesOtherProvider`).
- i18n in all four locales, through `t()`.

**What an adopter adds.** For ElevenLabs, after A3 ships in a release the adopter pins: **nothing in
its provider catalog** (the speech list is backend code, not `providers.json`, so DeckTalk's mounted
`providers.production.json` and its hash do not change). The user stores their key on `/keys` under
ElevenLabs and picks it in the narration settings. **Until A3 ships**, the working path is to store the
key with `POST /host/openwop-app/byok/secrets` (`credentialRef: "elevenlabs:main"`); the backend already
routes it, it just shows as "unscoped" on the Keys page.

A speech provider that is also a chat provider (OpenAI, Google) is unchanged.

> **CORRECTED 2026-12-03 (P-A3 build).** The descriptor is `{ id, label, managed, byok, voiceLookup,
> apiKeyConsoleUrl?, voiceIdExample?, testOnly? }`: no `keyFormatHint` (no speech provider has a stable
> key prefix to hint at), `voiceIdExample` replaces the voice panel's hard-coded ElevenLabs placeholder,
> and `testOnly` marks `mock`. The providers read is served by its own route module
> (`routes/speechProviders.ts`) and is open to any session, signed in or not: it carries no secret and
> anonymous sessions can store keys too. The Keys page gives a card to each descriptor with `byok`,
> not `managed`, not `testOnly`, and not a chat provider id, which is ElevenLabs alone today. In the voice
> panel, a provider the list does not know (a failed read) is treated as needing a key, because the
> picker is optional, and the saved provider and ref stay selectable when the list does not name them.

### 2.5 Phases for Decision A

| Phase | Work | Tests | Done when |
|---|---|---|---|
| **P-A0** | Measure with a real ElevenLabs key (the user's, in a session the user approves; read-only calls only): `GET /v1/voices/{known id}`, `GET /v1/voices/{unknown id}`, the same with a key scoped without voice access, and `GET /v1/user/subscription` before and after 20 lookups to see whether `character_count` moves. Record statuses and bodies (key redacted) in this ADR. | none (measurement) | The § 2.2 status table is confirmed or corrected here, and the credit question is answered from the account itself. |
| **P-A1** | `verifySpeechVoice` + the cache, behind the closed-set and ElevenLabs arms. | Unit: every status arm from recorded fixtures (200, 401, 403, not-found, 422, 429, 5xx, timeout, abort); a `voiceId` with `/` or `?` is refused before fetch; the key never appears in a thrown message or log; `unverifiable` is never cached; only `200` yields `verified`. **Sabotage witness:** map `403` to `not_found` and see the scoped-key test go red. | Unit suite green; a sabotaged mapping goes red. |
| **P-A2** | The `/host/openwop-app/speech/voices/verify` route. | Route tests: cross-tenant ref → refused; ref named for another vendor → refused before any fetch (`explicitRefNamesOtherProvider`); anonymous → refused; a missing ref → `byok_required` listing names only. | Route tests green. |
| **P-A3** | Speech-provider descriptors, `GET /host/openwop-app/speech/providers`, Keys-page section, `AgentVoicePanel` on the shared list, ref grouping. | Backend parity test: descriptor ids = `SPEECH_PROVIDERS` = the dispatch switch's arms. Frontend: an `elevenlabs:main` ref lists under ElevenLabs, not "unscoped"; the voice panel offers only refs naming the chosen provider; a failed providers read is a stated state, not an empty list. `npm run build` (token and CSS gates). | `npm run ci` green; manual check on `/keys`. |
| **P-A4** | DeckTalk switches its `voice_unverified` block to the verifier (DeckTalk's repo, DeckTalk's PR). | DeckTalk's preflight tests. | DeckTalk narration with an ElevenLabs voice passes preflight with a valid voice and blocks with an invalid one. |

P-A1 to P-A3 need no Higgsfield decision and no RFC.

---

## 3. Decision H — a `higgsfield` speech provider (gated on H0)

### 3.1 Gate H0 — prove audio is on the public API before writing code

H0 is a measurement plus one question to Higgsfield. All of it is free or read-only. No `generate`
call, no paid estimate, no CLI login.

1. **Ask Higgsfield** (support@higgsfield.ai, or the Enterprise contact) in writing: are
   `seed_audio_1_5`, `elevenlabs_v4`, `text2speech_v2` (and the voices list) available on
   `api.higgsfield.ai` with key-id/secret auth? What are the model paths, the voices path and the
   estimate path for them? How long is an `Idempotency-Key` remembered? Is `POST /estimate/{model}`
   free?
2. **Measure, with a Higgsfield API key the user creates** (key id + secret, a $0-balance or minimal
   account): `POST /estimate/{model}` for the audio model path Higgsfield names. An estimate is not a
   generation; if Higgsfield says estimates are billed, skip this step.
3. **Pass:** a documented (or Higgsfield-confirmed in writing) audio model path, voice list and
   estimate path on `api.higgsfield.ai`. **Fail:** audio stays CLI/web-only, and Decision H closes as
   "not available" with this ADR left `Proposed` and a dated note.

Everything below assumes H0 passes and gets corrected where its answers differ.

### 3.2 Credential: one ref, one opaque string

No new credential seam. The user stores `"{key_id}:{key_secret}"` as **one** secret under
`higgsfield:<name>` (the store holds one string per ref, and Higgsfield's own header is exactly
`Key {key_id}:{key_secret}`). The Keys-page card from A3 takes two fields (key id, secret) and joins
them; the backend validates `^[^:\s]+:[^\s]+$` on that ref family. The dispatcher sends
`Authorization: Key <value>`, never the legacy headers. `higgsfield` joins the speech-provider
descriptors as `byok: true, managed: false`. **It is never a managed provider:** an operator key
serving every tenant would make "Developer Access available" to third parties, which Terms §11.5
forbids (§ 5).

### 3.3 Model: a closed list of job types

`model` on a `higgsfield` speech request must be one of a host allowlist, pinned by test, each entry
with its own request builder:

| Model | Builder | Notes |
|---|---|---|
| `seed_audio_1_5` (first) | `{ prompt: text, voice_id, voice_type, mode: "generate", format: "mp3" }` | `mode` is pinned to `generate`; dubbing and stem separation are refused (they are not TTS). `ogg_opus` is never requested (it needs 48 kHz). |
| `text2speech_v2` (candidate, if H0 shows it) | `{ prompt, voice_id, voice_type, variant }` | Cleanest one-text-one-voice shape; `variant` becomes part of the model id (`text2speech_v2:seed_speech`) so it stays a closed list. Per-variant character caps enforced before submit. |
| `elevenlabs_v4` (deferred) | `{ dialogue: [...] }` | The `dialogue` item shape is unpublished. Not built until H0 returns it; see § 3.10 on whether to build it at all. |

Anything else → `model_not_supported`. No default model is silently chosen for an unknown one.

### 3.4 Voices

`voiceId` for Higgsfield is a Higgsfield voice UUID; `voice_type` is `preset` unless the voice is the
caller's own clone (`element`). The verifier (§ 2.2) gains a Higgsfield arm only if H0 finds a
documented voices endpoint on the public API; the CLI's list is not that. A request never falls back
to a default voice: an unknown voice is a typed failure, unlike the three substituting resolvers.

### 3.5 Async job, idempotency and the unknown-outcome rule

The call shape stays RFC 0105's: one `callSpeechSynthesizer` call returns one audio asset, and the host
hides the submit and poll (the ADR 0411 video precedent). Unlike ADR 0411, the job is **durable**:

1. **Identity.** `idempotencyKey = logicalInvocationId({ tenantId, runId, nodeId,
   logicalInvocationOrdinal, providerKey: "higgsfield:speech:" + model + ":" + sha256(canonical
   request body) })` (`host/effectIdentity.ts`, RFC 0150 §B). It is retry-stable by construction (no
   attempt counter), distinct for two deliberate calls in one node (the ordinal), and 43 visible ASCII
   characters, inside Higgsfield's 1–255 limit.
2. **A speech-job record** in the host KV, keyed by that identity, tenant-scoped:
   `{ state, requestId?, statusUrl?, submittedAt, model, estimateUsd?, assetUrl?, error? }`, states
   `submitting → submitted → completed | failed | outcome_unknown`. Written with a compare-and-set
   before the submit (`submitting`) and after it (`submitted` + `request_id`). The record holds no
   text, no key, and no voice id in clear.
3. **On entry, read the record first.**
   - `completed` → return the stored asset. No call to Higgsfield. (This is what makes an in-run retry
     safe; replay forks are already served at the node level, § 3.8.)
   - `submitted` → **resume polling** the stored `status_url`. Never submit again.
   - `submitting` (the process died between write and response, or the submit timed out) → the
     outcome is unknown. **Resend the identical request with the same `Idempotency-Key`**, which
     Higgsfield documents as returning the original `request_id` without a second charge. This is
     allowed only while `now - submittedAt` is inside a host bound,
     `OPENWOP_HIGGSFIELD_IDEMPOTENCY_WINDOW_S` (default 3 600 s, to be set from H0's answer on key
     retention). Outside the bound, set `outcome_unknown` and fail with a typed
     `speech_outcome_unknown`. **The host never re-dispatches after that.**
   - `failed` (a terminal `failed` / `nsfw` / `canceled`, which Higgsfield does not charge) → return
     the same typed failure. A deliberate re-try is a new logical invocation (a new ordinal, or a new
     run), never the same key: Higgsfield would 422 or return the same failed request.
   - `outcome_unknown` → the same typed failure; a person resolves it (looks up the `request_id` in
     their Higgsfield account). Nothing automatic re-sends it.
4. **Submit errors.** `401`, `404`, `422` → terminal typed failure, no retry. `403` → typed
   `provider_quota_exhausted` (insufficient balance). `423`, `429` (respect `Retry-After`), `503` →
   retryable at the executor's discretion, same key. A `422` naming idempotency-key reuse means the
   body was not byte-identical: that is a host bug, surfaced as `speech_outcome_unknown`, not retried.
5. **Polling.** GET the stored `status_url` (must be `https://api.higgsfield.ai/…`; any other host is
   refused) with backoff from 1 s to 5 s, under `runWithTimeout` and `ctx.signal`. Status-read
   failures retry (the docs say status GETs are safe to retry). **A timeout or abort while polling does
   not cancel and does not resubmit**: the record stays `submitted`, and the node fails with
   `provider_timed_out`; a later retry of the same node resumes polling the same request. If the
   request is still `queued` at abort, the host sends `POST cancel_url` (refunded) and records
   `failed` / `canceled` only on a `202`.
6. **Download.** On `completed`, take the single `audio` URL (or the first of `audios`; `batch_size`
   is always 1), fetch it **uncredentialed**, through an allowlist pinned at H0 to the CDN host(s)
   Higgsfield actually returns (the Replicate `assertAllowedReplicateOutputUrl` pattern), with a size
   cap (`OPENWOP_SPEECH_MAX_BYTES`, default 50 MiB) enforced while streaming (`readBodyCapped`). Store
   with `storeMediaAsset` and an `aiOrigin` stamp, then CAS the record to `completed` with the asset
   URL. Higgsfield deletes outputs after 7 days, so the download is immediate, never deferred.
7. **Retention.** Submits send `Hf-Expires-After: 3600` (the documented minimum), and after the asset
   is stored the host sends `DELETE /requests/{request_id}` (best effort; a `409` is ignored). Narration
   text is client data; it should not sit at the vendor for a week.

**The same rule for the existing providers.** Because the "existing rule" DeckTalk asked to match does
not exist (§ 1.6), phase H1 builds the speech-job record **provider-generic** and puts the synchronous
four behind its served-if-recorded half: a `completed` record is served; a `submitting` record with no
response is `speech_outcome_unknown` (ElevenLabs, OpenAI, Google and MiniMax TTS document no
idempotency key, so there is nothing safe to resend). That is a behaviour change for existing callers
(a timed-out ElevenLabs call that a node retries now fails with `speech_outcome_unknown` instead of
paying twice), so it is its own phase with its own approval (§ 8 Q-H6).

> **CORRECTED 2026-12-03 (H1 build): the "speech-job record in the host KV" is not built. H1 rides the
> ADR 0618 Layer-2 invocation claim (`invocation_claim`) and the invocation log instead.** The identity
> is the same RFC 0150 §B `logicalInvocationId` (provider key
> `speech:<provider>:<sha256(provider, model, voiceId, text, speed, languageCode, seed, credentialRef)>`).
> The states map as follows: a recorded success in `invocation_log` is `completed` and is served with no
> provider call; a held claim with no record is `submitting` / `outcome_unknown`, and the retry fails
> `speech_synthesis_failed` with `details.reason: "outcome_unknown"`; a provider **refusal** (a 4xx, or a
> MiniMax `base_resp` with a non-zero code) releases the claim, so the retry dispatches. Everything else
> keeps the claim: a timeout, a network error, a **5xx** (a gateway 502/504 can sit in front of
> completed work), an unreadable 2xx. The claim is never taken over (`staleAfterMs` = forever). A
> stale claim with no record is exactly the "dispatched, outcome never seen" case. Why not a KV record:
> the claim is already atomic across instances (one `INSERT … ON CONFLICT … WHERE`), its rows are purged
> with the run, and it is the seam every other Layer-2 effect uses.
>
> Four things the section above did not say. (1) **Only the executor's per-node scope opts in**
> (`AdapterScope.durableEffects`). The voice session, the speech seam and chat mint non-run `runId`s,
> whose rows no run purge would ever remove, and they have no node retry to protect. (2) **A recorded
> asset that has expired from Media** (1 h default) is not served, because a HITL resume a day later
> would otherwise be handed a dead URL. The outcome is known, so the call synthesizes again under a
> **re-issue identity** derived from the expired record (provider key
> `<providerKey>:reissue:<assetExpiresAt>`). Every resumer that read that record contends on the same
> claim, so exactly one dispatches; the others get `outcome_unknown`, or the record if it landed first.
> The old claim is left in place. A re-issued record that expires in turn chains one more hop the same
> way (at most 32 hops, then `outcome_unknown`).
>
> > **CORRECTED 2026-12-04 (review lane, before merge).** The first build of (2) released the old claim
> > and re-claimed the **same** identity, and this note said that synthesizes "again, once". That was
> > false: `releaseInvocationClaim` is an unconditional `DELETE`, so with two resumers, B's release
> > deleted A's live claim and both dispatched, paying twice. Fixed by the re-issue identity above,
> > which needs no storage change. The race is pinned by a test (two resumers on one expired record,
> > exactly one extra provider call), red with the old path restored.
>
> (3) **The ordinal is the shared per-node counter.** A speech call now
> takes one, so in a node that calls speech and then `callAI`, the `callAI` identity shifts by one. A
> replay fork of a run recorded *before* H1 then misses the source record for that `callAI` and fails
> closed (no node in this repo does both today). (4) A failed record write after a successful dispatch
> leaves the claim held, so the retry is refused rather than charged twice. (5) **A run suspended before
> H1 deploys and resumed after it** takes the new ordinal for its post-speech `callAI` on the live path
> too, not only on a replay fork. That `callAI` misses the invocation record its pre-H1 attempt wrote,
> so it may dispatch, and be paid for, once more. The same "speech, then `callAI` in one node" shape is
> needed, and no node in this repo has it today.

### 3.6 Budget preflight and price

- The ADR 0106 character budget applies unchanged (Higgsfield TTS is still characters of text).
- If H0 confirms `POST /estimate/{model}` (and that it is free), the host calls it before the submit
  with the identical body, stores `estimateUsd` on the job record, and refuses with a typed
  `media_budget_exceeded` when it is above an optional per-call ceiling
  (`OPENWOP_HIGGSFIELD_MAX_USD_PER_CALL`, unset = no ceiling). An estimate failure does not block
  synthesis unless a ceiling is set (then it fails closed with `unverifiable` cost).
- BYOK spend is the tenant's own; nothing is metered into platform credits (the ADR 0821 rule for BYOK
  speech). The marketing price quoted on Higgsfield's blog (Seed Audio 1.0 ≈ 0.37 credits ≈ $0.02 a
  generation) is not authoritative and is not used.
- A host-extension `POST /host/openwop-app/speech/estimate` is a possible later addition for
  DeckTalk's whole-deck preflight; not in this ADR's phases.

### 3.7 Errors

Reuse RFC 0105's codes: `speech_synthesis_failed` (provider failure, carrying Higgsfield's `error` and
`X-Correlation-ID`, never the key), `speech_synthesis_unsupported`, `provider_timed_out`,
`provider_quota_exhausted`, `model_not_supported`, `content_too_long`. Add one host code,
`speech_outcome_unknown`, carried as `speech_synthesis_failed` with `details.reason:
"outcome_unknown"` on the wire so no new wire code is introduced (RFC 0105 §C lists the failure codes;
a new top-level code would be a spec change). `nsfw` maps to `speech_synthesis_failed` with
`details.reason: "content_moderated"`.

### 3.8 Replay and fork

- **Replay fork:** speech nodes are served from the source run's recorded node outcome by the ADR 0341
  fast path (`served/fast-path` in `SERVED-SET-BASELINE.json`). A recorded result is served; Higgsfield
  is never called. The job record is **not** consulted across runs: its key includes `runId`, and
  RFC 0150 / `idempotency.md` say Layer-2 dedup must not survive a fork.
- **Any new narration node** (DeckTalk's included) must declare `role: "side-effect"` in its pack
  manifest so the generator puts it in the served set; otherwise a fork reaches the dispatch. H2's test
  asserts the served-set membership of every node that calls `callSpeechSynthesizer` in this repo.
- **Global fetch is not replay-guarded.** The speech dispatchers use global `fetch`, which does not
  pass `assertEffectAllowed`. The fast path is the protection today. H2 adds
  `assertEffectAllowed('network-egress', 'speech <provider>')` at the top of `callSpeechSynthesizer`
  (after the mock gate) as the ADR 0531 backstop, registered in `effectSeamManifest`.
- **In-run retry:** the job record (§ 3.5 step 3).

### 3.9 Discovery and the provider id

Per the v2 rule (§ 1.6 / § 4), any provider a `ctx` call may name must be in `aiProviders.providers`.
H3 is not done until `higgsfield` is advertised there, which means Q-W1 (the existing gap for
`elevenlabs`, `replicate` and the missing media flags) has to be resolved first or in the same release.
H3 does not ship onto a host that still under-advertises.

### 3.10 Is `elevenlabs_v4` through Higgsfield worth it?

Mostly not. The host already has direct ElevenLabs BYOK (ADR 0138 P3), with a documented API, a voice
lookup (Decision A), and the user's own ElevenLabs account and terms. Through Higgsfield the same voice
family would come with: an unpublished `dialogue` request shape, Higgsfield's voice ids instead of the
user's ElevenLabs voices and clones, a second vendor between the user and ElevenLabs' acceptable-use
policy (Terms §8), and a retention and moderation layer the host does not control. The one real gain is
a single Higgsfield balance for a user who has no ElevenLabs account.

So: **`seed_audio_1_5` (and possibly `text2speech_v2`) is the reason to add Higgsfield** — those models
are not otherwise reachable from this host. `elevenlabs_v4` stays deferred and is built only if a user
asks for it after Higgsfield is live, and only once Higgsfield publishes the `dialogue` shape.

### 3.11 Phases for Decision H

| Phase | Work | Tests | Done when |
|---|---|---|---|
| **H0** | § 3.1: Higgsfield's written answer + a free estimate measurement. Record in this ADR. | none | Pass or fail recorded here, dated, with sources. |
| **H1** | Provider-generic speech-job record + served-if-recorded for the four synchronous providers; `aiOrigin` on speech assets. Separate approval (Q-H6). | A completed record is served without fetch; a `submitting` record yields `speech_outcome_unknown` with **zero** provider calls (spy); CAS conflict between two concurrent attempts → one dispatch; aiOrigin present on stored speech assets. **Sabotage witness:** delete the record read and see the zero-call test go red. | `npm run ci` green. |
| **H2** | `dispatchSpeechHiggsfield`: credential parse, allowlisted model builders, submit with `Idempotency-Key`, durable poll, cancel-if-queued, pinned download, `Hf-Expires-After`, `DELETE` after store; `assertEffectAllowed` backstop on the speech seam. | Against a recorded fake server: submit→poll→completed→stored; timeout mid-poll leaves `submitted`, retry resumes polling with **no second submit**; lost submit response → one resend with the **same** key inside the window, `speech_outcome_unknown` outside it; 401/404/422 terminal; 403 → quota; 429 honours `Retry-After`; `nsfw` → moderated; poll URL on another host refused; output URL off the allowlist refused; oversize output aborted while streaming; the key never in an error or log; unknown model → `model_not_supported`; `seed_audio_1_5` body never carries `mode` ≠ `generate`. Served-set test over every `callSpeechSynthesizer` caller. | `npm run ci` green. |
| **H3** | Wire-up: descriptor (`byok: true`), Keys-page two-field card, estimate preflight (if H0 allows), discovery advertises `higgsfield` (after Q-W1). | Descriptor parity; Keys card joins id + secret and never echoes the secret; the discovery `providers` list contains every routable speech provider. | `npm run ci` green; one real, user-approved synthesis on a staging tenant with the user's own Higgsfield key, audio listened to. |
| **H4** | DeckTalk exposes Higgsfield as a narration source (DeckTalk's repo). | DeckTalk's tests. | DeckTalk's call. |

---

## 4. RFC gate

| Question | Answer |
|---|---|
| Is a provider id a normative wire value? | **No.** RFC 0067 §C: `aiProviders.supported` (v2 `providers`) "stays an open `string[]`"; the vocabulary is "advisory", and "clients MUST tolerate unknown ids". RFC 0105 §A leaves "per-host model/voice routing" to the host. Adding `higgsfield` needs no RFC. |
| Does advertising it carry a MUST? | **Yes, a host-side one.** v2 `host-services.md` § `aiProviders`: "A `provider` that a `ctx` call names MUST be in `providers`". The host must list `higgsfield` (and already must list `elevenlabs`). That is honouring an existing rule, not changing the wire. § 3.9 / Q-W1. |
| Async jobs inside `callSpeechSynthesizer`? | Host-hidden, like video (ADR 0411). The call shape and result shape are unchanged. No RFC. |
| `speech_outcome_unknown`? | Carried as the existing `speech_synthesis_failed` with a `details.reason`, so no new wire code. A first-class code would need an RFC 0105 revision; not proposed. |
| The voice lookup and speech-provider list? | Host-extension routes under `/host/openwop-app/*`: non-normative, no RFC. A normative voice catalog on the wire would need a new RFC (RFC 0105 deliberately keeps `voiceId` opaque and unenumerated); not proposed. |
| A spec ambiguity worth raising? | v2 has one `providers` list for every `aiProviders` method. Listing a speech-only provider there could lead a client to try it with `ctx.callAI`. Per-capability provider subsets would be an additive RFC in `../openwop`. Not a blocker; § 8 Q-W2. |

---

## 5. Terms finding (Higgsfield)

Read from `https://higgsfield.ai/terms` ("Last updated: October 23, 2026") on 2026-12-03, through a
summarising fetch, so the quotes below are short extracts and **a person must read the full text
before client delivery** (§ 8 Q-H4).

**Commercial, client-delivered use of outputs is permitted.**

- §4.4: "Company does not claim ownership of any of your Inputs or Outputs, nor does it restrict your
  commercial use of Outputs."
- §4.4: "you may transfer or sublicense your rights in Outputs to your clients or other third
  parties." Rights in exported outputs survive cancellation.
- §4.4: outputs may not be unique ("Other users may receive an Output that is similar or possibly
  identical to yours").
- Higgsfield's help center ("Who owns my generations and can I use them commercially?") says the same
  and that no separate commercial licence is needed.

**Conditions that bind a host integration:**

- §11 applies to access "through the API, MCP, CLI". §11.5: "You shall not sublicense, resell,
  redistribute, or make Developer Access available on a standalone basis." → **BYOK only**: each tenant
  uses its own Higgsfield key; the operator never fronts one key for many tenants (§ 3.2). Selling the
  *audio* to a client is fine; reselling *access* is not.
- §11.7 and §5.2(xi): never represent outputs as human-generated. §5.5: disclose AI generation where
  the law requires; do not remove provenance markings. §6.4: Higgsfield may embed watermarks or
  provenance signals, without promising they persist. → speech assets get an `aiOrigin` stamp (H1),
  and DeckTalk's delivery copy should not call the narration human.
- §5.1(iii) / §5.2(iv): outputs may not be used to train, fine-tune or distil models. As extracted,
  §5.1(iii) reads "use or access the Service or any Outputs to develop, modify, fine-tune, distill, or
  improve any products or services" — taken literally that is broader than model training and needs a
  legal read in full context (Q-H4).
- §5.3: voice cloning or likeness needs "all consents, releases, and permissions required under
  applicable law". Relevant only to `element` (cloned) voices.
- §5.2(x): no protected health information or payment-card data through Developer Access without an
  addendum. Narration text from a client deck could contain either; DeckTalk's intake should say so.
- §12: the user indemnifies Higgsfield for their content and use of outputs; IP indemnity from
  Higgsfield is Enterprise-only (help center).

**Resold ElevenLabs output.** The Terms do not name ElevenLabs or any voice vendor. §8: "Certain
features and models available through the Service are provided by third-party model providers", and
"you agree to comply with that provider's applicable acceptable-use or prohibited-use policies". So
for `elevenlabs_v4` through Higgsfield, **ownership and commercial use come from Higgsfield's §4.4**
(the contract is with Higgsfield), and **ElevenLabs' prohibited-use policy also applies**. Whether any
ElevenLabs plan-level condition reaches a user who buys through Higgsfield is not answered by either
document. It is moot for this ADR's recommendation
(§ 3.10), and Q-H5 if `elevenlabs_v4` is ever built.

---

## 6. Alternatives

| Id | Alternative | Verdict |
|---|---|---|
| A-a | **Use ElevenLabs directly** (no Higgsfield) | **Accepted as the near-term path** for the ElevenLabs voice family. It already works (ADR 0138 P3); Decision A removes the two things blocking DeckTalk (no lookup, no Keys-page home). |
| A-b | Verify an ElevenLabs voice with a tiny paid synthesis probe | Rejected: costs money on every preflight, and a failed probe cannot tell "bad voice" from "no credits". |
| A-c | List all of the account's voices and check membership | Rejected as the primary path: a list is paginated and larger, and it still needs the key; the single-voice GET answers exactly the question. A list endpoint is possible later for a voice picker (not verified in this ADR). |
| A-d | Put ElevenLabs in `providers.json` with empty `models` | Rejected: breaks the frontend validator, leaks a speech provider into chat pickers, and forces every catalog-mounting adopter to re-cut its file. |
| A-e | Hard-code ElevenLabs into `KeysPage` (another FE list) | Rejected: a third copy of the speech list after `SPEECH_PROVIDERS` and `AgentVoicePanel`'s; the descriptor SSoT removes one instead. |
| H-a | **Higgsfield through the documented public API** (this ADR's Decision H) | Accepted **subject to H0**. |
| H-b | Higgsfield through a third-party aggregator (fal, Replicate, Segmind) | Not proposed: none was found that exposes Higgsfield's audio job types, and it adds a vendor and a terms layer. Search results show Seed Audio itself offered by other platforms (Krea, ComfyUI partner nodes, Runware, Leonardo; not verified further) — that would be a separate "add Seed Audio" decision, not Higgsfield. |
| H-c | Call the CLI's `fnf-api-gw…/developer/v2alpha` gateway | Rejected: per-user OAuth token held server-side, undocumented alpha paths that can change without notice, and §11.5. |
| H-d | Shell out to the `higgsfield` CLI from the backend | Rejected: same token problem, a binary in the image, no tenant isolation. |
| H-e | Mirror ADR 0411's non-durable poll (no job record) | Rejected: a timeout abandons a billable job and a retry pays again — exactly the unknown-outcome failure DeckTalk asked to prevent. |
| H-f | A new two-field credential type in the store | Rejected: the store holds one string per ref, and `keyId:secret` is Higgsfield's own wire form. No new seam needed. |
| H-g | Do nothing for Higgsfield | The outcome if H0 fails. Decision A still ships. |

---

## 7. Recommendation

1. **Approve Decision A (P-A0 → P-A3) now.** It unblocks DeckTalk's ElevenLabs narration with the
   user's own key, costs nothing per check (to be confirmed by P-A0 on the user's account), adds no
   wire surface, and makes adopters add nothing to their provider catalogs.
2. **Approve only H0 for Higgsfield.** Audio is not on Higgsfield's documented public API today; ask
   Higgsfield and measure before any code. If H0 passes, approve H2–H3 with `seed_audio_1_5` first.
   Leave `elevenlabs_v4` out unless a user asks for it.
3. **Approve H1 separately.** It fixes a real double-charge risk on every existing speech provider,
   and it changes behaviour for callers that retry after a timeout.
4. **Route Q-W1** (the discovery under-advertisement) as its own fix before any new provider is
   advertised.

---

## 7a. Decisions (user, 2026-12-03)

The user approved this ADR on 2026-12-03 (~12:15Z), in the release manager's session
(`openwop-app-14`: "Approve openwop-app ADR-1212"), relayed to this ADR's author. Approved scope:

| Item | Decision |
|---|---|
| **Decision A**: P-A0 (measure with the user's ElevenLabs key), P-A1 (`verifySpeechVoice`), P-A2 (the verify route), P-A3 (the speech-provider descriptor list, the Keys-page section, `AgentVoicePanel` on the shared list) | **Approved to build.** P-A4 is DeckTalk's change in DeckTalk's repo. |
| **H1**: provider-generic speech-job record, served-if-recorded and `speech_outcome_unknown` for all speech providers, `aiOrigin` on speech assets | **Approved to build.** This closes Q-H6: a node retry after a timed-out synchronous TTS call fails `speech_outcome_unknown` instead of paying again. |
| **H0**: the written inquiry to Higgsfield and one free estimate call | **Approved in principle, and needs the user.** The user sends the inquiry (draft in Appendix A) and creates the Higgsfield API key for the estimate call. No agent sends the email or holds the key. |
| **H2–H4**: the `higgsfield` provider | **Gated on H0.** Not built until H0 passes and is recorded here. |
| `elevenlabs_v4` through Higgsfield | **Skipped**, as § 3.10 recommends. Not built even if H0 passes, unless a user asks for it later. |
| Q-W1 (discovery under-advertisement) | Not decided here. It is still routed separately and is still a prerequisite for H3. |

**Correction, 2026-12-03 (later the same day): Higgsfield REJECTED by the user.** The user's words, relayed
by the release manager (`openwop-app-14`): "Skip the email to support@higgsfield.ai and scratch that
integration". The rows above are kept as the earlier decision; this one supersedes the Higgsfield
parts of them:

| Item | Decision |
|---|---|
| **H0** (the inquiry and the estimate call) | **Rejected.** No inquiry is sent. Appendix A is withdrawn. |
| **H2–H4** (the `higgsfield` provider) | **Rejected.** No Higgsfield provider is built. |
| Decision A (P-A0–P-A3) and **H1** | **Unchanged: approved and in build.** H1 covers the four existing speech providers (MiniMax, OpenAI, Google, ElevenLabs); the Higgsfield-specific half of § 3.5 (resend with the same `Idempotency-Key`, polling, cancel, download) does not apply. |
| Q-W1 | Unchanged and still routed separately. It no longer gates anything here, since H3 is gone; it still stands on its own for `elevenlabs` and `replicate`. |

Q-H1 to Q-H5 in § 8 are moot.

## 8. Open questions

| Id | Question | Owner / how it closes |
|---|---|---|
| Q-A1 | Does `GET /v1/voices/{id}` consume ElevenLabs credits? | P-A0, measured on the user's account. |
| Q-A2 | What status and body does ElevenLabs return for an unknown voice id, and for a scoped key without voice access? | P-A0. |
| Q-A3 | Can `available_for_tiers` / `permission_on_resource` tell in advance that a Voice Library voice will fail on the user's plan? | P-A0; if yes, the verifier returns a `usable: false` hint. |
| Q-A4 | Should the speech-provider descriptor list carry ElevenLabs' regional API hosts (EU/IN/SG residency) per credential? | User; default stays `api.elevenlabs.io` plus the existing env override. |
| Q-H1 | Are Higgsfield's audio models, voices and estimate available on `api.higgsfield.ai` with key auth, and at which paths? | H0, Higgsfield in writing. |
| Q-H2 | How long does Higgsfield remember an `Idempotency-Key`, and what happens on concurrent same-key submits? | H0; sets `OPENWOP_HIGGSFIELD_IDEMPOTENCY_WINDOW_S`. |
| Q-H3 | Is `POST /estimate/{model}` free? Which CDN host(s) serve audio outputs (the download allowlist)? | H0. |
| Q-H4 | A full legal read of Higgsfield's Terms (October 23, 2026), in particular §5.1(iii) as extracted, before client delivery. | User (legal). |
| Q-H5 | Do any ElevenLabs plan conditions reach a user who buys ElevenLabs-model audio through Higgsfield? | Only if `elevenlabs_v4` is ever built. |
| Q-H6 | ~~Approve H1's behaviour change: a node retry after a timed-out synchronous TTS call fails `speech_outcome_unknown` instead of paying again?~~ | **Closed 2026-12-03: approved** (§ 7a). |
| Q-W1 | v2 discovery advertises no `speechSynthesis` / `imageGeneration` / `videoGeneration` and omits `elevenlabs` and `replicate` from `providers`, while the host serves them. Fix as its own change (and check the conformance impact of advertising each flag). | Release manager to route; prerequisite for H3. |
| Q-W2 | Should the v2 corpus gain per-capability provider subsets so a speech-only provider is not implied for `ctx.callAI`? | `../openwop` RFC idea; not a blocker. |

---

## 9. Sources

Higgsfield (fetched 2026-12-03):

- Authentication — https://docs.higgsfield.ai/docs/authentication.md
- Requests and lifecycle — https://docs.higgsfield.ai/docs/concepts/requests.md
- Headers (Idempotency-Key, Hf-Expires-After, hf_webhook) — https://docs.higgsfield.ai/docs/api-reference/headers.md
- Idempotent requests — https://docs.higgsfield.ai/docs/concepts/idempotency.md
- Errors and retries — https://docs.higgsfield.ai/docs/concepts/errors.md
- Billing and retention (estimate endpoint) — https://docs.higgsfield.ai/docs/concepts/billing-and-retention.md
- Model API reference (image + video only) — https://docs.higgsfield.ai/docs/models.md
- Documentation index — https://docs.higgsfield.ai/docs/llms.txt
- OpenAPI 2.0.0 (9 paths, `Key {api_key_id}:{api_key_secret}`) — https://docs.higgsfield.ai/docs/openapi.json
- FAQ — https://docs.higgsfield.ai/docs/help/faq.md
- Terms of Use (last updated October 23, 2026) — https://higgsfield.ai/terms
- Help center, ownership and commercial use — https://higgsfield.ai/creator-hub/help-center/account/who-owns-my-generations-and-can-i-use-them-commercially
- CLI: `@higgsfield/cli` 1.2.2 (`53301ead`, built 2026-10-16), installed locally; read-only `--help`,
  `model list --audio`, `model get <job_type> --json`, `voices list --json`, and `strings` on the binary.
  No login, no generation, no cost call.

ElevenLabs (fetched 2026-12-03):

- Get voice — https://elevenlabs.io/docs/api-reference/voices/get
- Authentication (`xi-api-key`, scoped keys) — https://elevenlabs.io/docs/api-reference/authentication
- API cost (help center) — https://elevenlabs.io/docs/help-center/technical/how-much-does-it-cost-to-use-the-api
- API pricing — https://elevenlabs.io/pricing/api

OpenWOP corpus (`../openwop` at `7e14a327d`):

- RFC 0105 — `RFCS/0105-speech-synthesis-adapter.md` (§A provider routing, §C failure codes)
- RFC 0067 — `RFCS/0067-provider-catalog-conventions.md` (§C non-normative vocabulary)
- v2 host services — `spec/v2/core/host-services.md` § `aiProviders`
- v2 facet — `spec/v2/facets/aiProviders.schema.json`

---

## Appendix A — H0 inquiry to Higgsfield (WITHDRAWN)

Withdrawn 2026-12-03: the user rejected the Higgsfield integration (§ 7a), so the draft was deleted
unsent. It is in this file's history at `1f69a54c57`.
