/**
 * ADR 0953 D1 — the pure wire half of the social adapter: platform status, request
 * builders and response parsers. No I/O, no credentials. `host/socialAdapter.ts`
 * sends what these build, and `scripts/social-sandbox-verify.mjs` bundles the same
 * builders, so the sandbox transcript is evidence about the adapter's own bytes.
 *
 * The Graph version is the ads pin (`ADS_API_VERSIONS.meta`, one Graph version per
 * host), so a Graph upgrade moves ads and social together.
 */
import { ADS_API_VERSIONS } from './adsWire.js';

export type SocialPlatform = 'facebook-page' | 'instagram' | 'linkedin' | 'x' | 'tiktok' | 'youtube';
export const SOCIAL_PLATFORMS: readonly SocialPlatform[] = ['facebook-page', 'instagram', 'linkedin', 'x', 'tiktok', 'youtube'];

/** The platforms with a built strategy. Every other platform answers `unsupported`. */
export const SOCIAL_STRATEGY_BUILT: ReadonlySet<SocialPlatform> = new Set(['facebook-page']);

/**
 * ADR 0907 D2 honesty rule, applied to organic posting: a built strategy still
 * answers `unsupported: not_sandbox_verified` until an operator has run the sandbox
 * check against a TEST Page and listed the platform here
 * (`OPENWOP_SOCIAL_VERIFIED_PLATFORMS=facebook-page`), citing the transcript.
 */
export function socialPlatformVerified(platform: SocialPlatform, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.OPENWOP_SOCIAL_VERIFIED_PLATFORMS ?? '').split(',').map((s) => s.trim()).includes(platform);
}

/** Graph base; `OPENWOP_META_API_BASE` is the ads adapter's own test/proxy override. */
export function graphBase(env: NodeJS.ProcessEnv = process.env): string {
  return (env.OPENWOP_META_API_BASE ?? `https://graph.facebook.com/${ADS_API_VERSIONS.meta.version}`).replace(/\/+$/, '');
}

/** A Facebook Page id is numeric. Anything else is refused before any request. */
export function validPageId(accountRef: string): boolean {
  return /^[0-9]{1,32}$/.test(accountRef);
}

export interface AiDisclosure { aiGenerated: boolean; label?: string }
export const DEFAULT_AI_LABEL = 'Made with AI';

/**
 * ADR 0953 D9 — Facebook's Graph feed API exposes no AI flag, so a post whose
 * content is AI-generated carries a caption label (the brand kit's, default
 * "Made with AI") on its own line. Deterministic, so the posted text is a pure
 * function of the approved post.
 */
export function withCaptionLabel(text: string, ai: AiDisclosure): { message: string; mechanism: 'caption_label' | 'none' } {
  if (!ai.aiGenerated) return { message: text, mechanism: 'none' };
  const label = (ai.label ?? '').trim() || DEFAULT_AI_LABEL;
  return { message: text.includes(label) ? text : `${text}\n\n${label}`, mechanism: 'caption_label' };
}

/** `GET /{page-id}?fields=access_token` — read with the user token; the broker keeps the answer. */
export function facebookPageTokenUrl(base: string, pageId: string): string {
  return `${base}/${pageId}?fields=access_token`;
}

/** `POST /{page-id}/feed` with `message` and an optional `link`. */
export function facebookFeedRequest(base: string, args: { pageId: string; message: string; link?: string }): { url: string; body: Record<string, string> } {
  return { url: `${base}/${args.pageId}/feed`, body: { message: args.message, ...(args.link ? { link: args.link } : {}) } };
}

/**
 * ADR 0953 P1b — a single-photo Page post: `POST /{page-id}/photos` with `url` (Meta
 * fetches the image from it) and `caption`. Meta answers `{ id, post_id }`; the Page
 * post is `post_id`.
 */
export function facebookPhotoRequest(base: string, args: { pageId: string; caption: string; imageUrl: string }): { url: string; body: Record<string, string> } {
  return { url: `${base}/${args.pageId}/photos`, body: { url: args.imageUrl, caption: args.caption } };
}

/** The image types a Page photo accepts by URL (Graph reference, Page photos: JPEG,
 *  BMP, PNG, GIF, TIFF; up to 10 MB). This host caps at 4 MB, under Meta's limit (Meta
 *  advises PNGs under 1 MB). Anything else is refused before any request. */
export const FACEBOOK_PHOTO_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/bmp', 'image/png', 'image/gif', 'image/tiff']);
export const FACEBOOK_PHOTO_MAX_BYTES = 4 * 1024 * 1024;

/** How long the signed image URL handed to Meta lives. Meta fetches during the call;
 *  the asset signer caps any signature at 15 minutes. */
export const FACEBOOK_PHOTO_URL_SECONDS = 10 * 60;

export type ParsedPublish =
  | { outcome: 'published'; platformPostId: string; url: string }
  | { outcome: 'rate_limited'; retryAfterS?: number }
  | { outcome: 'failed'; error: string };

/** Graph error codes → a typed failure. Rate limits: 4 (app), 17 (user), 32 (Page),
 *  613 (call-rate), 80001 (Page business-use-case). */
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001]);

export function graphErrorCode(status: number, code: number | undefined): ParsedPublish {
  if (code !== undefined && RATE_LIMIT_CODES.has(code)) return { outcome: 'rate_limited' };
  if (status === 429) return { outcome: 'rate_limited' };
  if (code === 190) return { outcome: 'failed', error: 'token_invalid' };
  if (code === 10 || (code !== undefined && code >= 200 && code < 300)) return { outcome: 'failed', error: 'permission_denied' };
  if (code === 100) return { outcome: 'failed', error: 'page_not_accessible' };
  if (code === 368) return { outcome: 'failed', error: 'blocked_by_platform' };
  if (code === 506) return { outcome: 'failed', error: 'duplicate_content' };
  return { outcome: 'failed', error: status >= 500 ? `http_${status}` : code !== undefined ? `graph_${code}` : `http_${status}` };
}

/** A feed POST answers `{ id: "<pageId>_<postId>" }` on success. */
export function parseFacebookPublish(status: number, json: unknown): ParsedPublish {
  const rec = json && typeof json === 'object' ? (json as { id?: unknown; error?: { code?: unknown } }) : {};
  if (status >= 200 && status < 300 && typeof rec.id === 'string' && /^[0-9]+_[0-9]+$/.test(rec.id) && !rec.error) {
    return { outcome: 'published', platformPostId: rec.id, url: `https://www.facebook.com/${rec.id}` };
  }
  const code = typeof rec.error?.code === 'number' ? rec.error.code : undefined;
  if (status >= 200 && status < 300 && code === undefined) return { outcome: 'failed', error: 'bad_response' };
  return graphErrorCode(status, code);
}

/** A photos POST answers `{ id: "<photoId>", post_id: "<pageId>_<postId>" }`. The Page
 *  post id is what dedup records and what the post links to. */
export function parseFacebookPhotoPublish(status: number, json: unknown): ParsedPublish {
  const rec = json && typeof json === 'object' ? (json as { post_id?: unknown; error?: unknown }) : {};
  if (status >= 200 && status < 300 && !rec.error) return parseFacebookPublish(status, { id: rec.post_id });
  return parseFacebookPublish(status, json);
}
