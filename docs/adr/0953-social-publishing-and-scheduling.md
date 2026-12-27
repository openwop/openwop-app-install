# ADR 0953 — Social publishing and scheduling

Status: Accepted (2026-10-20, Campaign Studio build order). P0 is built: the post store, its CAS state machine,
the routes and erasure. Nothing publishes yet; every platform stays `unsupported` until David's vendor apps exist
and pass sandbox verification. See § Implementation record. · **Addition 2026-12-22: accepted, phases open** (social completion)

**Date:** 2026-10-19
**Program:** Campaign Studio (ADRs 0941–0962), Tier 2. Plan: the program brief
(David, 2026-10-19). Net-new planning, not a MyndHyve port.
**Feature:** **new feature-package `social-publishing`** (toggle `social-publishing`,
OFF, tenant) plus a host adapter `host/socialAdapter.ts`. Generation stays in
`campaign-channels`.
**Depends on:** 0941 (canonical campaign), 0942 (autonomy gate), 0945 (provenance and
AI-disclosure stamp), 0933 (content rules). **Composes:** 0157/0166 social drafts, 0024
connections broker, RFC 0095 connection packs, 0309/0787/0803 scheduler, 0619 egress
ledger, 0924 version-bound approval, 0921 client accounts, 0448 capability tokens,
0377 dashboard tiles. **Integrates with, not depends on:** 0956 (UTM governance;
until it lands, links use the existing pack UTM helper). **Feeds:** 0949 (social
experiments), 0956 (attribution), 0957
(client reports), 0960 (command center).
**RFC verdict:** **host-extension — no RFC.** See § RFC verdict.

## Context

Campaign Studio can generate social posts and route them through a review gate, but it
cannot publish them. The `publish-social-posts` node writes a Markdown "social calendar"
document for a human to paste into each platform. There is no schedule, no calendar view
and no engagement data.

Competitive frame (brief): GoHighLevel's Social Planner, HubSpot, Hootsuite and Sprout
schedule and post, and HubSpot Breeze offers "review before send vs send automatically".
None of them bind the approval to the exact content version, run each post as a
replayable step with a named agent, or isolate brand, connections and approvals per
client inside one agency workspace.

## Boundaries audit (state on `origin/main` at `74d5f18bc`)

Paths under `backend/typescript/src/`.

**What exists (single owners):**

| Concept | Owner | Evidence |
|---|---|---|
| Post generation | `campaign-channels` | channel `social_posts`, per-item refine (`features/campaign-channels/channelWorkflows.ts:28`); chain `campaign-studio.channel.social-posts` (`examples/workflow-chain-packs/campaign-channels/pack.json:233`) |
| "Publish" today | `feature.campaign-channels.nodes.publish-social-posts` | writes a DRAFT `campaign-social-calendar` document, "no live social dispatch" (`packs/feature.campaign-channels.nodes/pack.json`; ADR 0166 `:45`) |
| Brokered egress | `host/brokeredEgress.ts` | `brokeredPost` (`:70`, string body), `brokeredFetch` with `apiHosts` pinning (`:146-175`) |
| Egress dedup | `host/egressSentLedger.ts` | `EgressChannel = sms \| push \| voice \| chat \| data \| a2a` (`:47`), reserve/record/release (used by `host/smsAdapter.ts:90-106`) |
| Platform adapter pattern | `host/smsAdapter.ts`, `host/adsAdapter.ts` | sms: one provider, ledger-keyed (`smsAdapter.ts:45-108`); ads: per-platform strategy table (`adsAdapter.ts:825`), provenance stamp, hardcoded hosts |
| Scheduler | `host/schedulingService.ts`, `host/scheduleDaemon.ts` | `registerJob` (`schedulingService.ts:583`), one-shot sentinel `ONE_SHOT_CRON` + `firstFireAtMs` (`:61`, ADR 0309), horizon 366 days (`host/cronSchedule.ts:34`), fire-once (`scheduleDaemon.ts:95`, ADR 0787) |
| One-shot precedent | `features/scheduled-agent-chats/agentTools.ts` | `cronExpr: ONE_SHOT_CRON` (`:137`) |
| Approvals | `host/approvalService.ts` | `APPROVAL_KINDS` incl. `content-publish` (`:40-52`) |
| Inbound webhooks | `features/connections/inboundWebhooks.ts` | `registerInboundObserver` (`:323`); `InboundProvider` is a closed union (`:65`) |
| Connection packs | `examples/connection-packs/` | `meta-ads`, `linkedin-ads`, `tiktok-ads`, `google-ads` (ads scopes only); built-in `google` provider (`features/connections/providerRegistry.ts:140`). **No** Pages/Instagram publish, X, TikTok Content, or YouTube provider |
| Analytics | `features/analytics/analyticsService.ts` | `EventType = pageview \| event \| conversion` (`:36`) |
| Dashboard | `frontend/react/src/features/dashboard/allTiles.ts` | dashboard-owned tile registry (ADR 0377) |
| Month grid UI | `frontend/react/src/features/crm/BookingMonthGrid.tsx` | CRM-local; not in `ui/` |

**Findings:**

| # | Finding | Evidence |
|---|---|---|
| S1 | ADR 0166 calls live social dispatch "RFC-gated". ADR 0167 later showed the same claim for ads was wrong (outbound actions ride Accepted RFC 0045/0046/0047/0079/0095). The same reasoning applies to social | `0166…md:23-25,80,100`; `0167…md:9,13-19` |
| S2 | No social provider or pack exists; the ads packs carry only ads scopes | `meta-ads/pack.json` scopes `ads_read`, `ads_management` |
| S3 | The broker sends string bodies only; video upload to YouTube, LinkedIn and X needs binary or resumable upload | `brokeredEgress.ts:51-53,153-160` |
| S4 | `EgressChannel` has no `social` value | `egressSentLedger.ts:47` |
| S5 | No calendar primitive in `ui/`; the only month grid is CRM-specific | `BookingMonthGrid.tsx` |
| S6 | `campaign-brief`'s free-text product and the creative pipeline give posts no product-image provenance; ADR 0945 owns the fix, this ADR consumes it | brief § seam map |

**Precedent kept:** ADR 0404 built the webinars connector as a new adapter and
deliberately did **not** overload `AdsAdapter` (`features/webinars/feature.ts:1-8`).
Organic posting is a different contract from paid dispatch (no spend, a different
consent, a different rate-limit model), so it gets its own adapter on the same broker.

## Decision

### D1 — `socialAdapter` on the brokered-egress spine

```ts
// host/socialAdapter.ts — ctx.social (host API; not wire)
export type SocialPlatform = 'facebook-page' | 'instagram' | 'linkedin' | 'x' | 'tiktok' | 'youtube';
interface PublishPostArgs {
  platform: SocialPlatform; accountRef: string;        // page id, IG user id, org urn, channel id…
  text: string; link?: string;                          // link already UTM-stamped (0956)
  media?: Array<{ mediaAssetId: string; kind: 'image' | 'video' }>;
  aiDisclosure: { aiGenerated: boolean; label?: string };
  idempotencyKey: string;                               // `social:<postId>:<contentHash>`
}
type PublishPostResult =
  | { outcome: 'published'; platformPostId: string; url?: string }
  | { outcome: 'processing'; platformRef: string }      // async video containers
  | { outcome: 'no_connection' } | { outcome: 'unsupported'; platform: SocialPlatform; reason?: 'not_sandbox_verified' | 'app_not_audited' }
  | { outcome: 'rate_limited'; retryAfterS?: number } | { outcome: 'failed'; error: string };
interface SocialAdapter {
  publishPost(a: PublishPostArgs): Promise<PublishPostResult>;
  getPostStatus(a: { platform: SocialPlatform; platformRef: string }): Promise<…>;
  getPostMetrics(a: { platform: SocialPlatform; platformPostId: string }): Promise<…>;
  deletePost(a: { platform: SocialPlatform; platformPostId: string }): Promise<…>; // gated, D4
}
```

- **Per-platform strategies**, each owning its wire shape, with a pinned version table
  like `adsWire.ts` and a sandbox-verify harness. Hosts are hardcoded; tokens never
  leave the broker; `stampConnectionUse` on every success (RFC 0079 provenance).
- **Dedup:** `EgressChannel` gains `'social'` (S4). `publishPost` reserves the ledger key
  before the call and records the platform post id on success, the `smsAdapter.ts:90-106`
  pattern. A retry, a re-fire of the same job or a `:fork` can never post twice.
- **Media.** v1 posts by **pull-from-URL** where the platform supports it (Instagram,
  Facebook, TikTok `PULL_FROM_URL`): the media asset is exposed through a short-lived,
  single-asset capability URL (ADR 0448), revoked after the post.

  > **Correction (P1b, 2026-11-28):** the URL is ADR 1122 P2's signed asset URL, which
  > cannot be revoked; it EXPIRES ten minutes after the post leg mints it (the signer
  > caps any signature at 15). While `OPENWOP_ASSET_ACCESS` is `off` the serve token in
  > it stays readable after that, as every serve token is. The image is being published
  > on the Page anyway, so this exposes nothing the post does not; under `enforce`, only
  > the signature admits the read. LinkedIn, YouTube and X
  need binary or resumable upload; the broker gains a `brokeredUpload` (Buffer body,
  chunked, same `apiHosts` pinning, ADR 0167's `authHeaderName` precedent). Until that
  ships those platforms are text/link-only and say so.
- **Honest platform limits.** TikTok's Content Posting API and YouTube uploads from an
  unaudited/unverified app can only post privately. The adapter reports
  `unsupported: app_not_audited` rather than posting privately and calling it published.

### D2 — Connections: extend where the vendor app is the same, new packs where not

| Platform | Pack | Change |
|---|---|---|
| Facebook Page + Instagram | `meta-ads` (provider `meta-ads`) | add write scope group `social.publish` (`pages_manage_posts`, `pages_read_engagement`, `instagram_basic`, `instagram_content_publish`, `instagram_manage_insights`) |
| LinkedIn | `linkedin-ads` | add scope group `social.publish` (`w_organization_social`, `r_organization_social`) |
| TikTok | **new** `tiktok-content` | TikTok for Developers (a different app and host from the Business API pack) |
| X | **new** `x` | OAuth 2.0 PKCE, `tweet.write`, `tweet.read`, `users.read`, `media.write` |
| YouTube | **new** `youtube` | Google OAuth with `youtube.upload`, `youtube.readonly`; separate from the built-in `google` provider so consent is explicit (Q3) |

Scope groups are consented incrementally (ADR 0024 Phase C), so an ads-only connection
never gains publish rights silently. Connections are pinned **per client org** (ADR 0921
D4); a post for client A cannot resolve client B's page token. Every pack ships with
no secrets; the operator supplies app credentials host-side (ADR 0024 §7).

### D3 — Data model and state machine

```ts
// features/social-publishing — DurableCollection('social:post'), key tenant::orgId::postId
interface SocialPost {
  postId: string; tenantId: string; orgId: string;
  campaignId?: string;                     // MarketingCampaign.id (0941)
  source?: { runId: string; nodeId: string; itemIx: number };   // the generating run
  platform: SocialPlatform; connectionId: string; accountRef: string;
  text: string; link?: string; media: Array<{ mediaAssetId: string; kind: 'image' | 'video' }>;
  contentHash: string;                     // sha256 over text, link, media ids, accountRef
  provenance?: AssetProvenanceRef;         // from 0945; drives aiDisclosure
  aiDisclosure: { aiGenerated: boolean; label?: string };
  scheduledFor?: string;                   // ISO; absent = publish when approved
  status: 'draft' | 'pending_approval' | 'scheduled' | 'publishing' | 'processing'
        | 'published' | 'failed' | 'canceled';
  approval?: { approvalId: string; contentHash: string; decidedBy?: string };
  jobId?: string;                          // the one-shot scheduler job
  platformPostId?: string; url?: string; publishedAt?: string;
  lastError?: { code: string; at: string };
  version: number; createdBy: string; createdAt: string; updatedAt: string;
}
```

Every transition is a `compareAndSwap` on `version`, not a check-then-write: a legal
transition table only rejects writes it sees. **Any edit to text, link, media or account
changes `contentHash`, voids the approval and returns the post to `draft`** (ADR 0924's
version-bound approval).

### D4 — The 0942 gate, per post

Action class `social.post` (ADR 0942 D1). The campaign's frozen policy decides per post:
`auto` (within limits, e.g. organic only, no regulated category), `approve(role, quorum,
SLA)`, `notify-after`, or `blocked`. Approval binds `contentHash`. At fire time the
publish node re-reads the post and refuses with `approval_stale` if the hash moved.
Deleting a published post is its own gated action (`social.post` with `op: delete`),
because a delete is also public. Content rules (ADR 0933) run before the approval
request, so the approver sees the rule results.

### D5 — Scheduling rides the one scheduler

Scheduling a post registers **one one-shot job** (`ONE_SHOT_CRON`, `firstFireAtMs =
scheduledFor`, `featureId: 'social-publishing'`, `ownerSubject` = the scheduling user)
that fires the chain **`social.publish-post`** with `inputs: { postId }`. This is the ADR
0309 / scheduled-chats precedent. Rescheduling deletes and re-registers the job under a
CAS on the post. Fire-once comes from ADR 0787; the ledger key in D1 is the second guard.
Posts beyond the 366-day horizon are refused at schedule time.

`social.publish-post` (chain pack `core.openwop.workflows.social-publishing`):
`get-post` → `content-rules` (re-check; content may predate a rule change) →
`feature.campaign-orchestration.nodes.autonomy-gate` (0942, class `social.post`;
`approval_stale` / `blocked` end the run as typed failures) →
`publish-post` (`role: side-effect`) → `record-result`. A `processing` result (video
containers) schedules a bounded status poll on the same chain.

Bulk calendars (hundreds of posts) are a known cost of one job per post. ADR 0803 keeps
the daemon from scanning every job each tick; the open question is a per-org cap (Q5).

### D6 — Generation hands off; it does not post

`campaign-channels` stays the generator. `publish-social-posts` gains a mode: when the
org has a connected, verified social account and `social-publishing` is on, it creates
`SocialPost` drafts (deterministic `postId` from `runId:nodeId:itemIx`) instead of only a
document. The document handoff stays as the honest fallback when nothing is connected.
The ADR 0166 "RFC-gated" note gets a correction pointing here (S1).

### D7 — Content calendar

`/social` → a calendar (month/week) plus a list, filtered by client org, campaign,
platform and status. Drag to reschedule (CAS + job re-register), approve/reject inline
through the one approvals inbox, and a preview per platform with character and media
limits from `platformLimits.mjs` (`packs/feature.campaign-channels.nodes/`).

The calendar is **cross-channel but read-only for others**: a registry seam
`registerCalendarSource(id, fn)` in `social-publishing` lets ADR 0955 (email/SMS sends),
ADR 0952 (ad flights) and the CMS scheduled publish (`features/cms/publishSweep.ts`)
contribute entries without social-publishing importing them. Each entry links back to
its owner's editor; only social posts are edited here. The month grid is promoted from
`BookingMonthGrid` into `ui/` if the shapes fit (Q6); otherwise a new `ui/` component.

### D8 — Engagement read-back

Chain `social.metrics-sync` (scheduled, every 6 h; 1 h for posts under 48 h old) calls
`getPostMetrics` and writes daily rows to `DurableCollection('social:post-metric')`:
`{ postId, day, impressions, reach, likes, comments, shares, saves, clicks, videoViews }`,
each **`number | null`**, where null means the platform did not report it (ADR 0907's
honesty rule). This is NOT the ads performance store: that store's `spend` and
`AdPlatform` semantics would make an organic post's spend read as a measured zero.
Clicks to our pages arrive through UTM-stamped links into analytics and 0956
attribution. A `social` dashboard tile is registered in `allTiles.ts`. Metrics are
retained 13 months and erased with the post.

### D9 — AI disclosure

`aiDisclosure.aiGenerated` is **derived** from the 0945 provenance stamp; a user cannot
set it to false for media the stamp says is generated. On platforms whose API exposes a
flag (TikTok's AIGC flag, YouTube's synthetic-media status field), the strategy sets it,
after sandbox verification of the exact field. Elsewhere the org's brand kit chooses a
caption label (default "Made with AI"), and C2PA metadata from 0945 travels with the
media where the platform keeps it. The publish result records which mechanism was used.

### D10 — Agent

No new persona (ADR 0943 owns the roster). The posting tools ship in this
feature and are pack-allowlisted on two existing roles: the **Copywriter** gets
`openwop:social.list-posts`, `openwop:social.get-post` (read) and
`openwop:social.draft-post`; the **Producer** also gets
`openwop:social.schedule-post` (a schedule request; scheduling an unapproved post
sends it into the gate). Neither has a publish tool. Each reads before it writes
(the brief, the brand kit, the post).

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature-package | New `src/features/social-publishing/` (service, routes, feature.ts, surface, agentTools, erasure); `host/socialAdapter.ts` (host may not import features); appended to `BACKEND_FEATURES` / `FRONTEND_FEATURES`. |
| 2 | Toggle | `social-publishing`, default OFF, `bucketUnit: 'tenant'`, `dependsOn: ['campaign-channels']`, `recommends: ['campaign-orchestration', 'media']`. Each platform is also gated on its pack being configured and sandbox-verified. |
| 3 | Workflow surface | `ctx.social` (adapter); `ctx.features['social-publishing']`: `getPost`, `createDraft`, `requestSchedule` (no publish method). |
| 4 | Node pack | `feature.social-publishing.nodes`: `get-post`, `create-draft`, `request-schedule`, `publish-post` (side-effect), `poll-status`, `sync-metrics`, `record-result`. Chains: `social.publish-post`, `social.metrics-sync`. |
| 5 | AI chat + envelopes | Chat tools only (D10). No new envelope kind. |
| 6 | Agent pack | None new; the ADR 0943 Copywriter and Producer get the D10 tools by allowlist. |
| 7 | Public surface | None, except the short-lived single-asset media URLs (ADR 0448 capability tokens, revoked after post, rate-limited per ADR 0934). |
| 8 | RBAC | Routes `/v1/host/openwop-app/social/orgs/:orgId/…` through `authorizeOrgScope`; read `workspace:read`, draft/schedule `workspace:write`; approve per the 0942 role; connections pinned per client org; by-id reads compare `orgId` first (uniform 404). |
| 9 | Replay / fork | Policy frozen at run start; `postId` and ledger key deterministic; `publish-post` is side-effect and ledger-deduped, so a fork returns the recorded post id. |
| 10 | Frontend | `features/social-publishing/`: calendar + list, composer with per-platform preview, approval inline, metrics per post; nav under Marketing; 4 locales; tokens only. |

## Why this is our advantage

- **Each post is a replayable run step** with the generating agent, the rule checks and
  the human approval on one record (thesis 1–3). "Who approved this caption, against
  which rules, from which source image?" has an answer.
- **Approval bound to the exact content**: edit a word and the approval is gone. Breeze's
  per-play review and GHL's planner approve a post, not a version.
- **Per-client isolation in one agency workspace** (thesis 4): connections, approvals and
  brand disclosure rules are the client org's own.
- **Open interfaces** (thesis 5): ADR 0962 can expose the same draft/schedule tools to an
  external agent under the same gate.

## Phased plan

| Phase | Scope | Exit criteria |
|---|---|---|
| P0 | Feature skeleton, `SocialPost` store + CAS state machine, routes, erasure | route tests: cross-org 404; edit voids approval; `viewer` cannot schedule |
| P1 | `socialAdapter` + Facebook Page strategy (text, link, image by URL); `EgressChannel 'social'`; `meta-ads` scope group | sandbox row green; double fire posts once |

> **Correction (2026-11-27, P1 build): P1 is split, and the Page token needs a broker primitive.**
> - **P1a** is the adapter, the Facebook Page strategy for text and link posts, the `'social'` ledger
>   channel, the `meta-ads` `social.publish` group and the sandbox check. **P1b** is image by URL, which
>   needs a new public single-asset media link (ADR 0448) and is its own piece of work.
> - A Facebook Page post must be made with a **Page** access token, read with the user token from
>   `GET /{page-id}?fields=access_token`; the user token is refused. D1's "tokens never leave the broker"
>   would break if the adapter read that token, so the broker gained `brokeredDerivedPost`: it does both
>   legs, pins both URLs to the provider's `apiHosts` before reading the secret, and drops the derived
>   token. The adapter never sees it.
> - A post leg that fails after it may have reached Meta keeps its ledger reservation (`outcome_unknown`),
>   so a retry answers `publish_in_progress` instead of posting twice. D1's put-on-accept release applies
>   only to definite failures.
> - The ADR 0942 `social.post` chokepoint runs inside the adapter (the SMS precedent, ADR 0942 D5), not
>   only in the P2 chain, so any caller of `ctx.social` meets it.
> - Vendor setup (user decision, 2026-11-27): reuse the Meta app the ads connection uses; build and verify
>   in development mode on an unpublished agency test Page; submit App Review for `pages_manage_posts`,
>   `pages_read_engagement` and `pages_show_list` once P1a passes there; Instagram waits for P4. App
>   credentials go in Connections → OAuth client setup (provider `meta-ads`), never in chat.
| P2 | Scheduler wiring + `social.publish-post` chain + 0942 gate + content rules | stale-approval fire refused; reschedule re-registers one job |
| P3 | D6 handoff from `campaign-channels`; calendar + composer UI | generated posts land as drafts; calendar edits round-trip |
| P4 | Instagram, LinkedIn strategies | sandbox rows green |
| P5 | `brokeredUpload`; video for Facebook/Instagram/LinkedIn | resumable upload test; `processing` poll terminates |
| P6 | X, TikTok, YouTube (each after its app audit; `app_not_audited` until then) | no private-only post reported as published |
| P7 | D8 metrics sync + dashboard tile; D9 platform disclosure flags | null-vs-zero honesty test; disclosure mechanism recorded |
| P8 | `registerCalendarSource` consumers (0952, 0955, CMS) | entries render, deep-link to owners |

## Implementation record

| Phase | Part | PR | Commit | What landed |
|---|---|---|---|---|
| P0 | Feature skeleton, `SocialPost` store + CAS state machine, routes, erasure | (this PR) | (this PR) | New feature `social-publishing` (toggle OFF, tenant; recommends `campaign-channels`, `campaign-orchestration` and `media`). Seed coverage: acknowledged demo-data-free. Subject-eraser manifest +1. `features/social-publishing/postService.ts`: `DurableCollection('social:post')` keyed `tenant::org::postId`, every write a `compareAndSwap` on the read row. An edit to platform account, text, link or media (or the connection) changes `contentHash`, drops the approval and returns the post to `draft`; a schedule-only edit keeps the approval, which binds content, not time. `expectedVersion` makes a stale editor a 409. Text over the platform's documented limit (counted in characters, not UTF-16 units), a non-http(s) link, a schedule in the past or beyond 366 days, and more than 10 media are refused at save. A caption the secret scrub would alter is refused rather than saved altered, so a post can never go out with text its author did not write. Published / publishing posts cannot be edited, canceled or deleted; only draft and canceled posts are deletable. 2,000 posts per org cap. Routes `…/social/orgs/:orgId/posts` (list, create draft, get, patch, cancel, delete): read is `workspace:read`, every write `workspace:write`; a caller who cannot read the org gets the same 404 as a missing org. No publish route. Erasure keeps the post and tombstones `createdBy` and `approval.decidedBy`, tenant-scoped. Tests: `social-publishing-posts.test.ts` (6). Sabotage witnesses each turn it red: keeping the approval on a content edit, dropping the version compare, answering 403 to an outsider, counting UTF-16 units, deleting a published post, letting a viewer draft. |

| P1a | `socialAdapter` + Facebook Page text/link strategy, `brokeredDerivedPost`, `'social'` ledger channel, `meta-ads` `social.publish` group (pack 1.3.0), sandbox check | (this PR) | (this PR) | `host/socialWire.ts` (pure: platform status, Graph builders, error map, caption label) and `host/socialAdapter.ts` (`makeSocialAdapter`). A platform without a strategy is `unsupported`; `facebook-page` is `unsupported: not_sandbox_verified` until listed in `OPENWOP_SOCIAL_VERIFIED_PLATFORMS`; media is `unsupported: media_not_supported` until P1b. A non-numeric Page id is refused before any request. The connection is pinned to the post's client org (`connectionId` + `orgOnly`), so another org's Page token can never serve it (the P0 residual). Dedup on the egress ledger under `social:<postId>:<contentHash>`; an unknown post outcome keeps the reservation. Graph errors map to `rate_limited` (4, 17, 32, 613, 80001, HTTP 429), `token_invalid` (190), `permission_denied` (10, 200–299), `page_not_accessible` (100, or an exchange without a token), `blocked_by_platform` (368), `duplicate_content` (506). AI-generated content gets the caption label (D9), recorded as `disclosure: 'caption_label'`. `scripts/social-sandbox-verify.mjs facebook-page post` posts once to a TEST Page with the same builders, reads the text back and deletes it; tokens redacted. Tests: `adr0953-p1-social-adapter.test.ts` (9). **Sandbox row: pending** (needs the user's Meta app in development mode and a test Page). |
| P1b | Facebook Page: one library image per post by URL | (this PR) | (this PR) | `facebookPhotoRequest` (`POST /{page-id}/photos`, `url` + `caption`) and `parseFacebookPhotoPublish` (records `post_id`) in `host/socialWire.ts`. The image is read through a resolver the media feature registers (`registerSocialImageResolver`, the `registerAssetOrgResolver` precedent), which answers only from the post's own client org's library, so another org's asset is `media_not_found`. JPEG, BMP, PNG, GIF or TIFF (Meta's list) up to 4 MB (Meta allows 10; this host stays under it); anything else is refused before any request. Meta fetches the bytes from a signed single-asset URL (ADR 1122 P2 `signedAssetUrl`, ten minutes, minted at the post leg, on the https `OPENWOP_PUBLIC_BASE_URL` origin; unset or http is `no_public_base_url`). The content hash the `social.post` chokepoint binds now includes the image's asset id, so a grant for the text alone does not cover it with a picture. More than one image or a video is `unsupported: media_not_supported`; an image with a link is `unsupported: media_with_link` (a photo post has no link card). `scripts/social-sandbox-verify.mjs facebook-page photo` posts one image, reads back caption and picture, deletes it; the signature is redacted. Tests: `adr0953-p1-social-adapter.test.ts` (+4, 15), `adr0942-p3-chokepoints.test.ts` (+1), the derived-post ratchet updated. **Sandbox row: pending**, as for P1a. |

Recovery correction (2026-10-21): the original eraser ignored a lost row CAS,
which could report success while a concurrent edit kept the person's ids. It
now re-reads and retries from the winning row, retaining edits and cancellations,
and throws on sustained contention so the erasure fan-out reports an incomplete
feature. Two deterministic storage-boundary witnesses cover retry and exhaustion;
their execution and the canonical gate are pending the serialized release slot.

> **Implementation notes (P0):**
> - `connectionId` is stored but not yet checked against the client org; P1 (the adapter) must refuse a
>   connection that is not pinned to the post's org (ADR 0921 D4) before any send.
> - `aiDisclosure.aiGenerated` can only be turned ON by a person until P3 derives it from the 0945 provenance stamp.
> - Media ids are shape-checked only; P1 resolves them against the org's media library.
> - `dependsOn: ['campaign-channels']` (matrix row 2) is declared as `recommends` until P3: ADR 0439's parity test refuses a
>   dependency no code imports, and the first import is the D6 handoff.

## Alternatives weighed

- **Add posting to `AdsAdapter`.** Rejected: different contract (no spend, different
  consent and limits); the ADR 0404 precedent.
- **A third-party scheduler (Buffer/Ayrshare) as the only egress.** Rejected as the
  default: per-client isolation and approval binding would live outside our runs. It can
  ship later as one more strategy if David wants breadth fast (Q2).
- **One recurring drain job per org instead of one job per post.** Viable and cheaper at
  volume, but it needs its own claim logic. The per-post job reuses ADR 0309 and 0787
  unchanged. Revisit if Q5's cap is hit.
- **Engagement metrics in the ads performance store.** Rejected (D8).
- **Calendar owned by `campaigns` hub.** Rejected: the hub would import every channel
  feature; the source registry inverts that dependency.

## RFC verdict

**Host-extension — no RFC.** Outbound posting is an RFC 0045 action through the RFC
0046/0047 credential broker with RFC 0079 provenance and RFC 0095 packs, all Accepted,
the same basis as ADR 0167. Scheduling uses the existing scheduler; chains are RFC 0013.
Routes are under `/v1/host/openwop-app/*`. No wire field, event or capability changes.
ADR 0166's "RFC-gated" note is stale and gets a correction (S1).

## Open questions

1. **(David)** Vendor apps and review. Meta App Review (`pages_manage_posts`,
   `instagram_content_publish`), LinkedIn Community Management API access, TikTok
   Content Posting audit, YouTube API verification and X API paid access each need an
   account, an application and sometimes a fee. Every platform ships **disabled /
   `unsupported`** until David supplies credentials and approves.
2. **(David)** Is breadth-first through an aggregator (Ayrshare-style) acceptable as a
   stopgap, given it puts tokens with a third party?
3. YouTube as a separate pack versus a scope group on the built-in `google` provider.
   Proposed: separate, for explicit consent.
4. **(David)** Default autonomy preset for organic posts: proposed `approve(client
   reviewer)` for client orgs and `notify-after` for the agency's own org.
5. Per-org cap on scheduled posts (and so scheduler jobs). Proposed: 1,000 pending.
6. Promote `BookingMonthGrid` into `ui/`, or build a new calendar component?
7. Comment/DM inbox (reply to engagement) is out of scope here; ADR 0926's inbox is the
   likely owner if it is ever wanted.

## Planning rows

- **ROADMAP Overview row:** `| 0953 | Social publishing + scheduling | \`social-publishing\` | 0941, 0942, 0945, 0933 (composes 0157/0166/0024/0309/0787/0924) | \`feature.social-publishing.nodes\`, \`core.openwop.workflows.social-publishing\` | 🔵 Proposed | — (net-new) |`
- **FEATURES "Future features" row:** **Social publishing + scheduling (ADR 0953,
  Proposed)** — new `social-publishing` (OFF, tenant, depends on `campaign-channels`):
  a `socialAdapter` on the brokered-egress spine (ledger-deduped, provenance-stamped),
  Facebook Page/Instagram/LinkedIn via scope groups on the existing packs and new X,
  TikTok and YouTube packs, posts scheduled as one-shot jobs on the one scheduler,
  each post gated per the 0942 policy with approval bound to the content hash, a
  cross-channel content calendar, engagement read-back with null-not-zero honesty, and
  AI disclosure derived from provenance. Every platform ships disabled until its vendor
  app is approved and sandbox-verified.

---

## Addition 2026-12-22 — social publishing completion

Status: Accepted (2026-12-22, user direction: build all planned work)
Requirements: SOC-01 (R1), SOC-02, SOC-03, SOC-04 (R2), SOC-05, SOC-06 (R3)

> Append this file to `0953-social-publishing-and-scheduling.md`, after its implementation
> record. ADR 0953 owns social publishing. Its P0, P1a and P1b are built. This text makes
> P2, P3 and P7 buildable, adds D11 to D16, and replaces the rows for P2 to P8 in its plan.
> Paths are under `backend/typescript/src/` unless they start with another top folder.

### Context: what is on main (`f3d6e28813`)

- `features/social-publishing/postService.ts:21` holds `social:post`. Every write is a
  compare-and-swap, and a content edit drops the approval. `routes.ts` offers only create,
  read, edit, cancel and delete. Nothing submits, approves, schedules or publishes.
- `host/socialAdapter.ts` (`makeSocialAdapter`) can publish to a Facebook Page and runs the
  `social.post` policy check itself. No route, node or chain calls it.
- There is no `frontend/react/src/features/social-publishing` folder, so there is no screen.
- The chain `campaign-studio.channel.social-posts`
  (`examples/workflow-chain-packs/campaign-channels/pack.json:643`) ends in
  `publish-social-posts`, which writes a `campaign-social-calendar` document. That is a
  second calendar beside `social:post`. D11 ends the split.
- SOC-01's limits gap is closed: `scoreQuality` in
  `packs/feature.campaign-channels.nodes/index.mjs` counts links and hashtags and reports
  `limits_not_checked` for an unknown network. Side-by-side editing of one message remains.
- `features/campaign-ops/collaboration/intake.ts:95` already stores a supplier's rights
  (`IntakeRights`: licence, `termEndsAt`, credit, model releases). SOC-06 builds on it.

### Decision

#### D11. One calendar: `social:post` is the only record of a social post

`publish-social-posts` creates `SocialPost` drafts through a new
`ctx.features['social-publishing'].createDrafts` surface whenever the `social-publishing`
toggle is on, **with or without a connected account**. This amends D6, which required a
connected account. Reason: a post that will be downloaded still needs a date, an approval
and a place on the calendar.

- `accountRef` becomes optional. A post without one is a **manual** post. It can be
  scheduled and approved, and it can never reach `publishing`.
- The draft id is `sp:` plus the sha256 of `runId`, `nodeId` and the item index, so a
  retried node converges on the same rows. `createDraft` gains an optional internal `postId`
  that is accepted only from the surface and must carry that prefix.
- With the toggle off, today's document is written unchanged. Existing documents are not
  migrated. They stay readable as documents.

#### D12. One message, adapted per network (SOC-01)

`SocialPost` gains `groupId?: string` and `variantOf?: 'source'`. A group is the set of
posts made from one message. No group store exists: a group is a filter over `social:post`.
The composer shows one source text and one editor per network, each with the count from
`postBodyCaps()` (`host/contentRules/channelSpecs.ts`). "Adapt for each network" runs the
existing generate node with its `refineOp`, through the campaign's channel chain. There is
no new model call site. Editing one network's text never changes the others.

#### D13. Submit, approve, schedule, publish (SOC-02)

- `POST …/posts/:postId/submit` runs the brand check below and then files an approval on the
  existing approvals inbox. The feature registers a feature-owned kind,
  `social-post-publish`, through `registerFeatureApprovalKind`
  (`host/approvalKindRegistry.ts`). The row binds `contentHash`. Deciding uses the shared
  approvals routes. `/social` shows the same buttons and calls the same routes.
- An approved post with a date registers one `ONE_SHOT_CRON` job (`registerJob`,
  `host/schedulingService.ts:610`), id `social:<postId>:<version>`, `featureId:
  'social-publishing'`, owned by the person who scheduled it. It fires the chain
  `social.publish-post` (new chain pack `examples/workflow-chain-packs/social-publishing`).
- The chain's node `feature.social-publishing.nodes.publish-post` re-reads the post. It
  refuses with `approval_stale` when the hash moved, and with a media rights code or
  `disclosure_missing` under D16. It then calls `makeSocialAdapter().publishPost`, whose own
  policy check still runs. The adapter's ledger key prevents a second post.
- **Brand check on every publish.** Submit and `publish-post` both call `runPublishCheck`
  (the ADR 0354 addition (publish checks inheritance persona), which creates it; it is not on main yet) with
  `asset: { kind: 'social', id: postId, version: contentHash }`. Submit puts the digest and
  findings on the approval row. `publish-post` runs it again, always before the adapter. The
  result is the one other channels give: a block is `content_blocked`, a changed report is 409
  `content_check_changed`, and a failed check
  counts as a block under the ADR 0354 addition E1's fail-closed rule. Only a person with
  `host:org:manage` can override, with a reason, through `contentOverride`. The record is
  `contentCheck` on the post, for that version and digest only. A scheduled job may use a
  matching override and can never make one. The social eraser and exporter cover `override.by`.
- **Fail closed.** With no campaign policy bound, the approval is always required. The
  autonomy preset can only relax a campaign's own posts, as D4 already says.

#### D14. Download is a first-class result (SOC-03)

`GET …/posts/:postId/export` returns a zip: the caption, the link with its UTM values, the
alt text, the media at the network's size, and a text file with the scheduled time. It is
available for every network at any status after `draft`. "Mark as posted" takes the public
URL and sets `published` with `publishedVia: 'manual'`. Manual posts show the word
"Posted by hand", never "Published". Each network shows why it cannot post by itself, using
the adapter's typed reason (`not_connected`, `not_sandbox_verified`, `app_not_audited`).
App review at each network is an outside step. No phase waits for one.

#### D15. Results and comments (SOC-04, SOC-05)

- Results follow D8 unchanged: `social:post-metric`, null when a network did not report.
  Manual posts accept typed-in figures with `source: 'entered'`. The campaign results view
  reads them through a registered section and shows the source of each number.
- Comments and direct messages become **service-desk tickets**, not a new inbox.
  `TICKET_CHANNELS` gains `social` and `TicketReplyChannel` gains
  `{ kind: 'social'; connectionId; platform; threadRef }`
  (`features/service-desk/ticketTypes.ts`). Inbound events use `registerInboundObserver`
  (`features/connections/inboundWebhooks.ts:440`) with a new `meta-page` provider whose
  signature check uses the app secret. A ticket is keyed by
  `ticketIdFor(tenantId, 'social:<platform>:<threadRef>')`, so redelivery is a no-op.
  The ticket goes to the client that owns the connected account, never the intake default.
  `handling: 'ai-replies'` is refused on a social ticket: every reply needs a person.
- A public reply is published content. It goes through `servicedesk.reply` on the action
  queue (`features/service-desk/replyAction.ts`), and delivery adds one arm in
  `delivery.ts` `attempt()` that calls a new adapter method `replyToThread`.

#### D16. Creators, rights and disclosure (SOC-06)

- A creator is a collaborator who submits files through the existing intake. There is no
  creator store. Rights live on the asset as `MediaAsset.rights`
  (ADR 1312 D1), filled from the accepted intake. That ADR's
  gate in `host/socialAdapter.ts` refuses an ended, unreleased or unrecorded asset.
- `SocialPost.partner?: { name; relationship: 'paid' | 'gifted' | 'affiliate' | 'none' }`.
  Any value except `none` makes disclosure text mandatory. The text comes from the client's
  brand kit, defaults to "Paid partnership" in the post's language, and is added by the
  server at the start of the caption. An editor cannot remove it.
- This feature asks that same decision (`rightsDecision`) earlier, so a person learns at
  submit, not at publish: at submit, at approval and at scheduling. Scheduling checks the
  scheduled date, so a licence that ends before it is refused. The adapter's refusal stays
  the last word. Export runs the check too, because a downloaded post is posted by hand.

### Matrix (changes to ADR 0953's own table)

| Row | Answer |
|---|---|
| Feature-package | `features/social-publishing`, extended. Service desk and campaign-ops extended by their own fields |
| Toggle + admin UI | Existing `social-publishing` (off, tenant). `dependsOn` gains `campaign-channels` with P3 |
| Workflow surface | Chain pack `social-publishing`: `social.publish-post`, `social.metrics-sync` |
| Node pack | New `packs/feature.social-publishing.nodes`: `create-drafts`, `get-post`, `publish-post`, `record-result`, `sync-metrics`. No existing pack may own these: `campaign-channels` nodes are draft-only by ADR 0166 |
| AI-chat / envelopes | Tools named in D10. Envelopes: none (deleted by ADR 1007) |
| Agent pack | None new. Copywriter and Producer allowlists, per D10 |
| Public surface | None. Signed media links as built in P1b |
| RBAC + isolation | `requireOrgScope`: read `workspace:read`, edit and submit `workspace:write`, decide by approval audience. A connection must belong to the post's client |
| Replay / fork | `publish-post` is `side-effect`: a fork serves the recorded result. Job id and draft id are deterministic. The ledger is the last guard |
| Frontend | New `features/social-publishing` folder, route `/social`, i18n in 4 languages |

**RFC verdict:** host-only. Routes are under `/host/openwop-app/*`. No wire change.

**Privacy.** `social:post` has an eraser. `partner.name` joins its declared personal fields
and its exporter. Ticket erasure covers comment authors through `requester` and message
bodies. Comment text is untrusted outside content and is fenced before a model reads it.

### Phases (these replace P2 to P8 above)

| Phase | One PR | Files | Done when | Extend | Sabotage |
|---|---|---|---|---|---|
| P2a | Submit, approve, stale refusal, `runPublishCheck` at submit with override | `social-publishing/{postService,routes,approval}.ts` | An edit after approval cannot publish. A viewer cannot submit | `social-publishing-posts.test.ts` | Remove the hash compare |
| P2b | Scheduler job, node pack, `social.publish-post`, brand check at fire time | same, `social-publishing/{surface,erasure}.ts` (`runPublishCheck` call, `contentCheck`), `packs/feature.social-publishing.nodes`, chain pack, `host/autonomyPolicy/actionClasses.ts` | Rescheduling leaves one job. A double fire posts once. A post the brand check blocks, or one whose check fails while the brand's policy is not `off`, never reaches the adapter. A matching override publishes; an override for an older version does not | `social-publishing-posts.test.ts`, `adr0953-p1-social-adapter.test.ts` | Drop the version from the job id. Remove the `runPublishCheck` call from `publish-post`: the blocked post reaches the adapter (red) |
| P3a | D11 drafts from the channel chain | `packs/feature.campaign-channels.nodes`, `social-publishing/surface.ts` | A re-entered node makes no second row. Toggle off gives today's document | `campaign-channels-publish-docs.test.ts` | Use a random id |
| P3b | `/social` screen: week and month calendar, list, D12 composer | `frontend/.../social-publishing/*` | Side-by-side counts match the server. Keyboard rescheduling works | new screen test, replacing no file; put cases beside the feature | Count UTF-16 units |
| P3c | D14 export and "Mark as posted" | `routes.ts`, `exportPost.ts`, screen | Every network can be exported with nothing connected | `social-publishing-posts.test.ts` | Label a manual post "Published" |
| P4 | Instagram and LinkedIn strategies | `host/socialWire.ts`, `host/socialAdapter.ts` | `unsupported` until listed as verified | `adr0953-p1-social-adapter.test.ts` | Skip the verified check |
| P5 | D16 partner, rights, disclosure | `postService.ts`, `exportPost.ts`, composer | An ended licence blocks at submit, approve and fire | `social-publishing-posts.test.ts` | Check only at submit |
| P6 | Results: store, sync, campaign section | `metrics.ts`, chain, tile | Unreported is null, entered is labelled | `social-publishing-posts.test.ts` | Write 0 for null |
| P7 | D15 comment tickets and replies | `connections/inboundWebhooks.ts`, `service-desk/{ticketTypes,intake,delivery}.ts` | Redelivery adds nothing. A reply needs approval | `service-desk.test.ts`, `adr0878-service-desk-delivery.test.ts` | Key by random id |
| P8 | Video upload, then X, TikTok, YouTube | as ADR 0953 P5 and P6 | As ADR 0953 | `adr0953-p1-social-adapter.test.ts` | As ADR 0953 |
| P9 | Withdrawn. ADR 1302 owns the cross-channel calendar through `registerCampaignCalendar`. `/social` shows social posts only, and D7's `registerCalendarSource` is not built | none | — | — | — |

> **CORRECTION 2026-12-22 (P2a build): P2a is split.** `runPublishCheck` does not exist until
> ADR 0354 P6. P2a ships submit, approve and stale refusal. The check and its override follow
> 0354 P6, and P2b must not ship before them: until P2b nothing can publish a post.
> - Approval binds to a new `approvalHash`: text, media, link, time, connection and AI label.
>   `contentHash` stays the double-post guard.
> - A post gains the status `approved`, because `scheduled` would be untrue before P2b.
> - P2a's guard fails if code uses the publishing adapter without `runPublishCheck`. It cannot
>   prove the order, so P2b owes that test.

SOC-01 needs P3a and P3b. SOC-02 needs P2a, P2b and P3b. SOC-03 needs P3c and P4.

**Dependency.** P2a and P2b follow the ADR 0354 addition P6, which creates `runPublishCheck`.

**Overlaps.** `ticketTypes.ts` and `delivery.ts` are also changed by
ADR 1335, which goes first; P7 rebases on it. P5 follows P2 of
the media rights ADR. The forced AI label on a post belongs to area platform-production
(PLT-13), which also edits `postService.ts`. The campaign calendar reads `scheduledFor`. The campaign results section
follows ADR-1294. `actionClasses.ts` is edited by several areas; keep the change to one line.

### Outside steps (not ours)

Meta, LinkedIn, X, TikTok and Google app reviews, plus a test account for each. Until a
network is listed in `OPENWOP_SOCIAL_VERIFIED_PLATFORMS`, download is the path.

### Alternatives rejected

- **A separate campaign calendar store.** That is the split this text removes.
- **A new social inbox.** Tickets already have assignment, approval, delivery and erasure.
- **A creator directory.** Collaborators and intake rights already hold the facts.

### Open questions, with the default taken

1. Who may approve a post? Default: the approval audience used for page publishing.
2. Default disclosure wording? Default: "Paid partnership". Counsel can change it in the brand kit.
3. How long are results kept? Default: 13 months, as D8.
