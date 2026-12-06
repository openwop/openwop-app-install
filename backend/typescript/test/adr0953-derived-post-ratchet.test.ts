/**
 * ADR 0953 P1a — `brokeredDerivedPost` sends a secret-derived token, so its two
 * URLs must come from a platform strategy's constants, never from a caller.
 *
 *  1. Only `host/socialAdapter.ts` calls it (a new caller is a reviewed change).
 *  2. There, both URLs are built by the `socialWire` builders from `graphBase()`
 *     and a validated Page id — nothing else feeds them.
 *  3. `PublishPostArgs` carries no URL or host field, so a caller has no way in.
 *
 * The runtime half (extra `url`/`exchangeUrl` keys are ignored) is in
 * `adr0953-p1-social-adapter.test.ts`.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stripComments } from './helpers/stripComments.js';

const SRC = join(__dirname, '..', 'src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

const adapter = stripComments(readFileSync(join(SRC, 'host', 'socialAdapter.ts'), 'utf8'));

describe('ADR 0953 P1a — the derived-token post takes no caller URL', () => {
  it('only the social adapter calls brokeredDerivedPost', () => {
    const callers = walk(SRC)
      .filter((f) => /\bbrokeredDerivedPost\s*\(/.test(stripComments(readFileSync(f, 'utf8'))))
      .map((f) => relative(SRC, f))
      .filter((f) => f !== join('host', 'brokeredEgress.ts'))
      .sort();
    expect(callers).toEqual([join('host', 'socialAdapter.ts')]);
  });

  it('both URLs come from the strategy builders over graphBase()', () => {
    expect(adapter).toMatch(/const base = graphBase\(\);/);
    // P1b: a photo post or a feed post, both from the builders over the same base. The
    // image URL is the deployment's own origin plus the signer's path for one asset.
    expect(adapter).toMatch(/const req = a\.image\s*\?\s*facebookPhotoRequest\(base, \{ pageId: a\.pageId, caption: a\.message, imageUrl: `\$\{publicOrigin\(\) as string\}\$\{signedAssetUrl\(a\.image\.serveToken, FACEBOOK_PHOTO_URL_SECONDS\)\}` \}\)\s*:\s*facebookFeedRequest\(base, \{ pageId: a\.pageId,/);
    expect(adapter).toMatch(/exchangeUrl: facebookPageTokenUrl\(base, a\.pageId\),/);
    expect(adapter).toMatch(/\burl: req\.url,/);
    // The Page id is validated before any of this runs.
    expect(adapter).toMatch(/if \(!validPageId\(args\.accountRef\)\) return/);
  });

  it('PublishPostArgs has no URL or host field', () => {
    const body = /export interface PublishPostArgs \{([\s\S]*?)\n\}/.exec(adapter)?.[1] ?? '';
    expect(body).not.toBe('');
    const fields = [...body.matchAll(/^\s*(\w+)\??:/gm)].map((m) => m[1]).sort();
    expect(fields).toEqual(['accountRef', 'aiDisclosure', 'connectionId', 'idempotencyKey', 'link', 'media', 'platform', 'text']);
  });
});
