/**
 * ADR 0953 D1 / P1 — `ctx.social`, organic posting on the brokered-egress spine.
 * Its own adapter, not `AdsAdapter` (ADR 0404 precedent): no spend, a different
 * consent and a different rate-limit model.
 *
 * What every publish does, in order:
 *  1. Refuse a platform with no built strategy (`unsupported`), or one not yet
 *     sandbox-verified on this host (`unsupported: not_sandbox_verified`).
 *  2. Validate the account ref before any request.
 *  3. Dedup on the egress ledger under `social:<idempotencyKey>`. A recorded post
 *     returns its recorded id; a concurrent twin loses the reservation CAS.
 *     Then, for a post with an image, the ONE creative publish gate (ADR 0945 D5,
 *     `assertCreativePublishable`), before any approval, reservation or request. It
 *     runs after the lookup because a post that is already out is not un-published by
 *     a later verdict (the ads adapter's rule). A refusal is `failed` with the gate's
 *     code. AI-made media is labelled in the caption whatever the author ticked.
 *  4. The ADR 0942 `social.post` chokepoint for campaign-bound runs (the SMS
 *     precedent): `blocked` refuses, `approve` needs a covering grant in the run.
 *  5. Post through the broker with the connection PINNED to the post's client org
 *     (`connectionId` + `orgOnly`, ADR 0921 D4). Another org's Page token can never
 *     serve it. Meta's Page token is derived inside the broker and never seen here.
 *  6. Record on accept, release on a definite failure (put-on-accept; it can retry).
 *     A post leg that may have reached Meta keeps the reservation (`outcome_unknown`).
 *
 * P1b adds one image per post. The image must be in the post's own client org's media
 * library (the resolver the media feature registers answers per org). Meta fetches it
 * from a signed single-asset URL (ADR 1122 P2, `signedAssetUrl`) that lives ten
 * minutes; the URL is minted just before the post leg, never stored or logged, and
 * nothing else of the library is reachable through it. More than one image, a video,
 * or an image together with a link answer `unsupported` (multi-photo and video are
 * later phases; a photo post carries no link card).
 */
import type { Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { stampConnectionUse } from './connectionInjection.js';
import { brokeredDerivedPost, type BrokeredEgressDeps } from './brokeredEgress.js';
import { egressLedgerKey, priorSend, recordSend, releaseSend, reserveSend } from './egressSentLedger.js';
import { blockedCode, contentHashOf, enforceCampaignAction, noticeAfterEffect } from './autonomyPolicy/enforce.js';
import { findCoveringGrant } from './autonomyPolicy/grants.js';
import { signedAssetUrl } from './assetSigning.js';
import { assertCreativePublishable } from './creativePublishGate.js';
import { stripSourceMarkers } from './contentRules/sourceMarkers.js';
import {
  FACEBOOK_PHOTO_MAX_BYTES, FACEBOOK_PHOTO_TYPES, FACEBOOK_PHOTO_URL_SECONDS, SOCIAL_STRATEGY_BUILT, facebookFeedRequest,
  facebookPageTokenUrl, facebookPhotoRequest, graphBase, graphErrorCode, parseFacebookPhotoPublish, parseFacebookPublish,
  socialPlatformVerified, validPageId, withCaptionLabel, type AiDisclosure, type SocialPlatform,
} from './socialWire.js';

export type { SocialPlatform } from './socialWire.js';

const log = createLogger('host.socialAdapter');

/** The connection-pack provider per platform. Facebook Pages ride `meta-ads`'s
 *  `social.publish` scope group (ADR 0953 D2), consented separately from ads. */
export const SOCIAL_PROVIDER: Readonly<Partial<Record<SocialPlatform, string>>> = { 'facebook-page': 'meta-ads' };

export type SocialAdapterDeps = BrokeredEgressDeps & { storage: Storage; orgId: string };

/** What the adapter needs to know about one library image. */
export interface SocialImage { serveToken: string; contentType: string; sizeBytes: number }

/**
 * The media library's answer for one asset in one client org, or null when that org
 * has no such asset. Registered by the media feature (the `registerAssetOrgResolver`
 * precedent), so this host module imports no feature.
 */
export type SocialImageResolver = (tenantId: string, orgId: string, mediaAssetId: string) => Promise<SocialImage | null>;
let imageResolver: SocialImageResolver | null = null;
export function registerSocialImageResolver(r: SocialImageResolver | null): void { imageResolver = r; }

/** The deployment's public origin (`OPENWOP_PUBLIC_BASE_URL`), https only: Meta has to
 *  reach the image. Null when unset or not https. */
function publicOrigin(): string | null {
  const raw = process.env.OPENWOP_PUBLIC_BASE_URL?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

type ImageCheck = { ok: true; image?: SocialImage; /** The gate says this media needs the AI caption label. */ aiLabel?: boolean } | { ok: false; result: PublishPostResult };

async function checkMedia(deps: SocialAdapterDeps, args: PublishPostArgs): Promise<ImageCheck> {
  const media = args.media ?? [];
  if (media.length === 0) return { ok: true };
  if (media.length > 1 || media[0].kind !== 'image') return { ok: false, result: { outcome: 'unsupported', platform: args.platform, reason: 'media_not_supported' } };
  if (args.link) return { ok: false, result: { outcome: 'unsupported', platform: args.platform, reason: 'media_with_link' } };
  if (!publicOrigin()) return { ok: false, result: { outcome: 'failed', error: 'no_public_base_url' } };
  if (!imageResolver) return { ok: false, result: { outcome: 'failed', error: 'media_unavailable' } };
  const image = await imageResolver(deps.tenantId, deps.orgId, media[0].mediaAssetId);
  if (!image) return { ok: false, result: { outcome: 'failed', error: 'media_not_found' } };
  if (!FACEBOOK_PHOTO_TYPES.has(image.contentType.toLowerCase())) return { ok: false, result: { outcome: 'failed', error: 'media_type_not_supported' } };
  if (image.sizeBytes > FACEBOOK_PHOTO_MAX_BYTES) return { ok: false, result: { outcome: 'failed', error: 'media_too_large' } };
  // ADR 0945 D5 — last, so it judges the asset that would be posted. `assetId` is absent
  // when the gate no longer finds a library asset (deleted since the lookup above): it
  // then judged nothing, so nothing is posted.
  const gate = await assertCreativePublishable({ tenantId: deps.tenantId, mediaRef: media[0].mediaAssetId, destination: `social:${args.platform}` });
  if (!gate.ok) return { ok: false, result: { outcome: 'failed', error: gate.code } };
  if (gate.assetId !== media[0].mediaAssetId) return { ok: false, result: { outcome: 'failed', error: 'media_not_found' } };
  return { ok: true, image, aiLabel: gate.disclosure.mechanism === 'caption' };
}

export interface PublishPostArgs {
  platform: SocialPlatform;
  /** The Facebook Page id (numeric) for `facebook-page`. */
  accountRef: string;
  /** The connection the post was saved with; it must belong to `deps.orgId`. */
  connectionId: string;
  text: string;
  link?: string;
  media?: Array<{ mediaAssetId: string; kind: 'image' | 'video' }>;
  aiDisclosure: AiDisclosure;
  /** `<postId>:<contentHash>` — fork-stable; the ledger key is derived from it. */
  idempotencyKey: string;
}

export type PublishPostResult =
  | { outcome: 'published'; platformPostId: string; url?: string; disclosure: 'caption_label' | 'none'; deduped?: boolean }
  | { outcome: 'processing'; platformRef: string }
  | { outcome: 'no_connection' }
  | { outcome: 'unsupported'; platform: SocialPlatform; reason?: 'not_sandbox_verified' | 'app_not_audited' | 'media_not_supported' | 'media_with_link' }
  | { outcome: 'rate_limited'; retryAfterS?: number }
  | { outcome: 'failed'; error: string };

export interface SocialAdapter {
  publishPost(args: PublishPostArgs): Promise<PublishPostResult>;
}

export function makeSocialAdapter(deps: SocialAdapterDeps): SocialAdapter {
  return {
    async publishPost(args) {
      if (!SOCIAL_STRATEGY_BUILT.has(args.platform)) return { outcome: 'unsupported', platform: args.platform };
      if (!socialPlatformVerified(args.platform)) return { outcome: 'unsupported', platform: args.platform, reason: 'not_sandbox_verified' };
      if (!validPageId(args.accountRef)) return { outcome: 'failed', error: 'invalid_account_ref' };
      if (!args.connectionId) return { outcome: 'no_connection' };
      if (!args.idempotencyKey) return { outcome: 'failed', error: 'missing_idempotency_key' };
      const key = egressLedgerKey(deps.tenantId, 'social', args.idempotencyKey);
      const prior = await priorSend(key);
      if (prior?.providerRef) return { outcome: 'published', platformPostId: prior.providerRef, url: `https://www.facebook.com/${prior.providerRef}`, disclosure: prior.disclosure ?? withCaptionLabel(args.text, args.aiDisclosure).mechanism, deduped: true };
      if (prior) return { outcome: 'failed', error: 'publish_in_progress' };

      const media = await checkMedia(deps, args);
      if (!media.ok) return media.result;
      const imageAssetId = media.image ? (args.media as NonNullable<PublishPostArgs['media']>)[0].mediaAssetId : null;
      const provider = SOCIAL_PROVIDER[args.platform] as string;
      // A person can add the AI label, never remove it (ADR 0953 D9).
      const aiDisclosure: AiDisclosure = { ...args.aiDisclosure, aiGenerated: args.aiDisclosure.aiGenerated || media.aiLabel === true };
      const { message, mechanism } = withCaptionLabel(stripSourceMarkers(args.text), aiDisclosure);

      // ADR 0942 D5 — the `social.post` chokepoint; the content key is the exact posted
      // text + link, and the image's asset id when there is one (P1b), so a grant for a
      // text post never covers the same text with a picture. It is the text as the reviewer
      // approved it, source markers included.
      const approved = withCaptionLabel(args.text, aiDisclosure).message;
      const contentHash = contentHashOf(JSON.stringify({ accountRef: args.accountRef, message: approved, link: args.link ?? null, ...(imageAssetId ? { image: imageAssetId } : {}) }));
      const autonomy = await enforceCampaignAction(deps, { actionClass: 'social.post', facts: {}, contentHash });
      if (autonomy.kind === 'blocked') return { outcome: 'failed', error: blockedCode(autonomy) };
      if (autonomy.kind === 'approve') {
        const grant = await findCoveringGrant(deps.storage, deps.runId, { actionClass: 'social.post', facts: {}, contentHash });
        if (!grant) return { outcome: 'failed', error: 'autonomy_approval_required' };
      }

      if ((await reserveSend({ key, tenantId: deps.tenantId, channel: 'social', provider, providerRef: '', createdAt: new Date().toISOString() })) === 'duplicate') {
        const winner = await priorSend(key);
        return winner?.providerRef
          ? { outcome: 'published', platformPostId: winner.providerRef, url: `https://www.facebook.com/${winner.providerRef}`, disclosure: winner.disclosure ?? mechanism, deduped: true }
          : { outcome: 'failed', error: 'publish_in_progress' };
      }

      let result: PublishPostResult;
      try {
        result = await postToFacebookPage(deps, { provider, pageId: args.accountRef, connectionId: args.connectionId, message, ...(args.link ? { link: args.link } : {}), ...(media.image ? { image: media.image } : {}) }, mechanism);
      } catch (err) {
        await releaseSend(key);
        throw err;
      }
      if (result.outcome === 'published') {
        await recordSend({ key, tenantId: deps.tenantId, channel: 'social', provider, providerRef: result.platformPostId, disclosure: mechanism, createdAt: new Date().toISOString() });
        await noticeAfterEffect(deps.tenantId, autonomy, 'social.post', `Posted to Facebook Page ${args.accountRef}.`);
      } else if (!(result.outcome === 'failed' && result.error === 'outcome_unknown')) {
        await releaseSend(key);
      }
      // An unknown outcome keeps the reservation: a retry answers `publish_in_progress`
      // instead of posting again. A person checks the Page and clears it (P2's record step).
      return result;
    },
  };
}

async function postToFacebookPage(
  deps: SocialAdapterDeps,
  a: { provider: string; pageId: string; connectionId: string; message: string; link?: string; image?: SocialImage },
  mechanism: 'caption_label' | 'none',
): Promise<PublishPostResult> {
  const base = graphBase();
  // P1b — the signed URL is minted here, at the post leg, so its ten minutes start now.
  const req = a.image
    ? facebookPhotoRequest(base, { pageId: a.pageId, caption: a.message, imageUrl: `${publicOrigin() as string}${signedAssetUrl(a.image.serveToken, FACEBOOK_PHOTO_URL_SECONDS)}` })
    : facebookFeedRequest(base, { pageId: a.pageId, message: a.message, ...(a.link ? { link: a.link } : {}) });
  const r = await brokeredDerivedPost(
    { tenantId: deps.tenantId, orgId: deps.orgId, ...(deps.actingUserId ? { actingUserId: deps.actingUserId } : {}) },
    {
      provider: a.provider,
      exchangeUrl: facebookPageTokenUrl(base, a.pageId),
      tokenField: 'access_token',
      url: req.url,
      body: JSON.stringify(req.body),
      connectionId: a.connectionId,
      orgOnly: true,
    },
  );
  if (r.outcome === 'no_connection') return { outcome: 'no_connection' };
  // ADR 1214 P2 — connected, but the provider could not be reached to refresh the token; nothing was sent.
  if (r.outcome === 'provider_unavailable') return { outcome: 'failed', error: 'provider_unavailable' };
  if (r.outcome === 'host_not_allowed') return { outcome: 'failed', error: 'host_not_allowed' };
  if (r.outcome === 'insecure_base') return { outcome: 'failed', error: 'insecure_base' };
  if (r.outcome === 'exchange_failed') {
    const mapped = graphErrorCode(r.status, r.providerCode);
    // The exchange answering without a token for this Page means the connected
    // person cannot act for it (not a Page admin, or the Page grant was declined).
    return mapped.outcome === 'failed' && mapped.error.startsWith('http_') && r.status < 500 ? { outcome: 'failed', error: 'page_not_accessible' } : mapped as PublishPostResult;
  }
  if (r.outcome === 'request_failed') {
    // A post leg that may have reached Meta (anything but a failed dial) has an
    // unknown outcome: the caller keeps the reservation rather than post twice.
    if (r.phase === 'post' && !r.connectFailed) return { outcome: 'failed', error: 'outcome_unknown' };
    return { outcome: 'failed', error: r.timedOut ? 'timeout' : 'request_failed' };
  }
  let json: unknown = null;
  try { json = await r.res.json(); } catch { /* parsed as bad_response */ }
  const parsed = a.image ? parseFacebookPhotoPublish(r.res.status, json) : parseFacebookPublish(r.res.status, json);
  if (parsed.outcome !== 'published') {
    log.warn('facebook page post refused', { status: r.res.status, outcome: parsed.outcome });
    return parsed;
  }
  await stampConnectionUse(deps.storage, deps.runId, r.provenance);
  return { ...parsed, disclosure: mechanism };
}
