/**
 * ADR 1180 P5 — compare-and-swap checks the row version as well as the text, on
 * REAL Postgres: the `AND version = $8` guarded UPDATE, the versioned single-row
 * and prefix reads, and a concurrent race resolved by the database. The same
 * shared spec as the sqlite lanes (`_adr1180KvVersionCasSpec.ts`).
 *
 * Runs against `OPENWOP_PG_TEST_DSN` when set, else skips with a notice. Every
 * key it writes is under `adr1180vcl`, deleted before and after.
 *
 * Live-infra: skipped in `npm run ci` (no DSN), so it is not sabotage-probed in
 * the gate.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { createApp } from '../src/index.js';
import { createOrg } from '../src/host/accessControlService.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { createPage, getPublishedBySlug, openLiveDraft, transitionPage, updatePage } from '../src/features/cms/cmsService.js';
import { addToRelease, createRelease, processReleases, publishRelease } from '../src/features/cms/releaseService.js';
import { getRelease } from '../src/features/cms/releaseStore.js';
import { defineKvVersionCasSpec } from './_adr1180KvVersionCasSpec.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
let storage: Storage | null = null;
let client: pg.Client | null = null;

const cleanup = async (): Promise<void> => {
  await client?.query(`DELETE FROM host_ext_kv WHERE k LIKE '%adr1180vcl%'`);
};

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1180-kv-version-cas-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.');
    return;
  }
  storage = await openPostgresStorage(dsn);
  client = new pg.Client({ connectionString: dsn });
  await client.connect();
  await cleanup();
});

afterAll(async () => {
  await cleanup();
  await client?.end();
  await storage?.close();
});

describe.skipIf(!dsn)('ADR 1180 P5 — postgres live', () => {
  defineKvVersionCasSpec({ storage: () => storage!, ns: 'adr1180vcl' });
});

/**
 * ADR 1366 — a site release goes live on ONE versioned row, so its promise ("a visitor sees
 * every page old or every page new") is a compare-and-swap promise. `cms-approval-gate.test.ts`
 * proves it in memory, stopped at every write; here the database settles three launches at once
 * while visitors read, over real round trips.
 */
describe.skipIf(!dsn)('ADR 1366 — a site release on Postgres', () => {
  it('three launches at once: every visitor sees all old or all new, and it is launched once', async () => {
    await createApp({ port: 0, storageDsn: dsn!, serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await saveConfig({ ...getToggleDefault('cms-site-releases')!, status: 'on' }, 'test');
    const tenantId = `org:adr1180vcl-${Date.now()}`;
    const orgId = `${tenantId}-o`;
    const by = 'user:adr1180vcl';
    const hero = (heading: string): Array<{ type: 'hero'; data: { heading: string } }> => [{ type: 'hero', data: { heading } }];
    await createOrg({ tenantId, orgId, createdBy: by, name: 'Acme' });
    const release = await createRelease(tenantId, orgId, { name: 'Spring' }, by);
    const slugs = ['one', 'two', 'three'];
    for (const title of ['One', 'Two', 'Three']) {
      const page = await createPage({ tenantId, orgId, createdBy: by, title, sections: hero('Old') });
      await transitionPage(tenantId, orgId, page.pageId, 'publish', by);
      const { draft } = await openLiveDraft(tenantId, orgId, page.pageId, by);
      await updatePage(tenantId, orgId, draft.pageId, { sections: hero('New') }, by);
      await addToRelease(tenantId, orgId, release.releaseId, { pageId: page.pageId }, by);
    }
    // One address at a time, so a view that straddles the switch reads old then new. What must
    // never happen is a page going BACK to old after a visitor has had a new one.
    const seen = async (): Promise<unknown[]> => {
      const out: unknown[] = [];
      for (const slug of slugs) out.push((await getPublishedBySlug(tenantId, orgId, slug))?.page.sections[0]?.data.heading);
      return out;
    };
    expect(await seen()).toEqual(['Old', 'Old', 'Old']);
    const reads: unknown[] = [];
    let reading = true;
    const visitor = (async () => { while (reading) reads.push(...await seen()); })();
    const launches = await Promise.allSettled([1, 2, 3].map(() => publishRelease(tenantId, orgId, release.releaseId, by)));
    await processReleases(Date.now() + 10 * 60_000);
    reading = false;
    await visitor;
    expect(launches.some((x) => x.status === 'fulfilled')).toBe(true);
    expect(new Set(reads).size, 'only the old words and the new ones').toBeLessThanOrEqual(2);
    const first = reads.indexOf('New');
    expect(first < 0 ? [] : reads.slice(first).filter((x) => x !== 'New'), 'old words after new ones').toEqual([]);
    expect(await seen()).toEqual(['New', 'New', 'New']);
    expect((await getRelease(tenantId, orgId, release.releaseId))?.state).toBe('live');
  }, 60_000);
});
