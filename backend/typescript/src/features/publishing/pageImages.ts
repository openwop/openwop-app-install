/**
 * ADR 1370 D2 — every image of a drawn page gets its pixel size (so nothing moves as it
 * loads), the smaller copies it has, and a load order: the first image of the page at
 * once, the rest when a visitor scrolls near them.
 *
 * One pass over the finished body, so each section type draws its image as it did.
 * Escaped text never holds a raw `<img`, so only real images match.
 */
import { mediaImageFacts } from '../../host/mediaImageFacts.js';

const IMG = /<img\b[^>]*>/g;
const TOKEN = /\ssrc="([^"]*\/host\/openwop-app\/assets\/([A-Za-z0-9_-]+))"/;

export async function withImageSizes(body: string, tenantId: string | undefined): Promise<string> {
  const tags = body.match(IMG) ?? [];
  if (tags.length === 0) return body;
  const tokens = tags.flatMap((tag) => TOKEN.exec(tag)?.[2] ?? []);
  const facts = tenantId ? await mediaImageFacts(tenantId, tokens) : new Map<string, never>();
  let first = true;
  return body.replace(IMG, (tag) => {
    const lead = first && !tag.includes(' loading=');
    first = false;
    const [, src, token] = TOKEN.exec(tag) ?? [];
    const f = token ? facts.get(token) : undefined;
    const add = [
      ...(f && !tag.includes(' width=') ? [`width="${f.width}" height="${f.height}"`] : []),
      ...(f && f.copies.length > 0
        ? [`srcset="${[...f.copies.map((w) => `${src}?w=${w} ${w}w`), `${src} ${f.width}w`].join(', ')}"`,
          // `auto`: a lazy image is measured by the browser; others read the next value.
          `sizes="${lead ? '100vw' : 'auto, (max-width: 640px) 100vw, 640px'}"`] : []),
      ...(lead ? ['fetchpriority="high"'] : tag.includes(' loading=') ? [] : ['loading="lazy"']),
    ];
    return add.length > 0 ? `${tag.slice(0, -1)} ${add.join(' ')}>` : tag;
  });
}
