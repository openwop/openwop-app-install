# ADR 0167 — Campaign Studio: real outbound ad-platform dispatch (Meta / Google / TikTok)

| Field | Value |
|---|---|
| **Status** | implemented (Phases 1–3 + dry-run per the phase table, 2026-06-28; header corrected 2026-07-03 — it had lagged at "Proposed" after the phases landed). The payload-seam limitation is **CLOSED by ADR 0223** (2026-07-03): documented-complete payloads, media-upload legs, Customer Match member upload, and a LinkedIn strategy — see the correction notes at "Known limitation" below. |
| **Date** | 2026-06-28 |
| **Feature(s)** | a host **ads-dispatch adapter** + `feature.campaign-channels.nodes.publish-ad-variants` (ADR 0166) + RFC 0045 `actions` on the ad connection packs |
| **Depends on** | The Connections broker + `brokeredPost`/`brokeredFetch` (`host/brokeredEgress.ts`), OAuth flows + refresh daemon (`features/connections/`), `connectorInvoker.ts`, the slack/sms/email adapter precedent; ADR 0024 (Connections), 0159 (ad connection packs), 0166 (publish last-mile + the documents fallback) |
| **RFC gate** | **None.** Rides the **already-Accepted** RFC **0045** (connector-action model), **0046/0047** (host credentials + OAuth flows), **0079** (credential-provenance + egress policy), **0095** (connection packs). A `/prd` five-architect intake (2026-06-28) confirmed the outbound credential-bearing dispatch surface is fully specified by these — a new RFC would re-spec RFC 0045 (the fork anti-pattern). **This is host work.** |

## Context

ADR 0166 shipped the honest stopgap for `ad_variants`: a **document handoff** the user pastes into the ad platform, because openwop-app had no outbound platform dispatch. It named the real thing — pushing a generated ad to a live Meta/Google/TikTok campaign — as "a large, RFC-gated effort." **That RFC-gated assumption was wrong**, and an intake corrected it:

- **The wire is already specified (Accepted).** RFC 0045: an *action* is a normal side-effecting node that makes an authenticated outbound call to create a remote resource — *"it does not introduce a new execution kind."* RFC 0046/0047: `connectionId`→OAuth-token resolution is host-side, sandbox-only, **never on the wire**. RFC 0079: credential-bearing **egress** is audience-bound with `egress.decided` events. `idempotency.md` Layer 2 + `replay.md` make a remote create **replay-safe** (`invocationId = sha256(runId:nodeId:attempt:providerKey)` + recorded-fact events).
- **openwop-app already has the host arm.** The Connections broker does OAuth `authorization_code` + refresh (`features/connections/{oauthFlow,refreshDaemon,serviceAccountJwt}.ts`); `host/brokeredEgress.ts` exposes `brokeredPost`/`brokeredFetch` (resolves a Connection's secret into the `Authorization` header and posts); **`slackAdapter`/`smsAdapter`/`emailAdapter` already do credentialed outbound dispatch through the broker** — the exact pattern. The host advertises `connections.packsSupported`.
- **Reference packs exist.** `vendor.myndhyve.ads-publish-{meta,google,tiktok}` already do the Meta v21 / Google v18 / TikTok v1.3 pipelines (created-paused, cascade rollback) on MyndHyve's `workflow-runtime`, passing RFC 0045/0046/0047 conformance — proving the mechanism.

What's **missing** in openwop-app is small and concrete: the ad connection packs (`google-ads`/`meta-ads`/`linkedin-ads`) declare `provider`/`auth`/`reach` but **no RFC 0045 `actions`**; there's no ads adapter composing the broker; and `publish-ad-variants` only writes a document. This ADR closes that — **no new wire, no new RFC.**

## Decision

**Add a host `ads-dispatch` adapter (the `slackAdapter` precedent) that composes `brokeredPost`/`brokeredFetch` through a configured ad-platform Connection, and have `publish-ad-variants` invoke it when a Connection is present — else fall back to the ADR 0166 document handoff.** Honest degradation: dispatch only when a real connection is configured; otherwise the working document path.

1. **`host/adsAdapter.ts`** — `makeAdsAdapter(deps: BrokeredEgressDeps)` exposing `publishAd({ platform, connectionId, campaign, adSet, ad, creative })` → runs the platform's create pipeline via `brokeredPost` (campaign → ad-set/group → ad), **created `PAUSED`**, returns `{ platformCampaignId, platformAdSetId, platformAdId, reviewStatus }`. Per-platform request mappers (Meta graph v21, Google ads v18, TikTok business v1.3). The broker owns auth; the adapter owns the per-platform request/response shape — exactly as `slackAdapter` owns the Slack body shape. **Adapter invariants (load-bearing):**
   - **Pin the egress host.** `brokeredPost` does **not** pin the destination to the provider's `apiHosts` (only `brokeredFetch` does); so the adapter MUST build the URL from a **hardcoded host constant** (`graph.facebook.com` / `googleads.googleapis.com` / `business-api.tiktok.com`) and **never** derive it from brief/agent-controlled input — else a token-bearing request could be aimed off-provider.
   - **Stamp provenance explicitly.** Call `stampConnectionUse(...)` per successful create (the `slackAdapter` precedent) so the RFC 0079 audience-binding record lands in `run.metadata.connectionUse[]` — it is **not** automatic.
   - **created-PAUSED is a literal in the mapper**, never an overridable input.
   - **TikTok uses an `Access-Token` header, not `Bearer`** — `brokeredPost`'s `authScheme` only does bearer/basic, so the adapter adds a custom-header path for TikTok.
   - **Google needs a second header** (`developer-token`) on every call. **Correction (Phase 2, per `/architect`):** this is NOT a per-user Connection secret — the developer-token is an **app/manager-account-level** credential (one per integration), so it lives host-side as **operator config** (`OPENWOP_GOOGLE_ADS_DEVELOPER_TOKEN`, read through a `resolveDeveloperToken(tenantId)` seam that leaves the BYOK-per-tenant door open), mirroring `OPENWOP_OAUTH_*_CLIENT_SECRET`. The broker stays the sole authority for the per-user OAuth token; the developer-token rides a new `brokeredPost` `extraHeaders` param (which strips any `authorization` override).
2. **RFC 0045 `actions[]` on the ad connection packs** — `examples/connection-packs/{meta-ads,google-ads}/pack.json` gain `actions` (`create-campaign`, `create-adset`, `create-ad`) binding to the adapter, so the capability is portably declared (RFC 0045 §B: each `actions[].typeId` resolves to a real node).
3. **`publish-ad-variants` (ADR 0166) gains a dispatch branch** — if the brief/inputs resolve an ad-platform `connectionId`, invoke `ctx`'s ads adapter to publish (paused); **on no connection / capability-missing → the existing document handoff** (unchanged). The node returns either `{ campaign: { platformCampaignId, reviewStatus } }` or `{ document }`.
4. **Replay-safe via an adapter-owned idempotency map** (NOT "by construction"). The host's Layer-2 invocation log (`executor/invocationLog.ts`) is keyed on `(runId, nodeId, attempt)` and is consumed only by `aiProvidersHost` — `brokeredPost`/the existing adapters do **not** consult it, and a `:fork` mints a **new runId**, so it cannot dedup across a fork. The local publish nodes (ADR 0162/0166) are fork-safe by deriving a deterministic *local* id from stable inputs and short-circuiting — but an ad platform **assigns** the id, so that trick is unavailable. Therefore `adsAdapter` MUST keep its **own durable idempotency-key → platformCampaignId map**, keyed on **fork-stable business inputs** (`briefId:platform:adObjectHash`, never `runId`), **consulted before** the `brokeredPost` create: a same-run retry, a sweeper re-dispatch, or a `:fork` all return the recorded platform id — **no duplicate paid campaign**. The platform ids surface in the node `outputs` (the slack/sms/email precedent emits no custom run-event — it returns outputs + stamps provenance); they are content-free (no token, no creative bytes).

### Key design decisions

| Decision | Choice | Rationale |
|---|---|---|
| New RFC? | **No** — rides Accepted RFC 0045/0046/0047/0079/0095 | The intake proved the surface exists; a new RFC re-specs 0045. Host work per the "rides an Accepted RFC ⇒ no RFC" rule. |
| Mechanism | A broker-composing **adapter** (slack/sms/email precedent), not a bespoke HTTP client | Reuses OAuth resolution, refresh, egress audience-binding, secret redaction — no second credential path. |
| Created state | **PAUSED is a hard invariant** — the adapter never creates an active/spending ad | No auto-spend; a human activates on-platform. The single most important safety norm. |
| Human gate | A `core.approvalGate` predecessor MUST sit on the dispatch branch — `publish-ad-variants` runs only after explicit human approval | AI-generated ad copy must pass a person before a paid object is created. **Structural, not asserted:** the workflow that runs `publish-ad-variants` (the orchestration dispatch step) MUST gate it behind an approval node — `created-PAUSED` is the backstop, not the gate. |
| Degradation | No connection ⇒ the ADR 0166 **document handoff** | Honest: the working path always exists; dispatch is the upgrade when a real connection is present. |
| Idempotency / replay | An **adapter-owned** durable idem-key→platformId map keyed on fork-stable inputs (`briefId:platform:adObjectHash`) | The Layer-2 `invocationId` log is `runId`-keyed (fork-unsafe) **and** not consulted by the egress path; the deterministic-local-id trick (ADR 0162/0166) can't apply to a platform-assigned id. A fork/retry MUST NOT create a second campaign (`replay.md`). |
| Credential safety | Token resolved in-broker only (`brokeredPost` → `resolveConnectionCredential`); never passed by the node, never in inputs/events/debug/replay | Inherits `credential-payload-redaction` (RFC 0046). Audience-binding (RFC 0079) is **explicit** — the adapter MUST call `stampConnectionUse` + pin the host; it is not free. |
| Run events | **None custom** — ids ride node `outputs` + `connectionUse` provenance (the slack/sms/email precedent) | Avoids inventing an `ad.*` event family; nothing that even looks like a wire addition. |

### Non-goals

- **Organic social posting** (LinkedIn/X/IG feed posts) — no platform API for it exists in the source (MyndHyve is ad-only); `social_posts` stays the ADR 0166 document handoff.
- **Budget optimization, scheduling/dayparting, A/B rotation, performance-driven pausing** — later (ADR 0159 connectors own inbound metrics; activation timing is a follow-on).
- **Auto-activation** — out of scope by safety design (created-paused MUST).
- **A new capability flag / event family on the wire** — the intake found `egress.decided` (RFC 0079) + recorded-fact events already cover it; no normative additions.

> **Known limitation (all three phases):** the per-platform request **bodies are minimal — the dispatch SEAM, not production-complete payloads.** Live Meta/Google/TikTok create calls require more fields (e.g. Meta creative+page, Google RSA already padded but needs a real `finalUrls`/landing flow, TikTok adgroup `placements`/`schedule`/`optimization_goal` + ad `identity_id`/media). They will 400 against the live APIs until fleshed out — bounded-safe (a rejection fails closed → no spend; everything is created PAUSED regardless). Completing the payloads (incl. asset/media upload) is the follow-on past the seam.
>
> **Correction (2026-07-03, ADR 0223):** this limitation is **closed**. The create bodies are now **documented-complete** (authored to the platforms' current public API doc shapes — Meta v21 real `adcreatives` + required `pageId`, Google v18 mandatory `finalUrls` + network settings, TikTok v1.3 adgroup delivery fields + required `identityId`), the **media-upload legs** ship (Meta `adimages`, TikTok image upload — bytes resolved host-side from the media library), the ADR 0217 Google **Customer Match member upload** is complete, and a **LinkedIn strategy** joins the three. Every invariant in the table above stands; the idem key now also hashes the creative-affecting inputs. What remains honest-incomplete (targeting specs, live-sandbox verification as an operator step) is named in **ADR 0223**.

## Phased plan

| Phase | Scope | Gate |
|---|---|---|
| **1 — Meta** | `host/adsAdapter.ts` (Meta v21 pipeline, created-paused literal, cascade rollback, **hardcoded `graph.facebook.com` host**, **adapter-owned idem-key→platformId map**, **`stampConnectionUse` per create**) + `meta-ads` pack `actions[]` + `publish-ad-variants` dispatch branch behind a `core.approvalGate` (documents fallback preserved) + a mock-broker route test asserting: a same-run retry **AND a `:fork` (new runId)** both reuse the platform id (no duplicate); created-paused; `connectionUse` stamped + audience-bound; no token in any output/event; no-connection → document fallback | backend tsc + tests |
| **2 — Google** | Google Ads v18 mapper (+ developer-token as **operator host-side config**, not a Connection secret) + `brokeredPost` `extraHeaders` + `google-ads` pack `consumerNodes` + tests | backend tsc + tests |
| **3 — TikTok** | TikTok business v1.3 mapper (`Access-Token` header; no rollback) + pack `actions[]` + tests | backend tsc + tests |

Each phase: **`/architect` before · `/code-review` after**. `/ux-review` N/A (chat/agent-driven; no new UI). Phase 1 lands the pattern; 2–3 are per-platform mappers on the same seam.

## Alternatives considered

1. **Author RFC 0120 (a new outbound-dispatch capability).** Rejected — the intake proved RFC 0045/0046/0047/0079 already specify it + reference packs are live; a new RFC re-specs 0045 (fork).
2. **Keep only the ADR 0166 document handoff.** Rejected as the ceiling — it's the honest *fallback*, but a configured connection should publish for real (the whole point of Campaign Studio's last mile).
3. **A bespoke per-platform HTTP client (port MyndHyve's clients verbatim).** Rejected — bypasses the broker's OAuth/refresh/egress-audience/redaction guarantees; the adapter-over-broker pattern (slack/sms/email) is the sanctioned seam.
4. **Auto-activate created ads.** Rejected — created-paused is a safety MUST; no auto-spend.

## Consequences

- A configured Meta/Google/TikTok connection turns an approved `ad_variants` draft into a real **paused** campaign in one chat turn; no connection → the ADR 0166 document, unchanged. The five-channel last mile is now real where a connection exists.
- Establishes the **ads-dispatch adapter** as the outbound-platform seam (the same shape future paid channels reuse).
- Corrects ADR 0166's "RFC-gated" deferral: outbound dispatch was always host work riding Accepted RFCs.

## Operator setup — enabling real dispatch

Real dispatch is **opt-in and off until configured**; with nothing set up, `publish-ad-variants`
produces the ADR 0166 document handoff (no platform calls). To enable it:

1. **Connect the platform (per acting user).** The user authorizes a Connection for the
   provider — `meta-ads`, `google-ads`, and/or `tiktok-ads` — through the existing Connections
   broker (OAuth). The operator supplies the OAuth **client id/secret host-side** (ADR 0024 §7 /
   `OPENWOP_OAUTH_*`), never in the connection pack.
2. **Google only — set the developer-token.** `OPENWOP_GOOGLE_ADS_DEVELOPER_TOKEN=<token>` (an
   operator/manager-account-level credential, not per-user). **Without it, Google dispatch
   fails closed** → the document handoff (it never sends a blank-header call).
3. **Target a real account to dispatch.** The agent/caller passes the node `adAccountId` (the
   public Meta `act_<id>` / Google customer id / TikTok advertiser id) and `platform`
   (`meta` | `google` | `tiktok`, default `meta`); for Google also a `landingUrl`. No
   `adAccountId` ⇒ document handoff (the safe default).
4. **Safety — campaigns are created PAUSED.** A dispatched campaign **never spends**; a human
   reviews and **activates it in the ad platform UI**. The Campaign Strategist agent additionally
   gates dispatch behind explicit chat approval (the agent-driven HITL).

> **`OPENWOP_{META,GOOGLE_ADS,TIKTOK_ADS}_API_BASE` are TEST-ONLY** overrides (point the adapter
> at a mock); **never set them in production** — the adapter pins the real platform hosts by default.

**Known limitations (see Non-goals + the Phase-3 note):** the per-platform request **bodies are
the seam, not production-complete** (they will 400 against the live APIs until fleshed out — but
fail closed, no spend); **media/asset upload** is not yet wired; and the Meta cascade-delete
rollback is best-effort PAUSED-safe until **RFC 0120** (connection-pack `apiHosts`) lands and the
ad packs declare their API hosts (then `brokeredFetch` DELETE works for real).

> **Correction (2026-07-03, ADR 0223):** the first two limitations are closed — payloads are
> documented-complete and the Meta/TikTok media-upload legs ship (see ADR 0223, which also adds
> LinkedIn dispatch + `OPENWOP_LINKEDIN_ADS_API_BASE` to the TEST-ONLY override note above).
> Operator additions per platform: Meta dispatch now also needs the node `pageId`; TikTok needs
> `identityId`; Google needs `landingUrl`. The RFC 0120 apiHosts point had already landed (#1006).

## Implementation log

| Phase | Status | Evidence |
|---|---|---|
| 1 | ✅ Done | `host/adsAdapter.ts` — `makeAdsAdapter` composes `brokeredPost` for the Meta v21 campaign→adset→ad pipeline: **created-PAUSED literal** (no auto-spend), **hardcoded `graph.facebook.com` host** (never input-derived), **fork-stable idempotency map** (`DurableCollection('ads:dispatch')` keyed on `tenant:briefId:platform:adHash`, NOT runId → a `:fork` reuses the recorded platform ids), explicit **`stampConnectionUse`** (RFC 0079) on success only, **best-effort host-pinned-DELETE cleanup** on a mid-pipeline failure (un-deletable objects are left PAUSED — no spend; guaranteed cascade-delete needs `apiHosts` on the pack, a fast-follow). Wired `ctx.ads` in `executor.ts` + `executor/types.ts` (slack/email precedent). `publish-ad-variants` gained the dispatch branch: dispatch when an `adAccountId` is targeted + a connection exists; `no_connection` → the ADR 0166 document fallback; a real failure surfaces (no silent fallback). **Human gate (Phase 1):** dispatch is **opt-in by `adAccountId`** + the Strategist agent's chat HITL approves the draft before invoking the node; `created-PAUSED` is the backstop — a workflow that invokes the node directly MUST add a `core.approvalGate` predecessor (the structural gate, a wiring concern for the workflow path). `meta-ads` pack links the node via `consumerNodes` (the formal RFC 0045 `actions[]` needs a connection-pack-manifest schema change — deferred). **Code-review fixes applied:** collision-safe hashed idem key; idem read/write + stamp defended so the adapter never throws (the `types.ts` contract); honest best-effort host-pinned-DELETE cleanup; concurrency caveat documented (PAUSED-bounded). **Tests: `ads-adapter-meta.test.ts` 4/4** (paused pipeline + token + provenance; **fork-stable idempotency** — new runId/same briefId reuses ids, zero new campaign POSTs; PAUSED-safe fail-closed + no idem record on failure; no_connection) + `campaign-channels-publish-docs.test.ts` +4 (dispatch branch, no_connection→document fallback, real-failure surfaced, no-account→document default). tsc clean; campaign/executor/adapter regression green (45). `/architect` (the ADR review, GO-with-fixes — all applied) + `/code-review`. |
| 2 | ✅ Done | **Refactored `adsAdapter` to a `PlatformStrategy`** (the `/architect` boundary fix): a shared spine (`publishAd`) owns the fork-stable idem lookup/record + provenance stamp; `metaStrategy` (Phase-1 pipeline lifted verbatim) + new `googleStrategy`. Fixed the Phase-1 reuse bug (`platform: 'meta'` → `prior.platform`). **`brokeredPost` gained `extraHeaders`** (additive; case-insensitively strips any `authorization`/`content-type` override → broker stays the sole credential authority — slack/email/sms/Meta unaffected). **`googleStrategy`** — budget→campaign→adGroup→adGroupAds `:mutate` against hardcoded `googleads.googleapis.com/v18`, all PAUSED, `resourceName` parse, budget→campaign dep, OAuth Bearer (broker) + **`developer-token` as operator config** (`OPENWOP_GOOGLE_ADS_DEVELOPER_TOKEN` via a `resolveDeveloperToken(tenantId)` seam, **fail-closed if empty**), remove-mutate cleanup. `AdPlatform`→`'meta'\|'google'`; `publish-ad-variants` gained a `platform` input (default meta); `google-ads` pack `consumerNodes` += the node. **Tests: `ads-adapter-google.test.ts` 5/5** — paused 4-step mutate pipeline + **both** headers (Bearer + developer-token); **fork-stable idempotency** on the google key (new runId reuses ids, zero mutates, `platform:'google'`); **fail-closed no_developer_token** (no call); no_connection; **CRITICAL — a caller's `Authorization`/`authorization`/`AUTHORIZATION` in `extraHeaders` cannot override the broker token** (a genuine custom header still passes). tsc clean; egress/adapter/pack regression green (broker change safe for slack/email/sms). `/architect` (GO-with-changes — all applied: case-insensitive strip, `prior.platform` fix, strategy extraction, env-not-Connection-secret, ADR reconciled) + `/code-review` (SHIP-with-fixes — applied: RSA **≥3 headlines / ≥2 descriptions + `finalUrls`** (threaded `landingUrl`) so the Google happy path is actually valid; **`no_developer_token` (operator config not ready) degrades to the document handoff** rather than failing the user, while the adapter still fails-closed (no blank header); `.trim()` in the header strip). |
| Dry-run | ✅ Done | **Preview-before-dispatch** (additive, all three platforms). `PublishAdArgs += dryRun?: boolean`; each strategy's `post`/`mutate`/`create` helper, when `dryRun`, records `{step, body}` into a `plan` and returns a placeholder id (so dependent steps still build the next payload) **without any HTTP** — the strategy returns `{kind:'preview', plan}`. The spine branches on `dryRun` BEFORE the published short-circuit: it resolves the plan and returns `{outcome:'preview', platform, plan, alreadyDispatched, platformCampaignId?}`, **persisting nothing** and never collapsing to `published` (a preview must stay side-effect-free). It surfaces `alreadyDispatched` (a prior fork-stable idem record exists) so a UI can warn the real run would be a no-op. A preview builds even when the platform CONFIG is not ready — Google's `no_developer_token` fail-closed is gated on `!dryRun`, so you can preview the exact PAUSED payloads before wiring credentials. `executor/types.ts` `ctx.ads` gained the arg + the `preview` outcome; `publish-ad-variants` passes `dryRun` and returns the plan as `outputs.preview` (NOT the document handoff — that would publish). **Tests: `ads-adapter-dryrun.test.ts` 4/4** — Meta/Google/TikTok each return a created-PAUSED plan and make **ZERO platform calls** (the load-bearing assertion), Google previews with no developer-token, and a preview after a real dispatch reports `alreadyDispatched:true` + still calls nothing. tsc clean; ads-adapter + node-pack regression green (45). **`/architect` follow-ups applied:** the preview now also returns **`connectionReady`** — a SELECTION-only `connectionExists()` check (extracted from `resolveConnectionCredential` so the two share one selector; stops BEFORE `liveSecretFor`, which can OAuth-refresh = egress) so a previewed plan can't surprise-fail `no_connection`, without breaking the zero-call invariant. Platform→provider id is now a single `PLATFORM_PROVIDER` map (strategies + readiness check share it — no drift). The `alreadyDispatched`/`connectionReady` **consumer contract** is documented at the `ctx.ads` boundary (`executor/types.ts`). The CAS-concurrency note (idem map not compare-and-swap-guarded) is accepted as-is — PAUSED-bounded, no money risk. The Meta-rollback-no-op (#4) + pack `apiHosts` declaration (#5) were owned by the **RFC 0120 reference-host arm** (openwop-app-1) and have since **LANDED on main** (openwop-app#1006, `306f6d86`, ADR 0169): `toProviderManifest` now reads `provider.apiHosts` and `meta-ads` declares `['facebook.com']`, so the Meta cascade-delete `brokeredFetch` DELETE now reaches the host and actually deletes (no longer a PAUSED-safe no-op). This branch is rebased on `306f6d86`; the rollback path here (`brokeredFetch` via the `PLATFORM_PROVIDER` map) inherits that fix with no change. connections/broker/egress regression green (113). |
| Cascade-delete e2e | ✅ Done | **End-to-end proof of the Meta cascade-delete rollback** (closes the architect-review #4 + openwop-app-1's flagged witness gap). `ads-adapter-meta.test.ts`'s rollback test previously asserted a **no-op** ("without apiHosts registered it safely no-ops — so we don't assert a hit") because it only `createSecretConnection`s and never registered the provider's `apiHosts`. Now that #1006 makes `apiHosts` loadable (the `meta-ads` pack declares `['facebook.com']` in production), the test registers the `meta-ads` provider WITH `apiHosts` — pointed at the loopback test host, since the schema rejects IP literals so `loadConnectionPacks` can't drive a recorder — and asserts the host-pinned `brokeredFetch` DELETE **actually fires**: exactly ONE DELETE, targeting the orphaned `/campaigns-<id>` object, Bearer-authed by the broker. Create-path tests use `brokeredPost` (never pins) so are unaffected. **Tests: `ads-adapter-meta.test.ts` 4/4** (rollback now proves the real DELETE); ads cluster + connection/apiHosts regression green (37). tsc clean. |
| 3 | ✅ Done | **Broker auth-header extension** (the `/architect` GO-with-changes): `AuthScheme += 'raw'` (token verbatim, no prefix — `authHeader` made a real three-way, not a type-widen) + `brokeredPost` `authHeaderName?` (default `authorization`); the broker writes its secret under `[authName.toLowerCase()]` and the `extraHeaders` strip now removes the **resolved** auth-header name (so a caller can't override the broker's `Access-Token` whatever the header is named). Backward-compatible (default `authorization`+`bearer`). **`tiktokStrategy`** — campaign→adgroup→ad `/create/` against hardcoded `business-api.tiktok.com/open_api/v1.3`, **`Access-Token` raw header** (no `Authorization`), `advertiser_id` in the BODY (never the URL), `operation_status:'DISABLE'` literal (paused), TikTok `{code:0}`-success / non-zero-error parse, **no rollback** (objects left DISABLE = no spend, the source-app behavior). `AdPlatform`→`+'tiktok'` (adapter + both inline `ctx.ads` unions in `types.ts`). **CRITICAL node fix:** the platform resolver was a binary `=== 'google' ? 'google' : 'meta'` that would have silently routed `tiktok`→meta (a paid object on the wrong platform) — now an explicit allow-set. **New `tiktok-ads` connection pack** (RFC 0095, mirrors meta-ads — `consumerNodes`, no `actions[]` which the manifest schema rejects). **Tests: `ads-adapter-tiktok.test.ts` 5/5** — paused 3-step pipeline + **raw `Access-Token` (no Bearer/Authorization)**; `{code≠0}`→failed + no rollback; fork-stable idempotency on the tiktok key; no_connection; **CRITICAL — no case-variant of `Access-Token` in `extraHeaders` survives the custom-name strip** + node allow-set routing test. tsc clean; egress/adapter/pack regression green (broker change safe for slack/email/sms/meta/google). `/architect` (GO-with-changes — all applied) + `/code-review`. |

## Addition 2026-12-26 — the campaign holds the ad account

**Found:** dispatch is opt-in by `adAccountId`, and nothing on the campaign page ever supplied
one. The fan-out, Generate, retry and autopilot all start the ad channel with a brief only, so
every approved ad draft became a document while the screen said it became a paused campaign.

**Decision:** the campaign stores the choice (`campaign.adTarget`, set on the Plan step):
platform, ad account, landing page, starting daily budget with its currency, and the one extra
fact the platform needs (Meta Page, TikTok identity, Google's EU declaration, which a person
answers and nothing pre-fills). `publish-ad-variants`, given no `adAccountId`, reads it from its
run's own campaign (`ctx.features['campaign-orchestration'].adTarget`, by run tag, never by
argument). One read covers every way a channel run starts. An `adAccountId` input still wins.

**Rejected:** passing the account through each starter's inputs (four places, and a run started
before the choice would miss it); choosing a connected account automatically (a connection holds
no account id, and guessing where money goes is not the host's to do).

**Unchanged:** ads are created PAUSED; the adapter still refuses an account held by another
client, and still applies the spend gate. A campaign with no choice gets the document. A choice
that cannot be read fails the step and publishes nothing. The launch checklist warns, without
blocking, when an account is connected but none is chosen.

**Limits:** one platform per campaign, and one ad (the first approved one for that platform).
The budget's currency is what the person entered; it is not checked against the account's.
