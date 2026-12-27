/**
 * ADR 0410 Phase 1 — the product catalog lives in the content kernel. Pins: the
 * full Product round-trips via ext.product with queryable scalars + top-level
 * orgId; generic kernel writes are BLOCKED (money-truth: only the commerce
 * façade + ledger mutate inventory); and the migration is id-preserving.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { initHostExtPersistence, DurableCollection } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { createProduct, getProduct, migrateProductsToKernel, updateProduct, type Product } from '../src/features/commerce/commerceService.js';
import { deriveValueClaims, MAX_PRICE_HISTORY, nextPriceHistory, type PriceHistoryEntry, type PromotionRecord } from '../src/features/commerce/priceHistory.js';
import { getSystemEntity, createEntity, queryEntities } from '../src/host/contentKernel/entitiesService.js';

const T = 'tenant-product-kernel';
const ORG = 'org-shop';

beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
});

describe('ADR 0410 Phase 1 — commerce.product on the kernel', () => {
  // The type flags (system / neverPublic / publicRead unset) and the anonymous-read 404 are
  // owned by commerce-product-public-leak-guard.test.ts, which asserts them with the
  // `entities` toggle ON and a positive control (here the toggle was off, so the 404 was
  // vacuous). Round-1 probe w39g3-leak-mint-publicread reds that file for the same edit
  // that red this one (w39g3-ker-mint-publicread).
  it('round-trips via ext.product with queryable scalars; cross-org get refused', async () => {
    const p = await createProduct({ tenantId: T, orgId: ORG, createdBy: 'u1', type: 'physical', name: 'Roaster', price: 199.99, currency: 'USD', inventory: 12, cost: 90 });

    const got = await getProduct(T, ORG, p.productId);
    expect(got).toMatchObject({ name: 'Roaster', price: 199.99, currency: 'USD', inventory: 12, cost: 90, orgId: ORG });

    const rec = await getSystemEntity(T, 'commerce.product', p.productId);
    expect(rec?.ext?.product).toMatchObject({ name: 'Roaster', productId: p.productId });
    expect(rec?.values.name).toBe('Roaster');
    expect(rec?.values.price).toBe(199.99);
    expect(rec?.values.inventory).toBe(12); // queryable stock projection
    expect(rec?.orgId).toBe(ORG);            // RI-7 org guard sees it

    // Generic query by org works internally; cross-org get refused (IDOR guard).
    const q = await queryEntities({ tenantId: T, typeName: 'commerce.product', filters: [{ key: 'org_id', op: 'eq', value: ORG }] });
    expect(q.entities.map((e) => e.values.name)).toContain('Roaster');
    expect(await getProduct(T, 'other-org', p.productId)).toBeNull();
  });

  it('MONEY-TRUTH: a generic kernel write to commerce.product is BLOCKED (only the façade + ledger mutate)', async () => {
    // Mint the type through the façade first: without it (case order shuffled) the write
    // fails as "Entity type not found", which is not the guard under test.
    await createProduct({ tenantId: T, orgId: ORG, createdBy: 'u1', type: 'digital', name: 'Seed', price: 1, currency: 'USD' });
    await expect(createEntity({ tenantId: T, typeName: 'commerce.product', values: { name: 'Rogue' }, createdBy: 'attacker' }))
      .rejects.toThrow(/system type/);
  });

  it('migrates legacy commerce:product rows id-preservingly + idempotently', async () => {
    const legacy = new DurableCollection<Product>('commerce:product', (p) => p.productId, undefined, (p) => p.tenantId);
    await legacy.put({
      productId: 'prod:legacy-1', tenantId: 'tenant-legacy', orgId: 'org-legacy', type: 'digital',
      name: 'Old Ebook', price: 9.99, currency: 'USD', imageAssetTokens: [], downloadAssetTokens: ['tok-a'],
      variants: [], categories: ['books'], tags: ['sale'], active: true,
      createdBy: 'u0', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    });
    const first = await migrateProductsToKernel();
    expect(first.migrated).toBeGreaterThanOrEqual(1);
    expect((await migrateProductsToKernel()).migrated).toBe(0);
    const got = await getProduct('tenant-legacy', 'org-legacy', 'prod:legacy-1');
    expect(got).toMatchObject({ name: 'Old Ebook', price: 9.99, type: 'digital' });
    expect(got!.categories).toContain('books'); // arrays round-trip via ext.product
    expect(got!.downloadAssetTokens).toContain('tok-a');
  });
});

describe('ADR-1329 D3 — the price record on the product row', () => {
  const make = (price = 50) => createProduct({ tenantId: T, orgId: ORG, createdBy: 'u1', type: 'physical', name: 'Recorded', price, currency: 'USD', inventory: 5 });
  const edit = (p: Product, patch: Parameters<typeof updateProduct>[3]) => updateProduct(T, ORG, p.productId, patch);
  const brief = (h: PriceHistoryEntry[] | undefined) => (h ?? []).map((e) => [e.priceMinor, e.currency, e.listed]);

  it('a price, currency or listing edit appends once; any other edit appends nothing', async () => {
    const p = await make();
    expect(p.priceHistory).toEqual([{ priceMinor: 5000, currency: 'USD', listed: true, from: p.createdAt }]);
    await edit(p, { name: 'Renamed', price: 50 });
    expect((await edit(p, { inventory: 9 }))!.priceHistory).toEqual(p.priceHistory);
    await edit(p, { price: 40 });
    await edit(p, { unlisted: true });
    await edit(p, { unlisted: false });
    // A variant with its own price: this price is no longer what everyone pays.
    await edit(p, { variants: [{ name: 'Large', price: 60 }] });
    await edit(p, { variants: [{ name: 'Large' }], currency: 'EUR' });
    const h = (await getProduct(T, ORG, p.productId))!.priceHistory!;
    expect(brief(h)).toEqual([[5000, 'USD', true], [4000, 'USD', true], [4000, 'USD', false], [4000, 'USD', true], [4000, 'USD', false], [4000, 'EUR', true]]);
    expect(h.slice(0, -1).map((e) => e.to), 'no gap and no overlap').toEqual(h.slice(1).map((e) => e.from));
    expect(h.at(-1)).not.toHaveProperty('to');
  });

  it('two price edits at once both land in the record', async () => {
    const p = await make();
    await Promise.all([edit(p, { price: 20 }), edit(p, { price: 30 })]);
    const now = (await getProduct(T, ORG, p.productId))!;
    expect(brief(now.priceHistory)).toHaveLength(3);
    expect(now.priceHistory!.at(-1)!.priceMinor).toBe(now.price * 100);
  });

  it('a row whose record does not match its price starts again from now, and the oldest entries go after 60', async () => {
    const p = await make();
    // Written by a build that does not record (a rollback): $30 today, the record still says $50.
    const drifted: Product = { ...p, price: 30 };
    expect(nextPriceHistory(drifted, { ...drifted, price: 25 }, '2030-01-01T00:00:00.000Z')).toEqual([{ priceMinor: 2500, currency: 'USD', listed: true, from: '2030-01-01T00:00:00.000Z' }]);
    let row = p;
    for (let i = 1; i <= 70; i += 1) {
      const next = { ...row, price: 100 + i };
      row = { ...next, priceHistory: nextPriceHistory(row, next, new Date(Date.parse(p.createdAt) + i * 1000).toISOString()) };
    }
    expect(row.priceHistory).toHaveLength(MAX_PRICE_HISTORY);
    expect(row.priceHistory!.at(-1)!.priceMinor).toBe(17000);
  });
});

describe('ADR-1329 D2 — deriveValueClaims proves every number or shows none', () => {
  const NOW = new Date('2026-12-22T00:00:00.000Z');
  const ago = (days: number): string => new Date(NOW.getTime() - days * 86_400_000).toISOString();
  /** [days ago it began, price in minor units, listed?, currency?], oldest first. */
  type Step = [number, number, boolean?, string?];
  const product = (productId: string, steps: Step[], over: Partial<Product> = {}): Product => {
    const [, minor, listed = true, currency = 'USD'] = steps.at(-1)!;
    return {
      productId, tenantId: T, orgId: ORG, type: 'digital', name: productId, price: minor / 100, currency,
      imageAssetTokens: [], downloadAssetTokens: [], variants: [], categories: [], tags: [], active: true, ...(listed ? {} : { unlisted: true }),
      createdBy: 'u', createdAt: ago(400), updatedAt: ago(0),
      priceHistory: steps.map(([d, priceMinor, l = true, c = 'USD'], i) => ({ priceMinor, currency: c, listed: l, from: ago(d), ...(steps[i + 1] ? { to: ago(steps[i + 1]![0]) } : {}) })),
      ...over,
    };
  };
  const noPromotions: PromotionRecord = { completeSince: ago(400), periods: [] };
  const was = (steps: Step[], over?: Partial<Product>, promo: PromotionRecord | null = noPromotions) =>
    deriveValueClaims({ productId: 'p' }, [product('p', steps, over)], new Map(promo ? [['p', promo]] : []), NOW)!.was;

  it('"was" is the LOWEST price of the 30 days before the reduction', () => {
    expect(was([[90, 10000], [20, 8000], [15, 9000], [5, 6000]])).toEqual({ priceMinor: 8000, reducedAt: ago(5) });
    expect(was([[90, 4000], [40, 10000], [5, 6000]]), 'a lower price before the window does not count').toMatchObject({ priceMinor: 10000 });
    expect(was([[35, 10000], [5, 6000]]), 'exactly 30 days').toMatchObject({ priceMinor: 10000 });
  });

  it('no "was" without proof', () => {
    expect(was([[90, 6000]], { priceHistory: undefined }), 'no record').toBeUndefined();
    expect(was([[90, 6000]]), 'never reduced').toBeUndefined();
    expect(was([[34, 10000], [5, 6000]]), '29 days of history').toBeUndefined();
    expect(was([[90, 5000], [10, 10000], [5, 6000]]), 'raised, then cut to more than before').toBeUndefined();
    expect(was([[90, 5000], [5, 6000]]), 'a rise').toBeUndefined();
    expect(was([[90, 5000], [40, 10000, false], [6, 10000], [5, 6000]]), 'nobody could buy it at that price').toBeUndefined();
    expect(was([[90, 10000, true, 'EUR'], [5, 6000]]), 'another currency').toBeUndefined();
    expect(was([[90, 10000], [5, 6000, false]]), 'not on sale now').toBeUndefined();
    expect(was([[90, 10000], [5, 6000]], { price: 70 }), 'the record does not match the price').toBeUndefined();
    expect(was([[90, 10000], [5, 6000]], { variants: [{ variantId: 'v', name: 'L', price: 90 }] }), 'a variant costs something else').toBeUndefined();
  });

  it('no "was" when a promotion could have sold it for less in those 30 days', () => {
    const cut: Step[] = [[90, 10000], [5, 8000]]; // the window is days 35 to 5
    const promo = (periods: Array<[number, number?]>, completeSince = ago(400)): PromotionRecord => ({ completeSince, periods: periods.map(([f, t]) => ({ from: ago(f), ...(t !== undefined ? { to: ago(t) } : {}) })) });
    const kept = { priceMinor: 10000, reducedAt: ago(5) };
    expect(was(cut, {}, promo([[20, 6]])), 'two weeks at 30% off, then a cut').toBeUndefined();
    expect(was(cut, {}, promo([[60, 34]])), 'ended inside the window').toBeUndefined();
    expect(was(cut, {}, promo([[60]])), 'still running').toBeUndefined();
    expect(was(cut, {}, promo([[60, 35], [5]])), 'ended before the window, or began with the cut').toEqual(kept);
    expect(was(cut, {}, null), 'no promotion record').toBeUndefined();
    expect(was(cut, {}, promo([], ago(34))), 'the promotion record begins too late').toBeUndefined();
    expect(was(cut, {}, promo([], ago(35)))).toEqual(kept);
    expect(was(cut, {}, promo([], 'last friday')), 'an unreadable start').toBeUndefined();
    expect(was(cut, {}, { completeSince: ago(400), periods: [{ from: 'x', to: 'y' }] }), 'an unreadable period').toBeUndefined();
  });

  it('days on promotion do not count toward what an item is worth', () => {
    const kit = product('kit', [[90, 10000]], { kind: 'bundle', components: [{ productId: 'a', quantity: 1 }] });
    const value = (promo?: PromotionRecord) => deriveValueClaims({ productId: 'kit', items: [{ productId: 'a' }] }, [kit, product('a', [[60, 8000]])], new Map(promo ? [['a', promo]] : []), NOW)!.items[0]!.valueMinor;
    expect(value({ completeSince: ago(400), periods: [{ from: ago(30), to: ago(0) }] }), '30 days at full price').toBe(8000);
    expect(value({ completeSince: ago(400), periods: [{ from: ago(31), to: ago(0) }] }), '29 days').toBeUndefined();
    expect(value({ completeSince: ago(400), periods: [{ from: ago(90) }] }), 'always on promotion').toBeUndefined();
    expect(value({ completeSince: ago(29), periods: [] }), 'only 29 days are accounted for').toBeUndefined();
    expect(value({ completeSince: 'x', periods: [] }), 'an unreadable start').toBeUndefined();
    expect(value(), 'no promotion record').toBeUndefined();
  });

  it('an item is worth its own price after 30 of the last 90 days on sale; a partial stack has no total', () => {
    const kit = product('kit', [[90, 10000]], { kind: 'bundle', components: ['a', 'b', 'gap', 'new', 'eur'].map((productId) => ({ productId, quantity: 1 })) });
    const all = [kit, product('a', [[60, 8000]]), product('b', [[31, 5000]]), product('gap', [[80, 7000], [65, 7000, false], [15, 7000]]),
      product('new', [[29, 5000]]), product('eur', [[60, 5000, true, 'EUR']]), product('foreign', [[60, 5000]])];
    const claims = (ids: string[], showSavings = true) => deriveValueClaims({ productId: 'kit', items: ids.map((productId) => ({ productId })), showSavings }, all, new Map(all.map((p) => [p.productId, noPromotions])), NOW)!;
    expect(claims(['a', 'b', 'a'])).toEqual({ currency: 'USD', priceMinor: 10000, items: [{ productId: 'a', valueMinor: 8000 }, { productId: 'b', valueMinor: 5000 }], totalMinor: 13000, savingMinor: 3000 });
    expect(claims(['gap']).items, '15 + 15 days on sale').toEqual([{ productId: 'gap', valueMinor: 7000 }]);
    expect(claims(['gap']), 'worth less than the price: no saving').not.toHaveProperty('savingMinor');
    for (const unproven of ['new', 'eur', 'foreign', 'missing']) {
      const r = claims(['a', 'b', unproven]);
      expect(r.items.at(-1), unproven).toEqual({ productId: unproven });
      expect([r.totalMinor, r.savingMinor], unproven).toEqual([undefined, undefined]);
    }
    expect(claims(['a', 'b'], false), 'savings are off unless turned on').not.toHaveProperty('savingMinor');
    expect(claims([])).not.toHaveProperty('totalMinor');
    expect(deriveValueClaims({ productId: 'nope' }, all, new Map(), NOW)).toBeNull();
  });
});
