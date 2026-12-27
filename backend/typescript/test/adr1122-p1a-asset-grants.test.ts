/**
 * ADR 1122 P1a — public-asset grants follow what a published CMS page shows.
 *
 * Under `OPENWOP_ASSET_ACCESS=enforce`, an anonymous read of a page's picture:
 *  - is refused while the page is a draft, served once it is published, and refused
 *    again after it is unpublished (the hooks, after commit);
 *  - follows an unhooked change through the reconcile: a page published while the
 *    switch was off gets its grant from the backfill, and one unpublished while off
 *    loses its grant on the row revisit;
 *  - a provider that throws KEEPS the grantor's existing grants (14's condition 2);
 *  - two updates of one grantor at once end in the state the surface shows last;
 *  - the hub's centre picture is collected (the walker fix).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { storeMediaAsset } from '../src/host/inMemorySurfaces.js';
import { collectMediaTokens, createPage, transitionPage, type Section } from '../src/features/cms/cmsService.js';
import { reconcilePublicAssetGrantsOnce, registerPublicAssetRefProvider, resyncPublicAssetGrantor, __grantorTokensForTest } from '../src/host/assetGrants.js';
import { grantPublicAsset as grantPublicAssetDirect, purgeLegacyGrantRows } from '../src/host/assetAccess.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const T = `org:p1a-${Date.now()}`;
const ORG = 'org-p1a';
let BASE: string;
let server: http.Server;

const anonRead = async (token: string): Promise<number> => (await fetch(`${BASE}/host/openwop-app/assets/${token}`)).status;
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 60)); // the hooks run on setImmediate
const image = async (): Promise<string> => (await storeMediaAsset(T, { owner: { orgId: T }, contentBase64: PNG, contentType: 'image/png' })).token;
const pageWith = async (token: string, title: string): Promise<string> =>
  (await createPage({ tenantId: T, orgId: ORG, title, createdBy: 'u1', sections: [{ type: 'image', data: { token, alt: 'a picture' } }] })).pageId;
/** Run the reconcile until both cursors wrap (a few slices at most in a test store). */
const reconcileCycle = async (): Promise<void> => { for (let i = 0; i < 6; i++) await reconcilePublicAssetGrantsOnce(); };

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterEach(() => { delete process.env.OPENWOP_ASSET_ACCESS; });
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ADR 1122 P1a — a published page grants its pictures', () => {
  it('draft: refused; published: served; unpublished: refused again', async () => {
    process.env.OPENWOP_ASSET_ACCESS = 'enforce';
    const tok = await image();
    const pageId = await pageWith(tok, 'Grants');
    expect(await anonRead(tok)).toBe(404);
    await transitionPage(T, ORG, pageId, 'publish', 'u1');
    await settle();
    expect(await anonRead(tok)).toBe(200);
    await transitionPage(T, ORG, pageId, 'unpublish', 'u1');
    await settle();
    expect(await anonRead(tok)).toBe(404);
  });

  it('the reconcile backfills a page published while the switch was off, and revokes one unpublished while off', async () => {
    const tok = await image();
    const pageId = await pageWith(tok, 'Backfill');
    process.env.OPENWOP_ASSET_ACCESS = 'off';
    await transitionPage(T, ORG, pageId, 'publish', 'u1'); // no hook runs while off
    await settle();
    process.env.OPENWOP_ASSET_ACCESS = 'enforce';
    expect(await anonRead(tok)).toBe(404);
    await reconcileCycle();
    expect(await anonRead(tok)).toBe(200);

    process.env.OPENWOP_ASSET_ACCESS = 'off';
    await transitionPage(T, ORG, pageId, 'unpublish', 'u1');
    await settle();
    process.env.OPENWOP_ASSET_ACCESS = 'enforce';
    expect(await anonRead(tok)).toBe(200); // the stale grant is still there…
    await reconcileCycle();
    expect(await anonRead(tok)).toBe(404); // …until the row revisit revokes it
  });

  it('a provider that throws keeps the grantor’s existing grants', async () => {
    process.env.OPENWOP_ASSET_ACCESS = 'enforce';
    const tok = await image();
    let fail = false;
    registerPublicAssetRefProvider({
      surface: 'test-flaky',
      tokensFor: async () => { if (fail) throw new Error('store unavailable'); return [tok]; },
      backfillStep: async () => ({ items: [] }),
    });
    expect(await resyncPublicAssetGrantor('test-flaky', T, 'one')).toBe('changed');
    expect(await anonRead(tok)).toBe(200);
    fail = true;
    expect(await resyncPublicAssetGrantor('test-flaky', T, 'one')).toBe('kept');
    expect(await __grantorTokensForTest('test-flaky', 'one')).toEqual([tok]);
    expect(await anonRead(tok)).toBe(200);
  });

  it('two updates of one surface at once: the last state it shows is the one that stays', async () => {
    process.env.OPENWOP_ASSET_ACCESS = 'enforce';
    const tok = await image();
    let shows: string[] = [];
    let hold: Promise<void> | undefined;
    let down = false;
    registerPublicAssetRefProvider({
      surface: 'test-order',
      tokensFor: async () => { const answer = shows; const wait = hold; hold = undefined; await wait; if (down) throw new Error('unavailable'); return answer; },
      backfillStep: async () => ({ items: [] }),
    });
    const resync = (id: string): Promise<unknown> => resyncPublicAssetGrantor('test-order', T, id);
    const state = async (id: string): Promise<unknown> => [await anonRead(tok), await __grantorTokensForTest('test-order', id)];
    /** Run `other` once, just before the next write of this picture's grant row. */
    const duringGrantWrite = (other: () => Promise<unknown>): void => {
      const storage = hostExtStorage();
      const write = storage.kvCompareAndSwap.bind(storage);
      const spy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (key, ...rest) => {
        if (key === `hostext:asset:grant:${T}|${tok}`) { spy.mockRestore(); await other(); }
        return write(key, ...rest);
      });
    };

    // The slower update read the picture before it was taken away.
    let release = (): void => undefined;
    hold = new Promise<void>((r) => { release = r; });
    shows = [tok];
    const slow = resync('read');
    shows = [];
    await resync('read');
    release();
    await slow;
    expect(await state('read')).toEqual([404, null]);

    // The picture is taken away while the first update writes its grant.
    shows = [tok];
    duringGrantWrite(async () => { shows = []; await resync('grant'); });
    await resync('grant');
    expect(await state('grant')).toEqual([404, null]);

    // The same, and the surface cannot be asked again afterwards: nothing extra is kept.
    shows = [tok];
    duringGrantWrite(async () => { shows = []; await resync('stop'); down = true; });
    await resync('stop');
    down = false;
    expect(await state('stop')).toEqual([404, null]);

    // It comes back, beside a second one, while the first update removes it.
    const second = await image();
    shows = [tok];
    await resync('revoke');
    shows = [];
    duringGrantWrite(async () => { shows = [tok, second]; await resync('revoke'); });
    await resync('revoke');
    expect(await state('revoke')).toEqual([200, [tok, second].sort()]);
    expect(await anonRead(second)).toBe(200);

    shows = [];
    await resync('revoke');
    expect(await anonRead(second)).toBe(404);

    // A second picture is shown while the first update empties its row: that row stays listed.
    shows = [tok];
    await resync('empty');
    shows = [];
    duringGrantWrite(async () => { shows = [second]; await resync('empty'); shows = []; });
    await resync('empty');
    expect(await anonRead(second)).toBe(404);

    // The first update has read an empty row; another records a picture there meanwhile.
    shows = [tok];
    const storage = hostExtStorage();
    const readRow = storage.kvGet.bind(storage);
    const readSpy = vi.spyOn(storage, 'kvGet').mockImplementation(async (key, ...rest) => {
      const row = await readRow(key, ...rest);
      if (key === 'hostext:asset:grantor:test-order:first') {
        readSpy.mockRestore();
        shows = [second];
        await resync('first');
        shows = [];
      }
      return row;
    });
    await resync('first');
    expect(await anonRead(second)).toBe(404);
    expect(await state('first')).toEqual([404, null]);
  });

  it('an update that stops early leaves no picture public that another update already took away', async () => {
    process.env.OPENWOP_ASSET_ACCESS = 'enforce';
    const tok = await image();
    let shows: string[] = [];
    let down = false;
    registerPublicAssetRefProvider({
      surface: 'test-stop',
      tokensFor: async () => { if (down) throw new Error('unavailable'); return shows; },
      backfillStep: async () => ({ items: [{ tenantId: T, id: 'report' }] }),
    });
    const resync = (id: string) => resyncPublicAssetGrantor('test-stop', T, id);
    const storage = hostExtStorage();
    const swap = storage.kvCompareAndSwap.bind(storage);
    const remove = storage.kvCompareAndDelete.bind(storage);
    const grantRow = `hostext:asset:grant:${T}|${tok}`;

    // The second update has revoked the picture and is about to delete the row when the first
    // one grants it, and cannot ask the surface again.
    let second: Promise<unknown> | undefined;
    let release = (): void => undefined;
    const released = new Promise<void>((r) => { release = r; });
    const swapSpy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (key, ...rest) => {
      if (key === grantRow) {
        swapSpy.mockRestore();
        shows = [];
        await new Promise<void>((atDelete) => {
          const removeSpy = vi.spyOn(storage, 'kvCompareAndDelete').mockImplementation(async (...args) => {
            removeSpy.mockRestore();
            atDelete();
            await released;
            return remove(...args);
          });
          second = resync('delete');
        });
        down = true;
      }
      return swap(key, ...rest);
    });
    shows = [tok];
    const outcome = await resync('delete');
    down = false;
    release();
    await second;
    expect([await anonRead(tok), await __grantorTokensForTest('test-stop', 'delete')]).toEqual([404, null]);
    expect(outcome).toBe('unfinished');

    // A grant that was written, but whose call failed, after the row moved on.
    shows = [tok];
    const throwSpy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (key, ...rest) => {
      if (key !== grantRow) return swap(key, ...rest);
      throwSpy.mockRestore();
      shows = [];
      await resync('throw');
      await swap(key, ...rest);
      throw new Error('connection lost');
    });
    await expect(resync('throw')).rejects.toThrow('connection lost');
    expect([await anonRead(tok), await __grantorTokensForTest('test-stop', 'throw')]).toEqual([404, null]);

    // The picture is shown again while the stopped update takes its grant back: it stays public.
    shows = [tok];
    const firstSpy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (key, ...rest) => {
      if (key !== grantRow) return swap(key, ...rest);
      firstSpy.mockRestore();
      shows = [];
      await resync('again');
      down = true;
      const backSpy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (k, ...args) => {
        if (k === grantRow) {
          backSpy.mockRestore();
          down = false;
          shows = [tok];
          await resync('again');
        }
        return swap(k, ...args);
      });
      return swap(key, ...rest);
    });
    expect(await resync('again')).toBe('unfinished');
    expect([await anonRead(tok), await __grantorTokensForTest('test-stop', 'again')]).toEqual([200, [tok]]);
    shows = [];
    await resync('again');
    expect(await anonRead(tok)).toBe(404);

    // The reconcile counts a stop part-way as unfinished, not as a change. The row lists the
    // picture, so it stays public.
    shows = [tok];
    const downSpy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (key, ...rest) => {
      if (key === grantRow) { downSpy.mockRestore(); down = true; }
      return swap(key, ...rest);
    });
    let unfinished = 0;
    for (let i = 0; i < 6 && unfinished === 0; i++) unfinished = (await reconcilePublicAssetGrantsOnce()).unfinished;
    expect(unfinished).toBe(1);
    expect([await anonRead(tok), await __grantorTokensForTest('test-stop', 'report')]).toEqual([200, [tok]]);
  });

  it('finds, reports and deletes P0 token-only grant rows, and leaves P1a rows alone', async () => {
    const storage = hostExtStorage();
    await storage.kvSet('hostext:asset:grant:legacy-token-1', JSON.stringify({ token: 'legacy-token-1', tenantId: T, grantors: ['cms-page:x'] }));
    await grantPublicAssetDirect(T, 'kept-token', 'cms-page:y');
    expect(await purgeLegacyGrantRows(storage)).toBe(1);
    expect(await storage.kvGet('hostext:asset:grant:legacy-token-1')).toBeNull();
    expect(await storage.kvGet(`hostext:asset:grant:${T}|kept-token`)).not.toBeNull();
    expect(await purgeLegacyGrantRows(storage)).toBe(0);
  });

  it('collects the hub’s centre picture', () => {
    const hub: Section = { sectionId: 'sec:h', type: 'hero', data: { hub: { center: { label: 'Core', imageToken: 'tok-hub', alt: 'core' }, spokes: [] } } };
    expect(collectMediaTokens([hub])).toContain('tok-hub');
  });
});
