/** ADR 1208 D3a — the ONLY way the app may preview an adopter's offline film release.
 *
 * A release inlines renderer code. It is safe in the app only while it runs in an
 * opaque origin with no access to the app's session: loaded from its Media URL (the
 * host's `sandbox` CSP) inside an `<iframe sandbox>` WITHOUT `allow-same-origin`. Never
 * `srcdoc`, never a same-origin frame, never a `data:`/`blob:`/`javascript:` URL: each
 * would run the inlined copy in the app's origin. Anything but an http(s) URL renders
 * nothing. */
export function FilmReleaseFrame({ src, title }: { src: string; title: string }): JSX.Element | null {
  let url: URL;
  try { url = new URL(src, window.location.origin); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return <iframe src={url.href} title={title} sandbox="allow-scripts" referrerPolicy="no-referrer" />;
}
