/**
 * The crawler prerender of a site's blog index names the site the same way its pages do.
 *
 * Born red: `prerenderBlogIndex` used only the operator env (`OPENWOP_PUBLIC_SITE_NAME`) for
 * the site name, so on any deployment without it the index was titled a bare "Blog" while
 * every post on the same site (`prerenderPage`: env > system site profile > org name)
 * carried the site's name. Seen live on a custom-domain blog: `<title>Blog</title>`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { prerenderBlogIndex } from '../src/features/publishing/prerenderService.js';
import { createOrg } from '../src/host/accessControlService.js';

let ORG = '';

beforeEach(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  ORG = (await createOrg({ tenantId: 'tBlogName', createdBy: 'u1', name: '  Acme Studio  ' })).orgId;
});

describe('prerenderBlogIndex — site name', () => {
  it('falls back to the org record\'s name when no operator site name is set', async () => {
    const html = await prerenderBlogIndex(ORG, 'https://x.test', undefined, null);
    expect(html).toContain('<title>Acme Studio — Blog</title>');
    expect(html).toContain('<h1>Acme Studio — Blog</h1>');
    expect(html).toContain('<meta property="og:site_name" content="Acme Studio">');
  });

  it('an operator site name still wins over the org record', async () => {
    const html = await prerenderBlogIndex(ORG, 'https://x.test', 'Operator Name', null);
    expect(html).toContain('<title>Operator Name — Blog</title>');
    expect(html).not.toContain('Acme Studio');
  });
});
