/**
 * ADR 1031 P2 — witness for the feature-declared ratchet seams used by
 * adr1179-one-handle-per-namespace, adr1180-durable-list-ratchet and
 * adr1185-iso10-cross-tenant-routes. openwop-app ships no adopter feature, so
 * those ratchets only ever see empty declarations here; this file feeds the
 * shared helpers synthetic ones and proves each rule goes red.
 */
import { describe, expect, it } from 'vitest';
import express from 'express';
import type { BackendFeature } from '../src/features/types.js';
import { buildsNamespace, mergeFeatureDeclarations, reasonlessDeclarations, recordRegisteredRoutes, staleDeclarations, unownedDeclarations } from './helpers/featureRatchetSeams.js';

const feat = (srcRel: string, declarations: object) => ({ srcRel, declarations });

describe('ADR 1031 P2 — feature-declared ratchet seams', () => {
  it('merges file-keyed declarations under each feature directory', () => {
    const merged = mergeFeatureDeclarations([
      feat('adopter/features/a', { durableListSites: { 'svc.ts': [1, 'boot sweep over every tenant row'] } }),
      feat('adopter/features/b', { durableListSites: { 'svc.ts': [2, 'index adoption fallback until verified'] } }),
    ], 'durableListSites', true);
    expect(Object.keys(merged).sort()).toEqual(['adopter/features/a/svc.ts', 'adopter/features/b/svc.ts']);
  });

  it('an undeclared site stays unaccounted (the merge adds only what is declared)', () => {
    const merged = mergeFeatureDeclarations([feat('adopter/features/a', { hostExtSeveralHandles: { 'ns-one': 'legacy normaliser handle' } })], 'hostExtSeveralHandles');
    const live = ['ns-one', 'ns-two'];
    expect(live.filter((n) => !(n in merged))).toEqual(['ns-two']);
  });

  it('two features declaring the same key throws (one owner per exception)', () => {
    expect(() => mergeFeatureDeclarations([
      feat('adopter/features/a', { crossTenantUncoveredRoutes: { 'GET /x/:id': 'public capability-token read' } }),
      feat('adopter/features/b', { crossTenantUncoveredRoutes: { 'GET /x/:id': 'public capability-token read' } }),
    ], 'crossTenantUncoveredRoutes')).toThrow(/declared by both adopter\/features\/a and adopter\/features\/b/);
  });

  it('a first-party feature cannot declare any of the three maps (adopter-only: it would escape the host ceiling)', () => {
    const decl = {
      durableListSites: { 'svc.ts': [1, 'boot sweep over every tenant row'] },
      hostExtSeveralHandles: { 'ns-one': 'legacy normaliser handle' },
      crossTenantUncoveredRoutes: { 'GET /host/openwop-app/x/:id': 'a new by-id route with no swap test' },
    } as const;
    for (const key of ['durableListSites', 'hostExtSeveralHandles', 'crossTenantUncoveredRoutes'] as const) {
      expect(() => mergeFeatureDeclarations([feat('features/x', { [key]: decl[key] })], key), key).toThrow(/adopter-only .* first-party features\/x declares 1/);
      expect(Object.keys(mergeFeatureDeclarations([feat('adopter/features/x', { [key]: decl[key] })], key))).toHaveLength(1);
    }
    // A first-party package with an empty map (or none) is fine.
    expect(mergeFeatureDeclarations([feat('features/x', { crossTenantUncoveredRoutes: {} })], 'crossTenantUncoveredRoutes')).toEqual({});
  });

  it('a stale declaration (nothing live matches it) is reported', () => {
    const declared = { 'GET /gone/:id': 'route removed since', 'GET /here/:id': 'still registered' };
    expect(staleDeclarations(declared, (k) => k === 'GET /here/:id')).toEqual(['GET /gone/:id']);
  });

  it('issue 6760: declaring another package\'s or the host\'s route is reported, whatever its path looks like', () => {
    const app = express();
    const routesOf = (a: express.Express): string[] => ((Reflect.get(a, '_router') as { stack: Array<{ route?: { path: string } }> } | undefined)?.stack ?? []).flatMap((l) => (l.route ? [`GET ${l.route.path}`] : []));
    const mounts = (path: string): Pick<BackendFeature, 'registerRoutes'> => ({ registerRoutes: (d) => { d.app.get(path, (_q, r) => { r.end(); }); } });
    const features = [mounts('/shared/a/:id'), mounts('/shared/b/:id')];
    const originals = features.map((f) => f.registerRoutes);
    const recorded = recordRegisteredRoutes(features, ['a', 'b'], routesOf);
    app.get('/shared/host/:id', (_q, r) => { r.end(); });
    for (const f of features) f.registerRoutes({ app } as never);
    recorded.restore();
    expect(features.map((f) => f.registerRoutes)).toEqual(originals);
    const why = 'a reason that says something';
    const collected = [feat('adopter/features/a', { crossTenantUncoveredRoutes: { 'GET /shared/a/:id': why, 'GET /shared/b/:id': why, 'GET /shared/host/:id': why } })];
    expect(unownedDeclarations(collected, 'crossTenantUncoveredRoutes', recorded.ownsRoute)).toEqual(['adopter/features/a: GET /shared/b/:id', 'adopter/features/a: GET /shared/host/:id']);
  });

  it('issue 6760: declaring a namespace the package never builds a handle on is reported', () => {
    const sources = ["const a = new DurableCollection<Row>('a:rows', key);", "export const NS = 'host:idem';\nconst b = new DurableCollection(NS, key);", "// only read here\nread('b:rows');"];
    const why = 'a reason that says something';
    const collected = [feat('adopter/features/a', { hostExtSeveralHandles: { 'a:rows': why, 'host:idem': why, 'b:rows': why } })];
    expect(unownedDeclarations(collected, 'hostExtSeveralHandles', (_dir, ns) => buildsNamespace(sources, ns))).toEqual(['adopter/features/a: b:rows']);
  });

  it('a declaration without a real reason is reported, for string and [count, why] values', () => {
    expect(reasonlessDeclarations({ a: 'short', b: 'a reason that says something' })).toEqual(['a']);
    expect(reasonlessDeclarations({ 'f.ts': [1, ''], 'g.ts': [1, 'boot sweep over every tenant'] })).toEqual(['f.ts']);
  });
});
