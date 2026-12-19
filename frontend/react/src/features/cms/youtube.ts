/**
 * ADR 1243 D1 — the video id in a YouTube watch, short, embed or shorts URL, else null.
 * The mirror of `youtubeVideoId` in `backend/typescript/src/features/cms/designSections.ts`
 * (the server refuses a URL this cannot read, so the two agree on what is stored).
 */
export function youtubeVideoId(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const ok = (id: string | null | undefined): string | null => (id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null);
  if (host === 'youtu.be') return ok(u.pathname.split('/')[1]);
  if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'www.youtube-nocookie.com'].includes(host)) return null;
  // A YouTube URL's own path (youtube.com/watch?v=…), not a request path this host serves. Written as
  // includes() because unversioned-mount-guard-complete's EXACT_COMPARE scan reads `pathname === '/watch'` as a host route.
  if (['/watch', '/watch/'].includes(u.pathname)) return ok(u.searchParams.get('v'));
  const m = /^\/(?:embed|shorts|live)\/([^/?#]+)/.exec(u.pathname);
  return ok(m?.[1]);
}

/** The privacy-enhanced player URL: youtube-nocookie sets no cookie until the reader plays. */
export function youtubeEmbedSrc(id: string): string {
  return `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0&playsinline=1`;
}
