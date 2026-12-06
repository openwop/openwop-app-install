/**
 * RI-13 — org deletion and the dangling references grade-data batch 11 listed.
 *
 * `deleteOrg` refuses while any row carries the org's `orgId` (RI-7), so the
 * rows that orphan on an org delete are the ones that carry the org only in
 * their KEY; and a derived row that does carry `orgId` but has no delete path
 * keeps the org undeletable for good. Covered here:
 *
 *  1. `webinars:sync-state` and the cms `experiments:legacy-migration` marker
 *     carry no `orgId`: they go by `onOrgDeleted` hook (ADR 1161), and another
 *     org's rows stay.
 *  2. `funnels:stat` — an org's LAST deleted funnel left its day rows (the
 *     rebuild sweep only visits orgs that still have a funnel), and those rows
 *     kept `deleteOrg` refusing. `deleteFunnel` now deletes them.
 *  3. `publishing:seo` — `deletePage` never removed a page's SEO row, which
 *     likewise kept the org undeletable. The cms page-lifecycle `deleted` event
 *     now deletes it.
 *  4. The catalog says so: no org-scoped store declares `orgId → access-orgs`
 *     as `keep` when `deleteOrg` in fact refuses on it.
 *
 * Sabotage (each run by hand, each red): drop the `onOrgDeleted` line in
 * `webinars/feature.ts` (1a) or `cms/feature.ts` (1b); drop the
 * `deleteFunnelStats` call in `deleteFunnel` (2); drop the
 * `publishing.seoCascade` registration (3); revert one `refuse` to `keep` (4).
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createOrg, deleteOrg } from '../src/host/accessControlService.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { claimWebinarSync } from '../src/features/webinars/webinarSyncService.js';
import { createFunnel, deleteFunnel } from '../src/features/funnels/funnelsService.js';
import { getFunnelStats, rebuildFunnelStats } from '../src/features/funnels/funnelStats.js';
import { collectEvent } from '../src/features/cdp/collectService.js';
import { createPage, deletePage } from '../src/features/cms/cmsService.js';
import { putSeo } from '../src/features/publishing/publishingService.js';

let seq = 0;
const tenant = (): string => `org:ri13-${Date.now()}-${seq++}`;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 60_000);

const raw = (key: string): Promise<string | null> => hostExtStorage().kvGet(key);
async function waitFor(check: () => Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 50; i += 1) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return check();
}

describe('1 — per-org rows that carry no orgId go with the org (ADR 1161 hooks)', () => {
  it('1a. webinars:sync-state: the deleted org\'s claims go, another org\'s stay', async () => {
    const t = tenant();
    const doomed = await createOrg({ tenantId: t, createdBy: 'u', name: 'Doomed' });
    const kept = await createOrg({ tenantId: t, createdBy: 'u', name: 'Kept' });
    expect((await claimWebinarSync(t, doomed.orgId, 'ev1')).claimed).toBe(true);
    expect((await claimWebinarSync(t, kept.orgId, 'ev1')).claimed).toBe(true);
    // The cooldown holds while the row exists.
    expect((await claimWebinarSync(t, doomed.orgId, 'ev1')).claimed).toBe(false);

    expect((await deleteOrg(doomed.orgId)).org).toBe(true);

    expect(await raw(`hostext:webinars:sync-state:${t}::${doomed.orgId}::ev1`)).toBeNull();
    expect(await raw(`hostext:webinars:sync-state:${t}::${kept.orgId}::ev1`)).not.toBeNull();
    expect((await claimWebinarSync(t, kept.orgId, 'ev1')).claimed).toBe(false);
  });

  it('1b. the cms legacy-experiment migration marker goes with its org only', async () => {
    const t = tenant();
    const doomed = await createOrg({ tenantId: t, createdBy: 'u', name: 'Doomed' });
    const kept = await createOrg({ tenantId: t, createdBy: 'u', name: 'Kept' });
    const keyOf = (orgId: string): string => `hostext:experiments:legacy-migration:${t}::${orgId}::cms.page`;
    const row = (orgId: string): string => JSON.stringify({ key: `${t}::${orgId}::cms.page`, tenantId: t, at: new Date().toISOString() });
    await hostExtStorage().kvSet(keyOf(doomed.orgId), row(doomed.orgId));
    await hostExtStorage().kvSet(keyOf(kept.orgId), row(kept.orgId));

    expect((await deleteOrg(doomed.orgId)).org).toBe(true);

    expect(await raw(keyOf(doomed.orgId))).toBeNull();
    expect(await raw(keyOf(kept.orgId))).not.toBeNull();
  });
});

describe('2 — funnels:stat goes with its funnel, so the org can be deleted', () => {
  it('the last funnel\'s day rows go; another funnel\'s and another tenant\'s stay; deleteOrg then succeeds', async () => {
    const t = tenant();
    const other = tenant();
    const org = await createOrg({ tenantId: t, createdBy: 'u', name: 'Funnels' });
    const page = await createPage({ tenantId: t, orgId: org.orgId, title: 'Landing', createdBy: 'u' });
    const a = await createFunnel({ tenantId: t, orgId: org.orgId, createdBy: 'u', name: 'A', steps: [{ kind: 'landing', pageId: page.pageId }] });
    const b = await createFunnel({ tenantId: t, orgId: org.orgId, createdBy: 'u', name: 'B', steps: [{ kind: 'landing', pageId: page.pageId }] });
    const statRow = (tenantId: string, orgId: string, funnelId: string, d: string) => {
      const statId = `${tenantId}:${orgId}:${funnelId}:${d}`;
      return [`hostext:funnels:stat:${statId}`, JSON.stringify({ statId, tenantId, orgId, funnelId, day: d, steps: {}, rebuiltAt: new Date().toISOString() })] as const;
    };
    for (const [k, v] of [
      statRow(t, org.orgId, a.funnelId, '2026-11-01'),
      statRow(t, org.orgId, a.funnelId, '2026-11-02'),
      statRow(t, org.orgId, b.funnelId, '2026-11-01'),
      statRow(other, org.orgId, a.funnelId, '2026-11-01'),
    ]) await hostExtStorage().kvSet(k, v);
    expect(await getFunnelStats(t, org.orgId, a.funnelId)).toHaveLength(2);

    expect(await deleteFunnel(t, org.orgId, a.funnelId)).toBe(true);
    expect(await raw(statRow(t, org.orgId, a.funnelId, '2026-11-01')[0])).toBeNull();
    expect(await raw(statRow(t, org.orgId, a.funnelId, '2026-11-02')[0])).toBeNull();
    expect(await raw(statRow(t, org.orgId, b.funnelId, '2026-11-01')[0])).not.toBeNull();
    expect(await raw(statRow(other, org.orgId, a.funnelId, '2026-11-01')[0])).not.toBeNull();

    // The org's last funnel: before RI-13 its day rows were never swept and blocked the delete.
    expect(await deleteFunnel(t, org.orgId, b.funnelId)).toBe(true);
    expect(await deletePage(t, org.orgId, page.pageId)).toBe(true);
    const res = await deleteOrg(org.orgId);
    expect(res.blocked, JSON.stringify(res)).toBeUndefined();
    expect(res.org).toBe(true);
  });
});

describe('2b — a funnel deleted during a stats rebuild leaves no day row (review)', () => {
  it('a day-row put that lands after deleteFunnel is dropped, and the org can be deleted', async () => {
    const t = tenant();
    const org = await createOrg({ tenantId: t, createdBy: 'u', name: 'Racing' });
    const page = await createPage({ tenantId: t, orgId: org.orgId, title: 'Landing', createdBy: 'u' });
    const f = await createFunnel({ tenantId: t, orgId: org.orgId, createdBy: 'u', name: 'F', steps: [{ kind: 'landing', pageId: page.pageId }] });
    const stepId = f.steps[0]?.stepId ?? '';
    await collectEvent(t, 'funnel.step_viewed', { orgId: org.orgId, funnelId: f.funnelId, stepId, visitor: 'vis-1' }, undefined, { source: 'first-party' });

    // Delete the funnel at the moment the rebuild writes its first day row: the
    // delete's own day-row sweep finds nothing, and the put lands after it.
    const st = hostExtStorage();
    const kvSet = st.kvSet.bind(st);
    let deletedMidRebuild = false;
    st.kvSet = async (key: string, value: string): Promise<void> => {
      if (!deletedMidRebuild && key.startsWith(`hostext:funnels:stat:${t}:`)) {
        deletedMidRebuild = true;
        expect(await deleteFunnel(t, org.orgId, f.funnelId)).toBe(true);
      }
      return kvSet(key, value);
    };
    try {
      await rebuildFunnelStats(t, org.orgId);
    } finally {
      st.kvSet = kvSet;
    }
    expect(deletedMidRebuild).toBe(true);
    expect(await getFunnelStats(t, org.orgId, f.funnelId)).toEqual([]);
    expect(await deletePage(t, org.orgId, page.pageId)).toBe(true);
    const res = await deleteOrg(org.orgId);
    expect(res.blocked, JSON.stringify(res)).toBeUndefined();
  });
});

describe('3 — publishing:seo goes with its page, so the org can be deleted', () => {
  it('a deleted page\'s SEO row goes; a sibling page\'s stays; deleteOrg then succeeds', async () => {
    const t = tenant();
    const org = await createOrg({ tenantId: t, createdBy: 'u', name: 'Site' });
    const doomed = await createPage({ tenantId: t, orgId: org.orgId, title: 'Doomed', createdBy: 'u' });
    const kept = await createPage({ tenantId: t, orgId: org.orgId, title: 'Kept', createdBy: 'u' });
    await putSeo(t, org.orgId, doomed.pageId, 'user:u', { metaTitle: 'Doomed title' });
    await putSeo(t, org.orgId, kept.pageId, 'user:u', { metaTitle: 'Kept title' });
    const seoKey = (pageId: string): string => `hostext:publishing:seo:${t}:${org.orgId}:${pageId}`;
    expect(await raw(seoKey(doomed.pageId))).not.toBeNull();

    expect(await deletePage(t, org.orgId, doomed.pageId)).toBe(true);
    // The lifecycle seam is fired without being awaited by deletePage.
    expect(await waitFor(async () => (await raw(seoKey(doomed.pageId))) === null)).toBe(true);
    expect(await raw(seoKey(kept.pageId))).not.toBeNull();

    expect(await deletePage(t, org.orgId, kept.pageId)).toBe(true);
    expect(await waitFor(async () => (await raw(seoKey(kept.pageId))) === null)).toBe(true);
    const res = await deleteOrg(org.orgId);
    expect(res.blocked, JSON.stringify(res)).toBeUndefined();
    expect(res.org).toBe(true);
  });
});

describe('4 — the catalog states what deleteOrg does', () => {
  it('no store declares orgId → access-orgs as `keep` while the org-delete guard counts it', () => {
    interface Entry { namespace: string; declaration?: { references?: Array<{ field: string; target: string; onDelete: string }> } }
    const catalog = JSON.parse(readFileSync(new URL('../../../docs/data-catalog.json', import.meta.url), 'utf8')) as { entries: Entry[] };
    // Not counted by the guard, so `keep` is the truth for these: the retry
    // ledger is the record of a failed hook, and the stale-embedding queue is a
    // derived row (`derived: true`) that its own five-minute refresh drains.
    const notGuarded = new Set(['access-org-deleted-retry', 'discovery:embedding-stale']);
    const keeps = catalog.entries.flatMap((e) => (e.declaration?.references ?? [])
      .filter((r) => r.field === 'orgId' && r.target === 'access-orgs' && r.onDelete === 'keep' && !notGuarded.has(e.namespace))
      .map(() => e.namespace));
    expect(keeps).toEqual([]);
  });
});
